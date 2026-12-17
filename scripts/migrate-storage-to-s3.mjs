// 既存ファイルを Supabase Storage から S3 互換ストレージ (Cloudflare R2 など) へコピーする (1 回だけ実行)
//   - photos バケット → <S3_BUCKET>/photos/... 、avatars バケット → <S3_BUCKET>/avatars/...
//   - パスはそのままなので、DB の書き換えは不要
//   - 既に同じサイズのファイルがコピー先にあれば飛ばす (途中で止まっても再実行すれば続きから)
//   - Supabase 側のファイルは消さない。コピー後に確認してから --delete-source を付けて再実行すると消える
//
// 使い方 (docs/STORAGE_MIGRATION.md):
//   SUPABASE_URL=https://xxxx.supabase.co SUPABASE_SERVICE_ROLE_KEY=... \
//   S3_ENDPOINT=https://<アカウントID>.r2.cloudflarestorage.com S3_BUCKET=photolink \
//   S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... \
//   node scripts/migrate-storage-to-s3.mjs [--dry-run] [--delete-source]
import { createClient } from '@supabase/supabase-js';
import { AwsClient } from 'aws4fetch';

const env = (k, fallback) => {
  const v = process.env[k] ?? fallback;
  if (v === undefined) {
    console.error(`環境変数 ${k} を設定してください`);
    process.exit(1);
  }
  return v;
};
const DRY = process.argv.includes('--dry-run');
const DELETE_SOURCE = process.argv.includes('--delete-source');

const supabase = createClient(env('SUPABASE_URL'), env('SUPABASE_SERVICE_ROLE_KEY'), {
  auth: { persistSession: false, autoRefreshToken: false },
});
const endpoint = env('S3_ENDPOINT').replace(/\/+$/, '');
const bucket = env('S3_BUCKET');
const s3 = new AwsClient({
  accessKeyId: env('S3_ACCESS_KEY_ID'),
  secretAccessKey: env('S3_SECRET_ACCESS_KEY'),
  service: 's3',
  region: env('S3_REGION', 'auto'),
});
const objectUrl = (key) => `${endpoint}/${encodeURIComponent(bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`;

/** バケット内の全ファイルを再帰的に列挙 */
async function listAll(sourceBucket, prefix = '') {
  const files = [];
  for (let offset = 0; ; offset += 1000) {
    const { data, error } = await supabase.storage.from(sourceBucket).list(prefix, { limit: 1000, offset });
    if (error) throw error;
    for (const item of data) {
      const path = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.id === null) files.push(...(await listAll(sourceBucket, path))); // フォルダ
      else files.push({ path, size: item.metadata?.size ?? null, mime: item.metadata?.mimetype ?? 'application/octet-stream' });
    }
    if (data.length < 1000) break;
  }
  return files;
}

async function copyOne(sourceBucket, file) {
  const key = `${sourceBucket}/${file.path}`;
  const head = await s3.fetch(objectUrl(key), { method: 'HEAD' });
  if (head.ok && file.size !== null && Number(head.headers.get('content-length')) === file.size) return 'skipped';
  if (DRY) return 'copied';
  const { data, error } = await supabase.storage.from(sourceBucket).download(file.path);
  if (error) throw error;
  const body = new Uint8Array(await data.arrayBuffer());
  const res = await s3.fetch(objectUrl(key), {
    method: 'PUT',
    body,
    headers: { 'content-type': file.mime, 'cache-control': 'max-age=31536000' },
  });
  if (!res.ok) throw new Error(`PUT ${key} → ${res.status} ${await res.text()}`);
  return 'copied';
}

let totalBytes = 0;
const failed = [];
for (const sourceBucket of ['photos', 'avatars']) {
  const files = await listAll(sourceBucket);
  console.log(`\n[${sourceBucket}] ${files.length} 件`);
  let copied = 0;
  let skipped = 0;
  // 4 件ずつ並行してコピー
  for (let i = 0; i < files.length; i += 4) {
    await Promise.all(
      files.slice(i, i + 4).map(async (f) => {
        try {
          const r = await copyOne(sourceBucket, f);
          if (r === 'copied') {
            copied++;
            totalBytes += f.size ?? 0;
          } else skipped++;
        } catch (e) {
          failed.push(`${sourceBucket}/${f.path}`);
          console.error(`  失敗: ${sourceBucket}/${f.path}: ${e.message ?? e}`);
        }
      }),
    );
    process.stdout.write(`\r  ${Math.min(i + 4, files.length)} / ${files.length} (コピー ${copied}, 既存 ${skipped})`);
  }
  console.log('');

  if (DELETE_SOURCE && !DRY && failed.length === 0) {
    const paths = files.map((f) => f.path);
    for (let i = 0; i < paths.length; i += 100) {
      const { error } = await supabase.storage.from(sourceBucket).remove(paths.slice(i, i + 100));
      if (error) throw error;
    }
    console.log(`  Supabase Storage から ${paths.length} 件を削除しました`);
  }
}

console.log(`\n${DRY ? '(試験実行) ' : ''}コピーしたサイズ: ${(totalBytes / 1024 / 1024).toFixed(1)} MB`);
if (failed.length > 0) {
  console.error(`失敗 ${failed.length} 件。もう一度実行すると失敗分だけコピーします。`);
  if (DELETE_SOURCE) console.error('失敗があったため、Supabase 側のファイルは削除していません。');
  process.exit(1);
}

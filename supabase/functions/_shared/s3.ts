// S3 互換ストレージ (Cloudflare R2 / Backblaze B2 / AWS S3 など) へのアクセス
//   - 鍵 (S3_SECRET_ACCESS_KEY) はこの Edge Function の中でのみ使い、ブラウザには渡さない
//   - ブラウザには「期限付きの署名付き URL」だけを返す
//   - 1 つのバケットの中に photos/ と avatars/ の 2 つのフォルダを作って使う
//
// 必要な環境変数 (supabase secrets set で設定):
//   S3_ENDPOINT           例: https://<アカウントID>.r2.cloudflarestorage.com
//   S3_REGION             R2 は auto (省略時 auto)
//   S3_BUCKET             バケット名 例: photolink
//   S3_ACCESS_KEY_ID
//   S3_SECRET_ACCESS_KEY
import { AwsClient } from 'npm:aws4fetch@1.0.20';

export type Bucket = 'photos' | 'avatars';

const endpoint = (Deno.env.get('S3_ENDPOINT') ?? '').replace(/\/+$/, '');
const bucket = Deno.env.get('S3_BUCKET') ?? '';

export const isS3Configured = Boolean(
  endpoint && bucket && Deno.env.get('S3_ACCESS_KEY_ID') && Deno.env.get('S3_SECRET_ACCESS_KEY'),
);

const client = new AwsClient({
  accessKeyId: Deno.env.get('S3_ACCESS_KEY_ID') ?? '',
  secretAccessKey: Deno.env.get('S3_SECRET_ACCESS_KEY') ?? '',
  service: 's3',
  region: Deno.env.get('S3_REGION') || 'auto',
});

/** アプリ内のパス (例: {album}/{photo}/original.jpg) → バケット内のキー (photos/{album}/...) */
export function objectKey(kind: Bucket, path: string): string {
  if (!path || path.startsWith('/') || path.split('/').some((s) => s === '' || s === '.' || s === '..')) {
    throw new Error('invalid_path');
  }
  return `${kind}/${path}`;
}

function objectUrl(key: string): URL {
  // パス形式 (https://endpoint/bucket/key)。R2・B2・MinIO・S3 のどれでも使える
  return new URL(`${endpoint}/${encodeURIComponent(bucket)}/${key.split('/').map(encodeURIComponent).join('/')}`);
}

async function presign(method: string, url: URL, expiresIn: number): Promise<string> {
  url.searchParams.set('X-Amz-Expires', String(expiresIn));
  const signed = await client.sign(url.toString(), { method, aws: { signQuery: true } });
  return signed.url;
}

/** 閲覧・ダウンロード用の署名付き URL。download を指定するとファイル名付きの添付として返す */
export function presignGet(key: string, expiresIn: number, download?: string | null): Promise<string> {
  const url = objectUrl(key);
  if (download) {
    const ascii = download.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    url.searchParams.set(
      'response-content-disposition',
      `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(download)}`,
    );
  }
  return presign('GET', url, expiresIn);
}

/**
 * アップロード用の署名付き URL
 *   ※ 署名の対象は host のみ。送られたファイルの形式・サイズは完了時に headObject で確かめる
 */
export function presignPut(key: string, expiresIn: number): Promise<string> {
  return presign('PUT', objectUrl(key), expiresIn);
}

/** ファイルの有無・サイズ・形式 (なければ null) */
export async function headObject(key: string): Promise<{ size: number; contentType: string | null } | null> {
  const res = await client.fetch(objectUrl(key).toString(), { method: 'HEAD' });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`s3_head_failed: ${res.status}`);
  return { size: Number(res.headers.get('content-length') ?? '0'), contentType: res.headers.get('content-type') };
}

/** 削除 (存在しなくてもエラーにしない)。同時に 8 件ずつ */
export async function deleteObjects(keys: string[]): Promise<void> {
  for (let i = 0; i < keys.length; i += 8) {
    await Promise.all(
      keys.slice(i, i + 8).map(async (key) => {
        const res = await client.fetch(objectUrl(key).toString(), { method: 'DELETE' });
        if (!res.ok && res.status !== 404) throw new Error(`s3_delete_failed: ${res.status}`);
      }),
    );
  }
}

/** フォルダ内のキーを列挙 (アカウント削除時のプロフィール画像用) */
export async function listKeys(prefix: string): Promise<string[]> {
  const keys: string[] = [];
  let token: string | null = null;
  do {
    const url = new URL(`${endpoint}/${encodeURIComponent(bucket)}`);
    url.searchParams.set('list-type', '2');
    url.searchParams.set('prefix', prefix);
    if (token) url.searchParams.set('continuation-token', token);
    const res = await client.fetch(url.toString(), { method: 'GET' });
    if (!res.ok) throw new Error(`s3_list_failed: ${res.status}`);
    const xml = await res.text();
    for (const m of xml.matchAll(/<Key>([^<]+)<\/Key>/g)) keys.push(unescapeXml(m[1]));
    token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
      ? unescapeXml(xml.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/)?.[1] ?? '') || null
      : null;
  } while (token);
  return keys;
}

function unescapeXml(s: string) {
  return s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

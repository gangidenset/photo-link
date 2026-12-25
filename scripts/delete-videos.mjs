// Supabase Storage の動画をすべて削除する (容量を空けるため)
//   1. photos テーブルから動画 (media_type = 'video') を探す
//   2. Storage の動画ファイルとサムネイルを削除
//   3. photos の行を削除 (アプリに壊れた動画が残らないように。コメント・リアクションも一緒に消える)
//
// 使い方:
//   SUPABASE_URL=https://xxxx.supabase.co SUPABASE_SERVICE_ROLE_KEY=<service_role キー> \
//   node scripts/delete-videos.mjs            # 件数と合計サイズの確認だけ (何も消さない)
//   ... node scripts/delete-videos.mjs --yes  # 実際に削除する
import { createClient } from '@supabase/supabase-js';

const url = process.env.SUPABASE_URL;
const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
if (!url || !key) {
  console.error('SUPABASE_URL と SUPABASE_SERVICE_ROLE_KEY を設定してください');
  process.exit(1);
}
const yes = process.argv.includes('--yes');
const supabase = createClient(url, key, { auth: { persistSession: false, autoRefreshToken: false } });

const videos = [];
for (let from = 0; ; from += 1000) {
  const { data, error } = await supabase
    .from('photos')
    .select('id, storage_path, thumb_path, preview_path, size_bytes')
    .eq('media_type', 'video')
    .range(from, from + 999);
  if (error) throw error;
  videos.push(...data);
  if (data.length < 1000) break;
}

const totalMb = videos.reduce((n, v) => n + Number(v.size_bytes ?? 0), 0) / 1024 / 1024;
console.log(`動画 ${videos.length} 件 / 合計 約 ${totalMb.toFixed(1)} MB`);
if (videos.length === 0) process.exit(0);
if (!yes) {
  console.log('確認だけ行いました。削除するには --yes を付けて実行してください。');
  process.exit(0);
}

const paths = videos.flatMap((v) => [v.storage_path, v.thumb_path, v.preview_path].filter(Boolean));
for (let i = 0; i < paths.length; i += 100) {
  const { error } = await supabase.storage.from('photos').remove(paths.slice(i, i + 100));
  if (error) throw error;
}
console.log(`Storage から ${paths.length} ファイルを削除しました`);

const ids = videos.map((v) => v.id);
for (let i = 0; i < ids.length; i += 100) {
  const { error } = await supabase.from('photos').delete().in('id', ids.slice(i, i + 100));
  if (error) throw error;
}
console.log(`動画の行を ${ids.length} 件削除しました`);

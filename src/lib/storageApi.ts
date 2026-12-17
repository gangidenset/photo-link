// ファイル保存先 (Cloudflare R2 などの S3 互換ストレージ) の窓口となる Edge Function の呼び出し
//   ブラウザは保存先の鍵を持たず、権限確認済みの「期限付き URL」をこの関数から受け取って使う。
//   (supabase/functions/storage/index.ts)
import { SUPABASE_ANON_KEY, SUPABASE_URL, getAccessToken } from './supabase';

export type StorageBucket = 'photos' | 'avatars';

export async function callStorage<T>(action: string, body: Record<string, unknown> = {}): Promise<T> {
  const token = await getAccessToken();
  const res = await fetch(`${SUPABASE_URL}/functions/v1/storage`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, apikey: SUPABASE_ANON_KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action, ...body }),
  });
  const data = (await res.json().catch(() => null)) as (T & { error?: string; message?: string }) | null;
  if (!res.ok) throw new Error(data?.error ?? data?.message ?? `storage_error status: ${res.status}`);
  return data as T;
}

export interface SignedUrl {
  path: string;
  url: string;
}

/** 閲覧用の署名付き URL (権限のないパスは結果に含まれない) */
export function signRead(bucket: StorageBucket, paths: string[], download?: string | null) {
  return callStorage<{ urls: SignedUrl[]; expires_in: number }>('sign_read', { bucket, paths, download: download ?? null });
}

/** ファイル削除 (300 件ずつ) */
export async function removeFiles(bucket: StorageBucket, paths: string[]) {
  for (let i = 0; i < paths.length; i += 300) {
    await callStorage('delete', { bucket, paths: paths.slice(i, i + 300) });
  }
}

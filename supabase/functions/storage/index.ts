// ファイル保存 Edge Function (S3 互換ストレージの「受付窓口」)
//   ブラウザは保存先 (R2 など) の鍵を持たない。ここで本人確認と権限確認をしてから、
//   期限付きの署名付き URL を発行する。権限のルールは以前の Supabase Storage のポリシーと同じ:
//     photos  閲覧: アルバムのメンバー / 送信: begin_photo_upload で予約した本人 / 削除: 投稿者かアルバムのオーナー
//     avatars 閲覧: プロフィールを見られる人 / 送信・削除: 本人
//
// 呼び出し: POST /functions/v1/storage  { action: ..., ... }  (Authorization: Bearer <ログイン中のトークン>)
import { createClient, type SupabaseClient } from 'npm:@supabase/supabase-js@2';
import {
  type Bucket,
  deleteObjects,
  headObject,
  isS3Configured,
  objectKey,
  presignGet,
  presignPut,
} from '../_shared/s3.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

const READ_EXPIRES = 60 * 60; // 閲覧用: 1 時間
const UPLOAD_EXPIRES = 60 * 60; // 送信用: 1 時間 (送信開始までの期限。送信中に切れても問題ない)
const MAX_PATHS = 300;
const MAX_THUMB_BYTES = 10 * 1024 * 1024;

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } });
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function asBucket(v: unknown): Bucket {
  if (v === 'photos' || v === 'avatars') return v;
  throw new HttpError(400, 'invalid_bucket');
}

function asPaths(v: unknown): string[] {
  if (!Array.isArray(v) || v.length > MAX_PATHS || v.some((p) => typeof p !== 'string' || p.length > 512)) {
    throw new HttpError(400, 'invalid_paths');
  }
  return [...new Set(v as string[])];
}

const firstSegment = (path: string) => path.split('/')[0];

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') return json({ error: 'method_not_allowed' }, 405);
  if (!isS3Configured) return json({ error: 'storage_not_configured' }, 500);

  const token = req.headers.get('Authorization')?.replace(/^Bearer\s+/i, '');
  if (!token) return json({ error: 'not_authenticated' }, 401);

  const url = Deno.env.get('SUPABASE_URL')!;
  const admin = createClient(url, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const { data: userData, error: userError } = await admin.auth.getUser(token);
  const user = userData?.user;
  if (userError || !user) return json({ error: 'not_authenticated' }, 401);

  // 本人の権限で DB の関数 (is_album_member など) を呼ぶためのクライアント
  const asUser = createClient(url, Deno.env.get('SUPABASE_ANON_KEY')!, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { headers: { Authorization: `Bearer ${token}` } },
  });

  try {
    const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body || typeof body.action !== 'string') throw new HttpError(400, 'invalid_request');

    switch (body.action) {
      case 'sign_read':
        return json(await signRead(asUser, asBucket(body.bucket), asPaths(body.paths), body.download));
      case 'sign_upload':
        return json(await signUpload(admin, user.id, body.photo_id));
      case 'complete_upload':
        return json(await completeUpload(admin, user.id, body.photo_id, body.has_thumb, body.phash));
      case 'sign_avatar_upload':
        return json(await signAvatarUpload(user.id));
      case 'delete':
        return json(await remove(admin, user.id, asBucket(body.bucket), asPaths(body.paths)));
      default:
        throw new HttpError(400, 'unknown_action');
    }
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.message }, e.status);
    console.error('storage function failed', e);
    return json({ error: 'storage_error' }, 500);
  }
});

// ---------------------------------------------------------------------------
// 閲覧用 URL (権限のないパスは結果に含めない)
// ---------------------------------------------------------------------------
async function signRead(asUser: SupabaseClient, bucket: Bucket, paths: string[], download: unknown) {
  if (download != null && (typeof download !== 'string' || paths.length !== 1)) throw new HttpError(400, 'invalid_download');

  // パスの先頭 (photos: アルバム ID / avatars: ユーザー ID) ごとに 1 回だけ権限を確認
  const owners = [...new Set(paths.map(firstSegment))].filter((s) => UUID.test(s));
  if (owners.length > 50) throw new HttpError(400, 'too_many_owners');
  const allowed = new Set<string>();
  await Promise.all(
    owners.map(async (id) => {
      const { data, error } =
        bucket === 'photos'
          ? await asUser.rpc('is_album_member', { p_album_id: id })
          : await asUser.rpc('can_view_profile', { p_user_id: id });
      if (error) throw error;
      if (data === true) allowed.add(id);
    }),
  );

  const urls = await Promise.all(
    paths
      .filter((p) => allowed.has(firstSegment(p)))
      .map(async (path) => ({ path, url: await presignGet(objectKey(bucket, path), READ_EXPIRES, download as string | null) })),
  );
  return { urls, expires_in: READ_EXPIRES };
}

// ---------------------------------------------------------------------------
// 写真の送信用 URL: begin_photo_upload で予約された本人の行のパスだけ
// ---------------------------------------------------------------------------
interface PhotoRow {
  id: string;
  album_id: string;
  uploader_id: string;
  status: string;
  mime_type: string;
  size_bytes: number;
  storage_path: string;
  thumb_path: string | null;
  preview_path: string | null;
}

async function loadOwnUploadingPhoto(admin: SupabaseClient, userId: string, photoId: unknown): Promise<PhotoRow> {
  if (typeof photoId !== 'string' || !UUID.test(photoId)) throw new HttpError(400, 'invalid_photo_id');
  const { data, error } = await admin
    .from('photos')
    .select('id, album_id, uploader_id, status, mime_type, size_bytes, storage_path, thumb_path, preview_path')
    .eq('id', photoId)
    .maybeSingle();
  if (error) throw error;
  const row = data as PhotoRow | null;
  if (!row || row.uploader_id !== userId) throw new HttpError(403, 'forbidden');
  return row;
}

async function signUpload(admin: SupabaseClient, userId: string, photoId: unknown) {
  const row = await loadOwnUploadingPhoto(admin, userId, photoId);
  if (row.status !== 'uploading') throw new HttpError(409, 'already_completed');
  // content_type: ブラウザが送るときに付ける形式 (完了時に一致するか確かめる)
  const parts: { path: string; contentType: string }[] = [{ path: row.storage_path, contentType: row.mime_type }];
  if (row.thumb_path) parts.push({ path: row.thumb_path, contentType: 'image/jpeg' });
  if (row.preview_path) parts.push({ path: row.preview_path, contentType: 'image/jpeg' });
  const urls = await Promise.all(
    parts.map(async (p) => ({
      path: p.path,
      content_type: p.contentType,
      url: await presignPut(objectKey('photos', p.path), UPLOAD_EXPIRES),
    })),
  );
  return { urls };
}

// ---------------------------------------------------------------------------
// 送信完了: 実際にファイルがあるかを確かめてから公開する
// ---------------------------------------------------------------------------
async function completeUpload(admin: SupabaseClient, userId: string, photoId: unknown, hasThumb: unknown, phash: unknown) {
  const row = await loadOwnUploadingPhoto(admin, userId, photoId);
  if (row.status === 'ready') return { photo: row };

  const [original, thumb, preview] = await Promise.all([
    headObject(objectKey('photos', row.storage_path)),
    row.thumb_path && hasThumb !== false ? headObject(objectKey('photos', row.thumb_path)) : Promise.resolve(null),
    row.preview_path ? headObject(objectKey('photos', row.preview_path)) : Promise.resolve(null),
  ]);
  if (!original) throw new HttpError(409, 'file_not_uploaded');
  // 申告したサイズと違うファイル (容量制限のすり抜け) は受け付けない
  if (original.size !== Number(row.size_bytes)) {
    await deleteObjects([objectKey('photos', row.storage_path)]);
    throw new HttpError(409, 'size_mismatch');
  }
  // 申告した形式と違うファイルも受け付けない
  if (original.contentType && original.contentType.split(';')[0].trim().toLowerCase() !== row.mime_type) {
    await deleteObjects([objectKey('photos', row.storage_path)]);
    throw new HttpError(409, 'mime_mismatch');
  }

  const { data, error } = await admin.rpc('complete_photo_upload_external', {
    p_photo_id: row.id,
    p_user_id: userId,
    p_size_bytes: original.size,
    p_has_thumb: Boolean(thumb && thumb.size <= MAX_THUMB_BYTES),
    p_has_preview: Boolean(preview && preview.size <= MAX_THUMB_BYTES),
    p_phash: typeof phash === 'string' ? phash : null,
  });
  if (error) throw error;
  return { photo: data };
}

// ---------------------------------------------------------------------------
// プロフィール画像の送信用 URL
// ---------------------------------------------------------------------------
async function signAvatarUpload(userId: string) {
  const path = `${userId}/avatar-${Date.now()}.jpg`;
  return { path, url: await presignPut(objectKey('avatars', path), UPLOAD_EXPIRES) };
}

// ---------------------------------------------------------------------------
// 削除 (権限のないパスは何もしない)
// ---------------------------------------------------------------------------
async function remove(admin: SupabaseClient, userId: string, bucket: Bucket, paths: string[]) {
  let targets: string[];
  if (bucket === 'avatars') {
    targets = paths.filter((p) => firstSegment(p) === userId);
  } else {
    // パス: {album_id}/{photo_id}/ファイル名
    const parsed = paths
      .map((p) => ({ path: p, seg: p.split('/') }))
      .filter((x) => x.seg.length === 3 && UUID.test(x.seg[0]) && UUID.test(x.seg[1]));
    const albumIds = [...new Set(parsed.map((x) => x.seg[0]))];
    const photoIds = [...new Set(parsed.map((x) => x.seg[1]))];
    const owned = new Set<string>();
    const uploaded = new Map<string, string>(); // photo_id → album_id (本人の投稿)
    if (albumIds.length > 0) {
      const { data, error } = await admin.from('albums').select('id').in('id', albumIds).eq('owner_id', userId);
      if (error) throw error;
      (data ?? []).forEach((a) => owned.add(a.id as string));
    }
    if (photoIds.length > 0) {
      const { data, error } = await admin.from('photos').select('id, album_id').in('id', photoIds).eq('uploader_id', userId);
      if (error) throw error;
      (data ?? []).forEach((p) => uploaded.set(p.id as string, p.album_id as string));
    }
    targets = parsed
      .filter((x) => owned.has(x.seg[0]) || uploaded.get(x.seg[1]) === x.seg[0])
      .map((x) => x.path);
  }
  await deleteObjects(targets.map((p) => objectKey(bucket, p)));
  return { removed: targets.length };
}

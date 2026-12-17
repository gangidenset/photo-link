-- =============================================================================
-- ファイルの保存先を Supabase Storage から S3 互換ストレージ (Cloudflare R2 など) へ移す
-- =============================================================================
-- ファイルの有無・サイズは DB からは見えなくなるため、Edge Function (functions/storage) が
-- 保存先に問い合わせて確かめてから、この関数で写真を公開する。
-- service_role (Edge Function) からのみ呼べる。ブラウザからは呼べない。

create or replace function public.complete_photo_upload_external(
  p_photo_id uuid,
  p_user_id uuid,
  p_size_bytes bigint,
  p_has_thumb boolean,
  p_has_preview boolean,
  p_phash text default null
)
returns public.photos
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_photo public.photos;
begin
  select * into v_photo from public.photos where id = p_photo_id for update;
  if v_photo.id is null or v_photo.uploader_id is distinct from p_user_id then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if v_photo.status = 'ready' then
    return v_photo;
  end if;
  if p_size_bytes is null or p_size_bytes <= 0 then
    raise exception 'file_not_uploaded' using errcode = 'P0002';
  end if;

  update public.photos
    set status = 'ready', size_bytes = p_size_bytes,
        -- サムネイルが届いていなければパスを消す (一覧ではアイコン表示)
        thumb_path = case when coalesce(p_has_thumb, false) then thumb_path end,
        preview_path = case when coalesce(p_has_preview, false) then preview_path end,
        phash = case when p_phash ~ '^[0-9a-f]{16}$' then p_phash end
    where id = p_photo_id
    returning * into v_photo;

  insert into public.usage_daily (user_id, day, uploaded_bytes, uploaded_files)
  values (p_user_id, current_date, p_size_bytes, 1)
  on conflict (user_id, day) do update
    set uploaded_bytes = public.usage_daily.uploaded_bytes + excluded.uploaded_bytes,
        uploaded_files = public.usage_daily.uploaded_files + 1;

  -- カバー未設定なら最初の写真をカバーにする
  if v_photo.media_type = 'image' and v_photo.thumb_path is not null then
    update public.albums set cover_photo_id = v_photo.id where id = v_photo.album_id and cover_photo_id is null;
  end if;

  return v_photo;
end;
$$;

revoke execute on function public.complete_photo_upload_external(uuid, uuid, bigint, boolean, boolean, text) from anon, authenticated, public;
grant execute on function public.complete_photo_upload_external(uuid, uuid, bigint, boolean, boolean, text) to service_role;

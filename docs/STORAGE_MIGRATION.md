# ファイルの保存先を Cloudflare R2 へ移す手順

Supabase の無料プランで保存できるファイルは 1GB までです。これを超えると、Supabase は**ログインを含むプロジェクト全体**を止めてしまいます（`exceed_storage_size_quota`）。
そこで、写真と動画は Cloudflare R2 に保存し、Supabase にはデータベースとログインだけを任せる形にしました。

| | Supabase Storage（無料） | Cloudflare R2（無料枠） |
|---|---|---|
| 保存容量 | 1GB | **10GB / 月**（超えた分は 1GB あたり約 0.015 ドル / 月） |
| 表示・ダウンロードの転送量 | 5GB / 月 | **無料・無制限** |
| 上限を超えたとき | プロジェクト全体が停止 | 超えた分だけ課金（止まらない） |

R2 だけでなく、S3 互換のストレージ（Backblaze B2、AWS S3 など）なら環境変数を変えるだけで使えます。

## 仕組み

- ブラウザは R2 の鍵を持ちません。Edge Function `storage` が本人確認と権限確認を行い、**期限付き URL**（1 時間）を発行します。権限のルールは、以前の Storage のポリシーと同じです。
- バケットは 1 つです。`photos/{アルバムID}/{写真ID}/…` と `avatars/{ユーザーID}/…` のように保存します。DB に入っているパスは以前と同じなので、DB の書き換えは不要です。
- 送信が終わると `complete_upload` が R2 に問い合わせます。そして、ファイルの有無・サイズ・形式が申告どおりかを確認してから写真を公開します。

## 移行手順

### 0. Supabase を一時的に使えるようにする（今止まっている場合）

既存のファイルを R2 にコピーするには、Supabase のファイルを読み出す必要があります。しかし容量超過で止まっている間は、それができません。
次のどちらかで制限を解除してください。

- **Pro プランに一時的にアップグレードする（おすすめ）**
  Organization → Billing から変更できます。料金は日割りです。移行が終わったら Free プランに戻します。
- Supabase のサポートに、一時的な解除を依頼する

### 1. Cloudflare R2 を準備する

1. https://dash.cloudflare.com でアカウントを作り、**R2** を有効にします。クレジットカードの登録が必要ですが、無料枠の範囲なら料金はかかりません。
2. **Create bucket** → 名前は `photolink` など → 作成します（公開設定はしません）。
3. バケットの **Settings → CORS Policy** に、次の内容を貼り付けます。`https://photolink.example.com` は、実際のアプリの URL に置き換えてください。
   ```json
   [
     {
       "AllowedOrigins": ["https://photolink.example.com", "http://localhost:5173"],
       "AllowedMethods": ["GET", "PUT", "HEAD"],
       "AllowedHeaders": ["content-type"],
       "ExposeHeaders": ["ETag", "Content-Length", "Content-Disposition"],
       "MaxAgeSeconds": 3600
     }
   ]
   ```
4. R2 のトップで **Manage R2 API Tokens → Create API token** を開きます。権限は「Object Read & Write」、対象は上で作ったバケットだけにします。作成後に表示される次の 3 つを控えてください。
   - Access Key ID
   - Secret Access Key
   - エンドポイント（`https://<アカウントID>.r2.cloudflarestorage.com`）

### 2. Supabase に設定してデプロイする

```bash
supabase secrets set \
  S3_ENDPOINT=https://<アカウントID>.r2.cloudflarestorage.com \
  S3_REGION=auto \
  S3_BUCKET=photolink \
  S3_ACCESS_KEY_ID=<Access Key ID> \
  S3_SECRET_ACCESS_KEY=<Secret Access Key>

supabase db push                                    # complete_photo_upload_external を追加
supabase functions deploy storage delete-account    # 新しい Edge Function
```

### 3. 既存のファイルをコピーする

```bash
SUPABASE_URL=https://xxxx.supabase.co SUPABASE_SERVICE_ROLE_KEY=<service_role キー> \
S3_ENDPOINT=https://<アカウントID>.r2.cloudflarestorage.com S3_BUCKET=photolink \
S3_ACCESS_KEY_ID=... S3_SECRET_ACCESS_KEY=... \
node scripts/migrate-storage-to-s3.mjs --dry-run    # 件数の確認だけ
# 同じ環境変数で --dry-run を外して実行 → コピーする
```

途中で止まっても、もう一度実行すれば続きからコピーします（コピー済みのファイルは飛ばします）。

### 4. アプリを公開する

この変更を Vercel にデプロイします。`vercel.json` の CSP には、R2 のドメインを追加済みです。
デプロイ後、手順 3 のコマンドをもう一度実行してください。コピーした後、切り替えまでの間に投稿された写真を拾うためです。

### 5. 確認して、Supabase 側を空にする

1. アプリで、写真の表示・投稿・ダウンロード・削除、プロフィール画像の変更ができることを確かめます。
2. 問題がなければ、`--delete-source` を付けてスクリプトを実行します。Supabase Storage 側のファイルが削除されます（コピーに失敗したファイルが 1 件でもあれば、削除はされません）。
3. Supabase の使用量が 1GB を大きく下回ったことを確かめてから、手順 0 でアップグレードした場合は Free プランに戻します。

## 注意

- 以前の TUS（途中から再開できるアップロード）は使わなくなりました。大きな動画の送信中に通信が切れた場合は、最初から自動で送り直します。
- 途中で止まったアップロードを `cleanup_stale_uploads()` で掃除する場合は、返されたパスのファイルを R2 からも削除してください。

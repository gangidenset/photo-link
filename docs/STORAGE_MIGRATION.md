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

## 写真を引き継がない場合（かんたん）

今ある写真・動画が消えてもよければ、コピーは不要です。Supabase のプランを上げる必要もありません。
次の A か B を選んでください。

> ダッシュボードに「All services are restricted … wait until the start of your next billing period」と表示されている場合、ファイルを消しても、次の請求期間が始まるまで制限は解除されません。すぐに使いたい場合は B を選んでください。

### A. 今のプロジェクトのまま、ファイルだけ消す（アカウントとアルバムは残る）

1. 下の「1. Cloudflare R2 を準備する」を行う。
2. Supabase ダッシュボードの **Storage** で、`photos` バケットの「…」メニューから **Empty bucket** を選んで中身を空にする。`avatars` バケットも同じようにする。
   - 容量超過のせいでダッシュボードの Storage も開けない・削除できない場合は、B に切り替えるか、Supabase のサポートに一時的な解除を依頼してください。
3. **SQL Editor** で次を実行し、消えたファイルを指している行を片付ける。
   ```sql
   -- 写真の行を削除 (コメント・リアクション・保存記録・通知も一緒に消え、アルバムの枚数とカバーも自動で戻る)
   delete from public.photos;
   -- プロフィール画像の設定を外す
   update public.profiles set avatar_path = null;
   ```
4. 使用量が 1GB を下回ると、しばらくして制限が解除されます。**Reports / Usage** の画面で確認できます。数時間たっても解除されないときは、Supabase のサポートに問い合わせてください。
5. 下の「2. Supabase に設定してデプロイする」と「4. アプリを公開する」を行う。手順 3 と 5（コピーと削除）は不要です。

### B. Supabase のプロジェクトを作り直す（アカウントも含めて全部リセット。いちばん確実）

1. Supabase で**新しい Organization を作り**、その中に新しいプロジェクトを作る（無料プラン）。
   - 容量超過の制限は Organization 単位でかかります（「All services are restricted」）。そのため、同じ Organization の中に作り直しても制限されたままです。
   - 無料プロジェクトは、1 人 2 つまでです。足りない場合は、古いプロジェクトを削除してから作ってください。
2. `supabase link --project-ref <新しいプロジェクトの ref>` を実行し、続けて `supabase db push` で DB を作る。
3. ログインの設定をやり直す（[SETUP.md](./SETUP.md) の Auth の手順）。
   - Site URL とリダイレクト URL
   - Google ログイン
   - メールの送信元
4. 下の「1. Cloudflare R2 を準備する」と「2. Supabase に設定してデプロイする」を行う。
5. Vercel の環境変数 `VITE_SUPABASE_URL` と `VITE_SUPABASE_ANON_KEY` を、新しいプロジェクトの値に変えてから再デプロイする。
6. 古いプロジェクトは、動作を確認してから削除する。

利用者は全員、新規登録からやり直しになります。

---

## 写真を引き継ぐ場合の移行手順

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

// 保存先 (R2 など) へのファイル送信
//   Edge Function が発行した署名付き URL に PUT で直接送る (進捗表示付き)。
//   通信が切れた場合は uploadStore 側で自動的にやり直す。

export interface UploadHandle {
  promise: Promise<void>;
  abort: () => void;
}

export function uploadBlob(
  url: string,
  blob: Blob,
  contentType: string,
  onProgress: (loaded: number, total: number) => void,
): UploadHandle {
  const xhr = new XMLHttpRequest();
  const promise = new Promise<void>((resolve, reject) => {
    xhr.open('PUT', url);
    // 保存先に記録され、完了時に申告した形式と一致するか確かめられる
    xhr.setRequestHeader('Content-Type', contentType);
    // 大きな動画でも打ち切られないよう、サイズに応じて待ち時間を延ばす (最低 2 分)
    xhr.timeout = Math.max(120_000, Math.ceil(blob.size / (50 * 1024)) * 1000);
    xhr.upload.onprogress = (e) => onProgress(e.loaded, e.lengthComputable ? e.total : blob.size);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(blob.size, blob.size);
        resolve();
      } else {
        reject(new Error(parseS3Error(xhr.responseText) ?? `upload_failed status: ${xhr.status}`));
      }
    };
    xhr.onerror = () => reject(new Error('network error (xhr status: 0)'));
    xhr.ontimeout = () => reject(new Error('network timeout'));
    xhr.onabort = () => reject(new Error('aborted'));
    xhr.send(blob);
  });
  return { promise, abort: () => xhr.abort() };
}

/** S3 形式のエラー (<Error><Code>...</Code></Error>) からコードを取り出す */
function parseS3Error(text: string): string | null {
  const m = /<Code>([^<]+)<\/Code>/.exec(text);
  return m ? `upload_failed: ${m[1]}` : null;
}

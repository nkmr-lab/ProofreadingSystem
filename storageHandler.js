// storageHandler.js
import { updateButtons } from './UIHandler.js';
import { buildTimelinePayload, loadTimelinePayload, attachAudioSync, applyAtTimeMs, hasFocusEvents } from './timelineHandler.js';
import { getUploadedPDFFile, setUploadedPDFFile, loadPDF, loadAnnotations, pdfDoc } from './pdfHandler.js';
import { enterWebtoon, isWebtoonActive } from './webtoonHandler.js';
import { setAudioSourceOrFallback, setupCleanAudioToggle } from './audioHandler.js';
import { loadSilenceProfile, attachSilenceSkip } from './silenceHandler.js';
import { loadTranscript } from './transcriptHandler.js';
import { loadReview } from './reviewHandler.js';
import { loadSummary } from './summaryHandler.js';
import { loadRequestForCheck } from './requestHandler.js';
import { appState } from './appState.js';
import { getLocalTimeString } from './subModule.js';

export async function loadDataFromServer(_uuid){
  fetch(`api.php?uuid=${_uuid}`)
  .then((response) => response.json())
  .then(async (data) => {
      if (data.status === 'error') {
          // 限定公開で権限が無い等は、そのままメッセージを見せてトップへ誘導
          alert(data.message || '読み込みに失敗しました');
          location.assign('/');
          return;
      }

      // 未チェックの依頼原稿（校正JSONがまだ無い）＝原稿を閲覧ビューで開く（被依頼者ならチェック可）
      if (data.manuscript) {
          appState.isCheckerMode = true;
          await loadRequestForCheck(_uuid);   // request_get→PDF読込・canCheckでviewOnly判定
          updateButtons();
          return;
      }

      // 作成者フラグ・共有相手・公開設定（共有ダイアログ用）
      appState.isOwner = !!data.isOwner;
      appState.recipients = Array.isArray(data.recipients) ? data.recipients : [];
      appState.restricted = (data.restricted !== undefined) ? !!data.restricted : (appState.recipients.length > 0);

      appState.pdfUrl = data.pdf || null;   // ダウンロード用（ビューアはFileを持たない）
      loadPDF(data.pdf);
      await setAudioSourceOrFallback(data.audio);

      loadAnnotations(data.annotations);

      try {
          const parsed = JSON.parse(data.annotations);
          if (parsed && Array.isArray(parsed.events)) {
              loadTimelinePayload(parsed);
          } else {
              loadTimelinePayload({ events: [] });
          }
      } catch (e) {
          console.warn('Failed to parse annotations JSON for events:', e);
          loadTimelinePayload({ events: [] });
      }
      appState.hasWebtoon = hasFocusEvents();   // 縦読みで録られた校正なら縦読み再生を出せる

      const audioEl = document.getElementById('audioPlayer');
      if (audioEl && data.audio) {
          audioEl.src = data.audio;

          // 音声再生と同期（play/seeking で applyAtTimeMs を呼ぶ）
          attachAudioSync(audioEl);

          // 無音スキップ：発話区間を解析してから有効化（解析は非同期・失敗しても再生継続）
          attachSilenceSkip(audioEl);
          loadSilenceProfile(data.audio);

          // 読み込み直後（再生前）でも、現在の再生位置（通常0秒）に合わせて状態を反映
          const tMs = (audioEl.currentTime || 0) * 1000;
          applyAtTimeMs(tMs);
      }

      // クリーン音声（ノイズ除去＋音量調整）が生成済みなら切替トグルを出す。無ければ隠す。
      setupCleanAudioToggle(data.audio, data.audioClean);

      // 自分の校正（または所有者未記録の旧データ）なら削除ボタンを出す
      const delBtn = document.getElementById('deleteReview');
      if (delBtn) delBtn.style.display = data.canDelete ? '' : 'none';

      // 文字起こし（ログイン限定）。未ログインなら transcribe.php が401→UIは出ない
      if (data.audio) loadTranscript(_uuid);
      // AI査読（ログイン限定・原稿PDFが対象なので音声の有無に関係なく）。未ログインは401→UI出ない
      loadReview(_uuid);
      // チェックのまとめ（ログイン限定・録音の文字起こしが材料）。未ログインは401→UI出ない
      if (data.audio) loadSummary(_uuid);

      updateButtons();

      // 縦読みで録られた校正は、閲覧も縦読みをデフォルトにする（チェック時と同じ見え方で読める）。
      // PDF読込は非同期なので pdfDoc が用意できてから入る。トグルでページ表示へ戻せる。
      if (appState.hasWebtoon) autoEnterWebtoonWhenReady();
  })
  .catch((error) => {
      console.error('Error:', error);
  });
}

// 縦読みで録られた校正の閲覧時に、PDFが用意でき次第スクロール再生へ入る。
async function autoEnterWebtoonWhenReady() {
  for (let i = 0; i < 100 && !pdfDoc; i++) {
    await new Promise(r => setTimeout(r, 100));   // pdfDoc 準備待ち（最大10秒）
  }
  if (pdfDoc && appState.hasWebtoon && !isWebtoonActive()) {
    try { enterWebtoon(); } catch (e) { console.warn('auto webtoon failed', e); }
  }
}

// 校正の削除（作成者のみ。サーバ側でも権限チェック）。
export async function deleteReviewFromServer(_uuid){
  if (!_uuid) return;
  if (!confirm('この校正（PDF・音声・手書き）を削除します。元に戻せません。よろしいですか？')) return;
  try {
    const res = await fetch('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'delete', uuid: _uuid }),
    });
    const result = await res.json();
    if (result.status !== 'success') throw new Error(result.message || '削除に失敗しました');
    alert('削除しました。');
    location.assign('/');
  } catch (e) {
    console.error(e);
    alert(e.message || String(e));
  }
}

export async function saveAnnotations(payloadObject) {
  const _uuid = appState.uuid;
  if (!_uuid) throw new Error('UUID is not set');

  const dataObj = payloadObject ?? getPaths();
  const annotationData = JSON.stringify(dataObj);

  const jsonResponse = await fetch('api.php', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ uuid: _uuid, data: annotationData }),
  });

  const jsonResult = await jsonResponse.json();
  if (jsonResult.status !== 'success') {
    throw new Error(jsonResult.message || 'Failed to save JSON');
  }
}

export async function getPdfBlob(){
  const f = getUploadedPDFFile?.();
  if (f instanceof Blob) return f; // File も Blob の一種
  return null;
}

async function downloadBlobAsFile(blob, filename){
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(()=>URL.revokeObjectURL(url), 3000);
}

export async function importZipFile(event){
  const file = event.target.files?.[0];
  if (!file) return;
  try{
    await importDataZipFile(file);
  }catch(err){
    console.error(err);
    alert('ZIP読込に失敗: ' + (err?.message || err));
  } finally {
    event.target.value = '';
  }
}

export async function exportLocalRecordingAsZip({ pdfBlob, audioBlob, audioExt = 'm4a' }){
  if (!window.JSZip) throw new Error('JSZip not loaded');
  if (!pdfBlob)  throw new Error('PDFがローカルにありません（Select File でPDFを選んでください）');
  if (!audioBlob) throw new Error('音声データがありません');

  console.log('audioBlob size', audioBlob?.size);
  if (!audioBlob || audioBlob.size === 0) {
    alert('音声が0KBです。録音データが取得できていません。');
  }

  const payload = buildTimelinePayload();

  const zip = new window.JSZip();
  zip.file('paper.pdf', pdfBlob);
  zip.file(`audio.${audioExt}`, audioBlob);
  zip.file('session.json', JSON.stringify(payload));

  const out = await zip.generateAsync({ type: 'blob' });
  await downloadBlobAsFile(out, "checked_" + getLocalTimeString() + ".zip");
}

export async function importDataZipFile(zipFile){
  if (!window.JSZip) {
    alert('JSZip not loaded');
    return;
  }
  if (!zipFile) return;

  const zip = await window.JSZip.loadAsync(zipFile);

  // ---- helpers ----
  const setAudioFromBlob = (blob) => {
    const audio = document.getElementById('audioPlayer');
    if (!audio) return;
    const url = URL.createObjectURL(blob);
    audio.src = url;
    audio.load();
    // しばらく後に解放（再生に使うので即revokeしない）
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const setPdfFromBlob = (blob) => {
    setUploadedPDFFile?.(blob);
    const url = URL.createObjectURL(blob);
    loadPDF(url);
    // PDFは描画完了まで参照されうるので遅めに解放
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  // ---- 1) PDF（必須）----
  const pdfEntry = zip.file('paper.pdf');
  if (!pdfEntry) {
    alert('zipに paper.pdf が見つかりません');
    return;
  }

  const pdfBlob = await pdfEntry.async('blob');
  setPdfFromBlob(pdfBlob);

  // ---- 2) session.json（あれば最優先）----
  const sessionEntry = zip.file('session.json');
  if (sessionEntry) {
    try {
      const sessionText = await sessionEntry.async('text');
      loadAnnotations(sessionText);
      try {
          const parsed = JSON.parse(sessionText);
          if (parsed && Array.isArray(parsed.events)) {
              loadTimelinePayload(parsed); // timelineHandler 側で payload.events を保持する
          } else {
              loadTimelinePayload({ events: [] });
          }
      } catch (e) {
          console.warn('Failed to parse annotations JSON for events:', e);
          loadTimelinePayload({ events: [] });
      }
    } catch (e) {
      console.warn('Failed to parse session.json', e);
    }
  }

  // ---- 3) audio（sessionの有無に関係なく）----
  const audioEntryM4A = zip.file('audio.m4a');
  const audioEntryMP4 = zip.file('audio.mp4');
  const audioEntryWAV = zip.file('audio.wav');   // ローカル録音/救済はWAV(24kHz)で出る
  const audioEntry = audioEntryM4A || audioEntryMP4 || audioEntryWAV;
  if (audioEntry) {
    let audioBlob = await audioEntry.async('blob');

    // ★ iPhone Safari対策：blob.type が空なら付け直す
    if (!audioBlob.type) {
      const mime = audioEntryMP4 ? 'video/mp4' : (audioEntryWAV ? 'audio/wav' : 'audio/mp4'); // m4aは audio/mp4 が実体
      audioBlob = audioBlob.slice(0, audioBlob.size, mime);
    }

    setAudioFromBlob(audioBlob);

    const audioPlayer = document.getElementById('audioPlayer');
    if (audioPlayer) {
      // iPhoneは load直後 currentTime が取れない/NaN になることがあるので
      audioPlayer.onloadedmetadata = () => {
        attachAudioSync(audioPlayer);
        attachSilenceSkip(audioPlayer);
        loadSilenceProfile(audioPlayer.src);
        const tMs = (audioPlayer.currentTime || 0) * 1000;
        applyAtTimeMs(tMs);
      };
    }
  } else {
    console.warn('No audio in zip');
  }

  // ---- mode/UI：ZIP閲覧は学生モード固定 ----
  appState.isCheckerMode = false;
  updateButtons();
}

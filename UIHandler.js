import { DrawingMode } from "./drawingHandler.js";
import { paths, pdfDoc, handleFileSelect } from "./pdfHandler.js";
import { setHidden, setDisabled } from './htmlHandler.js';
import { appState } from './appState.js';

// ホームのダッシュボード（依頼ボタン・依頼/共有/履歴一覧）はホーム(PDF未読込)でのみ表示。
function setDashboardHidden(hidden) {
    ['requestBox', 'inreviewBox', 'requestsInBox', 'requestsOutBox', 'sharedBox', 'historyBox'].forEach(id => setHidden(id, hidden));
}

export function updateButtons() {
    // 速度トグル/静的モードは閲覧時のみ。既定は隠し、閲覧ブランチで出す。
    setHidden('speedToggle', true);
    setHidden('staticMode', true);
    setHidden('requestCurrent', true);
    setHidden('webtoonToggle', true);   // 縦読みトグルは既定で隠す（チェックモードでのみ出す）
    setHidden('personHistory', true);   // 「この人の履歴」は既定で隠す（依頼のチェック中/閲覧中で出す）
    if( appState.isCheckerMode == false ){
        // 閲覧（結果を見ている）＝ログイン済みならこの人の履歴を出す（結果uuidから依頼者を逆引き）
        setHidden('personHistory', !(appState.loggedIn && appState.uuid));
        setDashboardHidden(true);   // 閲覧時はダッシュボードを隠す
        setHidden('downloadPdf', false);   // PDFダウンロードは閲覧時に出す（共有された校正なのでDL可）
        setHidden('staticMode', false);    // 静的モードボタンは閲覧時に出す
        setHidden('drawing-mode', true);
        setHidden('undo', true);
        setHidden('recordServer', true);
        setHidden('recordLocal', true);
        setHidden('recordStop', true);
        setHidden('recordPause', true);
        setHidden('inputModeBox', true);
        setHidden('touchModeBox', true);
        setHidden('recIndicator', true);
        setHidden('zipControls', true);
        setHidden('pdfControls', true);
        setHidden('description', true);
        setHidden('pdf-container', false);
        setDisabled('drawing-mode', true);
        setDisabled('undo', true);

        if (appState.staticMode){
            // 静的モード：全書き込み表示＋ページ移動＋サムネ一覧。再生系・文字起こし・査読は隠す。
            setHidden('audioPlayer', true);
            setHidden('speedButtons', true);
            setHidden('skipSilence', true);
            setHidden('cleanAudioToggle', true);
            setHidden('shareReview', true);
            setHidden('genTranscript', true);   // 文字起こしは静的モード中は出さない
            setHidden('genSummary', true);       // チェックのまとめも静的モード中は出さない
            setHidden('prev-page', false);
            setHidden('next-page', false);
            setDisabled('prev-page', appState.currentPageNum <= 1);
            setDisabled('next-page', !pdfDoc || appState.currentPageNum >= pdfDoc.numPages);
        } else {
            // 通常の再生ビュー（速度ボタン群は「再生速度」トグルで出す＝ここでは触らない）
            setHidden('audioPlayer', false);
            setHidden('speedToggle', false);
            setHidden('skipSilence', false);
            setHidden('cleanAudioToggle', !appState.hasCleanAudio);   // クリーン版が有るときだけ出す
            setHidden('shareReview', !appState.isOwner);   // 共有は作成者のみ
            setHidden('webtoonToggle', !appState.hasWebtoon);   // 縦読みで録られた校正なら縦読み再生トグルを出す
            setHidden('prev-page', true);
            setHidden('next-page', true);
            setDisabled('prev-page', true);
            setDisabled('next-page', true);
            initPlaybackSpeedUI();
        }
    } else {
        if(pdfDoc){
            document.body.style.overflow = "hidden";
            setDashboardHidden(true);   // 録音/チェック中はダッシュボードを隠す
            setHidden('description', true);
            setHidden('pdf-container', false);

            // 閲覧のみ（被依頼者でない研究室メンバーが依頼原稿を開いた）：
            // 原稿PDFを読む＋ページ送り＋拡大だけ。録音・手書き・保存系は一切出さない。
            if (appState.viewOnly){
                ['recordServer','recordLocal','loginServerBtn','drawing-mode','undo',
                 'recordStop','recordPause','recIndicator','zipControls','reqBanner'].forEach(id => setHidden(id, true));
                setHidden('prev-page', false);
                setHidden('next-page', false);
                setDisabled('prev-page', appState.currentPageNum <= 1);
                setDisabled('next-page', appState.currentPageNum >= pdfDoc.numPages);
                setHidden('homeButton', false);
                setHidden('userMenu', false);
                setHidden('downloadPdf', false);   // 閲覧のみでもPDFは落とせる
                const rec0 = document.getElementById('recordServer');
                if (rec0) rec0.classList.remove('blink');
                return;
            }
            // 入力切替（ペン/指/マウス・ペン優先）は録音/チェック時のみ出す（端末種別はCSSで出し分け）。
            setHidden('inputModeBox', false);
            setHidden('touchModeBox', false);
            // ログイン中はサーバ蓄積に一本化（サーバー録音のみ）。
            // 未ログイン/外部はローカル録音のみ＋ログイン誘導ボタン。
            const loggedIn = !!appState.loggedIn;
            setHidden('recordServer', !loggedIn);
            setDisabled('recordServer', !loggedIn);
            setHidden('recordLocal', loggedIn);
            setDisabled('recordLocal', loggedIn);
            setHidden('loginServerBtn', loggedIn || appState.isRecording);
            setHidden('drawing-mode', false);
            setHidden('undo', false);
            setHidden('webtoonToggle', false);   // チェックモード（PDF読込・非viewOnly）で縦読みトグルを出す
            setHidden('personHistory', !appState.reqUuid);   // 依頼のチェック中は「この人の履歴」を出す

            setHidden('prev-page', false);
            setHidden('next-page', false);
            setDisabled('prev-page', appState.currentPageNum <= 1);
            setDisabled('next-page', appState.currentPageNum >= pdfDoc.numPages);
            setHidden('zipControls', true);
            if( appState.isRecording ){
                setHidden('reqBanner', true);   // 録音開始したら依頼バナーを隠す（邪魔・誤タップ防止）
                // 録音中は「録音開始」ボタン(サーバ/ローカル)は不要＝隠す（録音終了ボタンとインジケータがある）。
                setHidden('recordServer', true);
                setHidden('recordLocal', true);
                setDisabled('recordServer', true);
                setDisabled('recordLocal', true);
                setHidden('recordStop', false);
                setDisabled('recordStop', false);
                setHidden('recordPause', false);
                setDisabled('recordPause', false);
                setHidden('recIndicator', false);
                setDisabled('drawing-mode', false);
                setHidden('homeButton', true);
                setHidden('userMenu', true);     // 録音中はユーザーアイコン不要（音量・経過時間だけでよい）
                setDisabled('undo', !(paths[appState.currentPageNum] != null && paths[appState.currentPageNum].length > 0));
            } else {
                setHidden('homeButton', false);
                setHidden('userMenu', false);    // 録音中以外はユーザーアイコンを表示
                setDisabled('drawing-mode', true);
                setDisabled('undo', true);
                setHidden('recordStop', true);
                setHidden('recordPause', true);
                setHidden('recIndicator', true);
            }
            // 依頼（pr依頼 or LabPay作業中）を開いて録音待ちのときは「サーバー録音」ボタンを点滅させ、
            // 「ここを押して」と知らせる（以前の指示バナーの代わり）。
            const rec = document.getElementById('recordServer');
            if (rec) rec.classList.toggle(
                'blink',
                loggedIn && !appState.isRecording && !!(appState.reqUuid || appState.mrKey)
            );
            // 録音終了ボタンも録音中はふわふわ（開始ボタンと同じく「押せる」合図）
            const stopB = document.getElementById('recordStop');
            if (stopB) stopB.classList.toggle('blink', appState.isRecording);
            // 開いた原稿を人に依頼する。すでに誰かの依頼で開いているときは出さない。
            setHidden('requestCurrent', !loggedIn || appState.isRecording || appState.noRequest
                || !!(appState.reqUuid || appState.mrKey || appState.reviewCb));
            setHidden('downloadPdf', appState.isRecording);   // 録音中以外はPDFダウンロードを出す
        } else {
            document.body.style.overflow = "auto";
            setHidden('description', false);
            setHidden('pdf-container', true);
            setHidden('speedButtons', true);
            setHidden('audioPlayer', true);
            setHidden('recordServer', true);
            setHidden('recordLocal', true);
            setHidden('recIndicator', true);
            setHidden('recordStop', true);
            setHidden('recordPause', true);
            setHidden('loginServerBtn', appState.loggedIn);   // 未ログインならホームでもログイン入口を出す
            setHidden('downloadPdf', true);   // ホーム（PDF未読込）では出さない
            setHidden('prev-page', true);
            setHidden('next-page', true);
            setHidden('drawing-mode', true);
            setHidden('undo', true);
            // ホーム（PDF未読込）は読み込みしかない＝入力切替もホームボタンも不要。
            setHidden('inputModeBox', true);
            setHidden('touchModeBox', true);
            setHidden('homeButton', true);
        }
    }

    // 縦読み（ウェブトゥーン）中はページ送りの概念が無いので ＜前/次＞ を隠す（スッキリ）。
    if (appState.webtoonActive) {
        setHidden('prev-page', true);
        setHidden('next-page', true);
        // 縦読みチェック中は上の二次ボタンをあらかた畳む。
        // 主要操作（録音/手書き⇄スクロール/鉛筆⇄消しゴム/戻す/ページ/利き手）は
        // 画面端の縦フロート(wt-checkfabs)に集約したので、ペン/指/マウス切替や移動/手書き/autoの行は不要。
        if (appState.isCheckerMode && document.body.classList.contains('is-phone')) {
            setHidden('touchModeBox', true);
            setHidden('inputModeBox', true);
            setHidden('requestCurrent', true);
            setHidden('downloadPdf', true);
            setHidden('userMenu', true);     // 自分のアイコンは不要
            setHidden('homeButton', true);   // 縦読み中はホームへ戻る導線も畳む（📄ページで通常表示→🏚️）
        }
        // 縦読み「再生（閲覧）」中のスマホ：上の二次ボタンを畳み、操作は右端の縦フロートへ寄せる。
        // （再生/一時停止・吹き出し・文字起こし・まとめは webtoon の wt-playfabs に集約）
        if (!appState.isCheckerMode && !appState.staticMode && document.body.classList.contains('is-phone')) {
            setHidden('downloadPdf', true);
            setHidden('staticMode', true);
            setHidden('requestCurrent', true);
            setHidden('userMenu', true);
            setHidden('viewFabs', true);     // 文字起こし/まとめは縦フロート側に集約
            setHidden('deleteReview', true); // 録音直後の誤削除防止（削除はページ表示/PCから）
            // 共有ボタンは残す（チェックが終わったら相手に渡すため）。作成者のみ表示は上の分岐で設定済み。
        }
    }

    // スマホのチェック中はツールバーを畳み、録音ボタンが折り返しで隠れないように二次ボタンを隠す。
    // （依頼・PDFダウンロードはホーム等からでき、チェック中は不要）
    if (appState.isCheckerMode && pdfDoc && document.body.classList.contains('is-phone')) {
        setHidden('requestCurrent', true);
        setHidden('downloadPdf', true);
    }

    // 縦読みチェックの縦フロート（録音ボタン等）に、録音開始/終了などの状態変化を反映させる。
    // （webtoonHandler が pr:ui を購読。import 依存を増やさないようイベントで疎結合にする。）
    try { window.dispatchEvent(new Event('pr:ui')); } catch {}
}

// 再生速度ボタンの初期化。updateButtons から何度も呼ばれるので、
// リスナー多重登録を防ぐため一度だけ実行する。
let speedUIReady = false;
export function initPlaybackSpeedUI() {
  if (speedUIReady) return;
  const audioEl = document.getElementById('audioPlayer');
  const container = document.getElementById('speedButtons');
  if (!audioEl || !container) return;

  const btns = Array.from(container.querySelectorAll('.speedBtn'));
  if (btns.length === 0) return;

  const setActive = (rate) => {
    btns.forEach((b) => b.classList.toggle('active', b.dataset.rate === String(rate)));
  };

  audioEl.playbackRate = 1.0;   // 初期状態：等速
  setActive(1.0);

  btns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const r = parseFloat(btn.dataset.rate);
      if (!Number.isFinite(r)) return;
      audioEl.playbackRate = r;
      setActive(r);
    });
  });

  // 外部要因で速度が変わってもUIを追従
  audioEl.addEventListener('ratechange', () => setActive(audioEl.playbackRate));

  speedUIReady = true;
}

export function initFileInputButton() {
    document.getElementById('file-select-button').addEventListener('click', () => {
        document.getElementById('file-input').click();
    });
    document.getElementById('file-input').addEventListener('change', handleFileSelect);
}

export function toggleDrawingMode() {
    appState.drawingMode = DrawingMode.next(appState.drawingMode);

    const btn = document.getElementById('drawing-mode');
    const label = btn.querySelector('.btnlabel') || btn;   // 縦読み時はCSSでアイコン表示(data-mode)
    if(appState.drawingMode === DrawingMode.DRAWING){
        label.innerText = "[描く] 消す";
        btn.dataset.mode = 'draw';
        btn.classList.add('is-drawing');
        btn.classList.remove('is-erasing');
    } else if(appState.drawingMode === DrawingMode.ERASING){
        label.innerText = "描く [消す]";
        btn.dataset.mode = 'erase';
        btn.classList.add('is-erasing');
        btn.classList.remove('is-drawing');
    }
}
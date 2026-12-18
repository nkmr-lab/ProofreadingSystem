// webtoonHandler.js — スマホ用「縦読み（ウェブトゥーン）」モード
// ============================================================================
// ダブルカラムの原稿を、左列(上→下)→右列(上→下)の順に短冊画像へ切り出し、
// 全ページを縦に積んで「単なるスクロール」でチェックできるようにする。
//   - ぶち抜き(段抜き)の図は列境で切れる＝仕様として許容。
//   - 描く/消す/戻すは通常ビューと同じ paths[page]（ページ座標＝getViewport scale:1空間）に保存
//     するので、PCの通常ビューでそのまま時系列再生できる（データ形式が一致）。
//   - 録音中はスクロールで「最前面ページ＋可視矩形」を logPage/logView に流し、再生側が追従する。
//   - v1は「チェックして録る」専用ビュー。再生(音声同期)は従来の通常ビューのまま。
//
// 通常ビュー(pdfSVG / viewportHandler / inputHandler)には一切手を入れず、本ファイルに隔離する。
// ============================================================================

import { pdfDoc, paths } from './pdfHandler.js';
import { appState } from './appState.js';
import { generateSVGPath } from './htmlHandler.js';
import { calculateMedianPressure } from './subModule.js';
import { updateButtons, toggleDrawingMode } from './UIHandler.js';
import { setTouchMode } from './inputHandler.js';
import { togglePauseRecording } from './recordingHandler.js';
import { getRecLevel } from './audioHandler.js';
import { getCaptionAt } from './transcriptHandler.js';
import { openPersonHistory } from './personHistoryHandler.js';
import {
  DrawingMode,
  getWidthFromPressure,
  getHiddenSet,
  hideStrokeShared,
  redrawVisibleNow,
  setFocusBox,
} from './drawingHandler.js';
import {
  getFinalErasedSet,
  logAddStroke,
  logEraseStrokes,
  logPage,
  logFocus,
  isRecordingTimeline,
  computeFocusAt,
  strokesForTime,
  attachAudioSync,
  detachAudioSync,
} from './timelineHandler.js';

const SVG_NS = 'http://www.w3.org/2000/svg';

// 画像の供給解像度（表示サイズ×この倍率で描いてCSS縮小＝文字くっきり）。
const SUPERSAMPLE = 2;
const MAX_CANVAS_PX = 3800;   // フルページ描画の長辺上限（メモリ保護）
const SCROLL_THROTTLE_MS = 60;   // スクロール処理（最前面ページ判定）の間引き

// ---- モジュール状態 ----
const state = {
  active: false,
  mode: 'check',           // 'check'=チェックして録る / 'play'=閲覧(視線追従オートスクロール再生)
  container: null,
  fab: null,
  recFab: null,            // 画面最上部の録音/停止ボタン（音量レベル表示つき）
  micFab: null,            // 右下(左利きは左下)のマイクON/OFFコンテナ（録音中のみ表示）
  checkFabs: null,         // 右端(左利きは左端)の主操作列（スクロール/ペン/消しゴム/戻す）
  cornerFabs: null,        // 左下(左利きは右下)の隅ボタン（利き手/ページ）
  recBtn: null,            // 録音/停止ボタン本体（画面最上部。音量レベル表示つき）
  scrollBtn: null,         // スクロール選択ボタン
  penBtn: null,            // ペン(鉛筆)選択ボタン
  eraserBtn: null,         // 消しゴム選択ボタン
  micBtn: null,            // マイクON/OFFボタン（録音中のみ表示・一時停止に連動）
  meterRAF: null,          // 録音レベルのアニメーションループ（requestAnimationFrame id）
  meterShown: 0,           // 表示中のレベル(0..100)。実レベルへイージングで追従させる
  playFabs: null,          // 再生中の右端縦フロート（再生/吹き出し/文字起こし/まとめ）
  bubble: null,            // 発話の吹き出し（再生同期）
  bubbleBody: null,
  bubbleHidden: false,     // 吹き出しを隠しているか
  bubbleDrag: null,        // 吹き出しドラッグ中の状態
  strips: [],            // { el, img, ink, p, col, px0, py0, colW, colH, scale, rendered }
  colCount: 2,             // 1 or 2
  stripW: 0,               // 短冊の表示幅(px)。広い画面では列が縦長すぎないよう上限で絞る
  builtPortraitW: null,    // 短冊を組んだときの「縦向きの幅」= min(w,h)。回転だけの再構築を避ける判定用
  io: null,                // IntersectionObserver（短冊を近づいたら描画）
  pageRenderPromises: new Map(), // p -> Promise（1ページを2列で1回だけ描く）
  objectUrls: new Set(),
  draw: null,              // 進行中のストローク
  touches: new Map(),      // 接地中の指 pointerId -> {x,y}（手のひら等の追加指を無視する判定用）
  undoStack: [],           // webtoonで描いた {p,id} の履歴（戻す用）
  lastLoggedPage: null,
  lastViewLogAt: 0,
  lastFocusSig: null,
  lastFocusLogAt: 0,
  lastPlayTimeMs: 0,
  resizeTimer: null,
  tmodeWired: false,
};

export function isWebtoonActive() { return state.active; }

// ============================================================================
// スタイル（本ファイルに同梱＝styles.css を汚さない）
// ============================================================================
function ensureStyle() {
  if (document.getElementById('wt-style')) return;
  const css = `
  .wt-container{position:fixed; overflow-y:auto; overflow-x:hidden; background:#ececed;
    -webkit-overflow-scrolling:touch; touch-action:pan-y; overscroll-behavior:contain;
    z-index:40; padding:8px 0 20vh;}
  /* 左端からの横スワイプで、ブラウザが履歴を「戻る」＝ページがめくれるように見える動きをするのを防ぐ。
     縦読み中は横方向のオーバースクロール連鎖を断つ（body→ビューポートに伝播）。縦スクロール(pan-y)は
     そのまま。※iOS Safari は仕様上この指定を無視して戻ることがある。 */
  html.wt-active, body.wt-active{overscroll-behavior-x:none;}
  .wt-strip{position:relative; width:100%; margin:0 auto 8px; background:#fff;
    box-shadow:0 1px 4px rgba(0,0,0,.18);}
  .wt-strip .wt-ph{position:absolute; inset:0; display:flex; align-items:center; justify-content:center;
    color:#b8b8bd; font-size:13px;}
  .wt-img{display:block; width:100%; height:100%; object-fit:fill; background:#fff;}
  .wt-ink{position:absolute; inset:0; width:100%; height:100%; pointer-events:none; overflow:hidden;}
  /* スマホ縦読みチェックは上部ツールバーを隠し、操作はすべてフロートに集約する */
  body.wt-check-phone .toolbar{display:none !important;}
  /* 共通の丸ボタン */
  .wt-fabbtn{appearance:none; border:none; cursor:pointer; border-radius:50%;
    display:flex; flex-direction:column; align-items:center; justify-content:center; gap:1px;
    color:#fff; background:rgba(40,40,46,.88); box-shadow:0 3px 10px rgba(0,0,0,.35);
    line-height:1.0; -webkit-tap-highlight-color:transparent;}
  .wt-fabbtn:active{transform:scale(.95);}
  .wt-fabbtn .ic{font-size:21px;}
  .wt-fabbtn .lab{font-size:9px; font-weight:600; margin-top:1px;}
  /* よく使う操作：右端中央（左利きは左端）＝スクロール・ペン・消しゴム・戻す */
  .wt-checkfabs{position:fixed; right:10px; top:50%; transform:translateY(-50%); z-index:61;
    display:flex; flex-direction:column; align-items:center; gap:10px;}
  .wt-checkfabs.lh{right:auto; left:10px;}
  .wt-checkfabs .wt-fabbtn{width:56px; height:56px;}
  /* ツール3択（スクロール/ペン/消しゴム）：選ばれているものを強調（明るい枠＋色） */
  .wt-checkfabs .wt-tool.is-active{background:rgba(40,110,210,.96); box-shadow:0 0 0 3px rgba(120,180,255,.95), 0 3px 10px rgba(0,0,0,.35);}
  .wt-checkfabs .wt-tool#wtPenBtn.is-active,
  .wt-checkfabs .wt-tool#wtEraserBtn.is-active{background:rgba(214,40,40,.96); box-shadow:0 0 0 3px rgba(255,170,170,.95), 0 3px 10px rgba(0,0,0,.35);}
  /* 録音/停止：画面の一番上の中央。録音中は下から音量レベルが立ち上がる＋パルス（音が入っている様子）。 */
  .wt-rec-top{position:fixed; top:8px; left:50%; transform:translateX(-50%); z-index:63;
    width:60px; height:60px; overflow:hidden;}
  .wt-rec-top:active{transform:translateX(-50%) scale(.95);}
  .wt-rec-top .ic{font-size:23px; position:relative; z-index:2;}
  .wt-rec-top .lab{position:relative; z-index:2;}
  .wt-rec-top .wt-rec-fill{position:absolute; left:0; right:0; bottom:0; height:0%;
    background:linear-gradient(to top, rgba(255,90,90,.98), rgba(255,180,120,.92)); z-index:1;
    pointer-events:none;}
  .wt-rec-top.is-rec{background:rgba(150,24,24,.96); animation:wt-recpulse 1.4s ease-in-out infinite;}
  @keyframes wt-recpulse{0%,100%{box-shadow:0 0 0 0 rgba(214,40,40,.55), 0 3px 10px rgba(0,0,0,.35);}
    50%{box-shadow:0 0 0 7px rgba(214,40,40,0), 0 3px 10px rgba(0,0,0,.35);}}
  /* マイクON/OFF：右下（左利きは左下）。録音中のみ表示。OFF＝ミュート＝灰。 */
  .wt-micfabs{position:fixed; right:10px; bottom:14px; z-index:62; display:flex;}
  .wt-micfabs.lh{right:auto; left:10px;}
  .wt-micfabs .wt-mic{width:56px; height:56px; background:rgba(214,40,40,.92);}
  .wt-micfabs .wt-mic.is-off{background:rgba(90,90,98,.92);}
  /* たまに使う操作：左下（左利きは右下）＝利き手・ページ。触りにくい隅に小さく。 */
  .wt-cornerfabs{position:fixed; left:10px; bottom:14px; z-index:61;
    display:flex; flex-direction:column-reverse; align-items:center; gap:8px;}
  .wt-cornerfabs.lh{left:auto; right:10px;}
  .wt-cornerfabs .wt-fabbtn{width:44px; height:44px; background:rgba(60,60,68,.82);}
  .wt-cornerfabs .wt-fabbtn .ic{font-size:17px;}
  .wt-cornerfabs .wt-fabbtn .lab{font-size:8px;}
  /* 再生中：右端（左利きは左端）の縦フロート（再生/吹き出し/文字起こし/まとめ） */
  .wt-playfabs{position:fixed; right:10px; top:50%; transform:translateY(-50%); z-index:61;
    display:flex; flex-direction:column; gap:10px;}
  .wt-playfabs.lh{right:auto; left:10px;}
  .wt-playfabs button{appearance:none; border:none; cursor:pointer; width:56px; height:56px; border-radius:50%;
    display:flex; align-items:center; justify-content:center; font-size:22px; color:#fff;
    background:rgba(40,40,46,.88); box-shadow:0 3px 10px rgba(0,0,0,.35); -webkit-tap-highlight-color:transparent;}
  .wt-playfabs button:active{transform:scale(.95);}
  .wt-playfabs button.is-off{opacity:.45;}
  /* 発話の吹き出し（ドラッグで移動） */
  .wt-bubble{position:fixed; z-index:62; max-width:min(78vw,520px); min-width:120px;
    background:#fff; color:#141414; border-radius:16px; padding:9px 14px 11px;
    box-shadow:0 5px 18px rgba(0,0,0,.30); border:1px solid rgba(0,0,0,.08);
    touch-action:none; -webkit-user-select:none; user-select:none; cursor:grab;}
  .wt-bubble:active{cursor:grabbing;}
  .wt-bubble::after{content:''; position:absolute; left:26px; bottom:-11px; width:0; height:0;
    border:12px solid transparent; border-top-color:#fff; border-bottom:0;}
  .wt-bubble .wt-grip{display:block; font-size:11px; color:#9a9aa2; margin-bottom:2px;}
  .wt-bubble .wt-btext{font-size:15px; line-height:1.55; white-space:pre-wrap; word-break:break-word;}
  `;
  const el = document.createElement('style');
  el.id = 'wt-style';
  el.textContent = css;
  document.head.appendChild(el);
}

// ============================================================================
// 入室/退室
// ============================================================================
export function toggleWebtoon() {
  if (state.active) exitWebtoon();
  else enterWebtoon();
}

export function enterWebtoon() {
  if (!pdfDoc) { alert('先にPDFを読み込んでください。'); return; }
  if (state.active) return;
  ensureStyle();

  if (!state.container) {
    const c = document.createElement('div');
    c.className = 'wt-container';
    c.id = 'webtoonContainer';
    document.body.appendChild(c);
    state.container = c;
    attachPointerHandlers(c);
    c.addEventListener('scroll', onScroll, { passive: true });
  }
  if (!state.io) {
    state.io = new IntersectionObserver(onIntersect, {
      root: state.container, rootMargin: '600px 0px', threshold: 0.01,
    });
  }

  state.active = true;
  state.mode = appState.isCheckerMode ? 'check' : 'play';
  appState.webtoonActive = true;
  // 左端からの横スワイプでブラウザが「戻る(ページめくり)」をしないよう、縦読み中は印を付ける（CSS参照）
  document.documentElement.classList.add('wt-active');
  document.body.classList.add('wt-active');
  state.lastLoggedPage = null;   // 記録の重複抑制をリセット
  state.lastFocusSig = null;
  state.lastFocusLogAt = 0;
  state.touches.clear();
  window.addEventListener('pr:ui', onWtUi);   // 録音開始/終了など外部の状態変化をフロートに反映
  try { updateButtons(); } catch {}   // ＜前/次＞ を隠す等、ツールバーを縦読み用に
  syncWtCheckPhoneClass();   // 先に印を付ける＝チェック時はツールバーが隠れた状態で上端を測れる
  positionContainer();
  // 通常ビューを隠す（pdfSVG はそのまま＝状態保持）
  const pc = document.getElementById('pdf-container');
  if (pc) pc.style.display = 'none';
  state.container.style.display = 'block';

  buildFab();
  syncTouchAction();
  wireTouchModeButtons();
  window.addEventListener('resize', onResize);

  buildStrips();

  // 閲覧(再生)モード：通常ビューの音声同期を外し、縦読みの視線追従再生に切替える。
  if (state.mode === 'play') {
    try { setFocusBox(null); } catch {}   // 通常ビューの緑枠が残らないよう消す
    const audio = document.getElementById('audioPlayer');
    if (audio) { detachAudioSync(audio); attachWebtoonPlayback(audio); }
    buildBubble();      // 発話の吹き出し（スマホのみ表示）
    buildPlayFabs();    // 右端の縦フロート（再生/吹き出し/文字起こし/まとめ）
  }
  updateToggleLabel();
  syncWtCheckPhoneClass();
  lockOrientation();   // 対応端末では縦固定（iOS Safariタブは非対応＝OSの回転ロック頼み）
}

// 画面の縦固定。Screen Orientation API 対応端末（Android/Chromebook/PC）でのみ効く。
// iOS Safari のタブは未対応で例外になるが握りつぶす（録音やチェックは続行）。
function lockOrientation() {
  try {
    const o = screen.orientation;
    if (o && typeof o.lock === 'function') o.lock('portrait').catch(() => {});
  } catch (_) {}
}
function unlockOrientation() {
  try {
    const o = screen.orientation;
    if (o && typeof o.unlock === 'function') o.unlock();
  } catch (_) {}
}

export function exitWebtoon() {
  if (!state.active) return;
  state.active = false;
  appState.webtoonActive = false;

  state.touches.clear();
  cancelLiveDraw();
  stopMeterLoop();
  window.removeEventListener('resize', onResize);
  window.removeEventListener('pr:ui', onWtUi);

  // 閲覧(再生)モードを抜けるときは、縦読み再生を外して通常ビューの音声同期へ戻す。
  if (state.mode === 'play') {
    const audio = document.getElementById('audioPlayer');
    if (audio) { detachWebtoonPlayback(audio); attachAudioSync(audio); }
  }

  clearStrips();
  if (state.container) state.container.style.display = 'none';
  if (state.fab) state.fab.style.display = 'none';
  if (state.recFab) state.recFab.style.display = 'none';
  if (state.micFab) state.micFab.style.display = 'none';
  if (state.checkFabs) state.checkFabs.style.display = 'none';
  if (state.cornerFabs) state.cornerFabs.style.display = 'none';
  if (state.playFabs) state.playFabs.style.display = 'none';
  if (state.bubble) state.bubble.style.display = 'none';

  const pc = document.getElementById('pdf-container');
  if (pc) pc.style.display = '';
  // 縦読み中に増えた書き込みを通常ビューにも反映
  try { redrawVisibleNow(); } catch {}
  try { updateButtons(); } catch {}   // ＜前/次＞ を戻す等
  updateToggleLabel();
  document.body.classList.remove('wt-check-phone');
  document.documentElement.classList.remove('wt-active');
  document.body.classList.remove('wt-active');
  unlockOrientation();
}

function updateToggleLabel() {
  const b = document.getElementById('webtoonToggle');
  if (!b) return;
  const lb = b.querySelector('.btnlabel') || b;   // 縦読み時はCSSでアイコンだけ(📄)表示
  lb.innerText = state.active ? '📄 ページ' : '📜 縦読み';
  b.classList.toggle('is-drawing', state.active);
}

// スマホの縦読みチェック中だけ body に印を付ける（CSSでアイコン化・時間フロート等）。
function syncWtCheckPhoneClass() {
  const on = state.active && state.mode === 'check' && document.body.classList.contains('is-phone');
  document.body.classList.toggle('wt-check-phone', on);
}

// 通常ビューの描画域の「上端」に合わせて置き、そこから画面下端まで広げる。
// （pdf-container は height:100% で画面下まで届かないことがあり、その高さに合わせると
//   下に無駄な空白帯が出る。上端だけ借りて高さは innerHeight まで使う。）
function containerTop() {
  const pc = document.getElementById('pdf-container');
  if (pc) {
    const r = pc.getBoundingClientRect();
    if (r.height && r.top >= 0) return r.top;   // pc 表示中はその上端
  }
  const tb = document.querySelector('.toolbar');
  return tb ? tb.getBoundingClientRect().bottom : 96;   // pc 非表示(退室後/resize中)はツールバー下
}
function positionContainer() {
  const c = state.container;
  if (!c) return;
  const top = containerTop();
  c.style.left = '0px';
  c.style.top = top + 'px';
  c.style.width = window.innerWidth + 'px';
  c.style.height = (window.innerHeight - top) + 'px';
}

function onResize() {
  if (!state.active) return;
  clearTimeout(state.resizeTimer);
  state.resizeTimer = setTimeout(() => {
    positionContainer();   // コンテナは実ビューポートに合わせる（横向きでも全面）
    if (state.bubble) placeBubble();   // 吹き出しが画面外に出ないよう置き直す
    // スマホで縦向きの幅が変わっていない＝ただの回転なら、短冊は作り直さない
    // （列幅・文字サイズを保ち、回転でのレイアウト崩れ・重い再描画を防ぐ）。
    const phone = document.body.classList.contains('is-phone');
    if (phone && state.builtPortraitW === portraitWidth()) return;
    buildStrips();   // 幅が実際に変わったときだけ作り直す
  }, 200);
}

// ============================================================================
// 短冊の組み立て（まずプレースホルダを並べ、見えたら画像/インクを描く）
// ============================================================================
// 短冊の表示幅を決める。スマホ(細い画面)は従来どおりほぼ全幅。
// 広いブラウザでは全幅にすると1列が画面の何倍も縦長になるため、
// 「1短冊の高さが画面高の MAX_STRIP_VH 倍」を超えないよう幅を絞り、中央に置く。
const MAX_STRIP_VH = 1.5;
// スマホでは端末の「短い辺＝縦向きの幅」を読み幅の基準にする。
// こうすると横向きになっても列幅・文字サイズが変わらず、回転でレイアウトが崩れない
// （横向き時は縦長の列が中央に寄り、左右に余白が出るだけ＝描画座標も壊れない）。
function portraitWidth() { return Math.min(window.innerWidth, window.innerHeight); }
async function computeStripWidth() {
  const c = state.container;
  const phone = document.body.classList.contains('is-phone');
  const avail = phone ? portraitWidth() : (c.clientWidth || window.innerWidth);
  // 高さ上限の基準も縦向きの高さ（長い辺）にして、横向きの短い高さで幅が縮まないようにする
  const vhBasis = phone ? Math.max(window.innerWidth, window.innerHeight) : window.innerHeight;
  let stripW = avail;
  try {
    const first = await pdfDoc.getPage(1);
    const v0 = first.getViewport({ scale: 1 });
    const colW0 = (state.colCount === 2) ? v0.width / 2 : v0.width;
    const colAspect = colW0 / v0.height;            // 1列の 幅/高さ（縦長ほど小さい）
    const maxH = vhBasis * MAX_STRIP_VH;             // 1短冊の高さ上限
    const fullH = stripW / colAspect;                // 全幅にしたときの高さ
    if (fullH > maxH) stripW = Math.round(maxH * colAspect);
    stripW = Math.max(240, Math.min(stripW, avail)); // 下限240px・基準幅は超えない
  } catch {}
  return stripW;
}

async function buildStrips() {
  const c = state.container;
  if (!c || !pdfDoc) return;
  clearStrips();

  const n = pdfDoc.numPages;
  const stripW = await computeStripWidth();
  state.stripW = stripW;
  state.builtPortraitW = portraitWidth();   // この幅で組んだ＝回転だけなら作り直さない

  for (let p = 1; p <= n; p++) {
    let page;
    try { page = await pdfDoc.getPage(p); } catch { continue; }
    if (!state.active) return;   // 途中で退室したら中断
    const vp = page.getViewport({ scale: 1 });
    const PW = vp.width, PH = vp.height;

    const ranges = (state.colCount === 2)
      ? [[0, PW / 2], [PW / 2, PW]]
      : [[0, PW]];

    for (const [a, b] of ranges) {
      const colW = b - a, colH = PH;
      const scale = stripW / colW;
      const stripH = colH * scale;

      const el = document.createElement('div');
      el.className = 'wt-strip';
      el.style.width = stripW + 'px';   // 全幅ではなく上限で絞った幅（margin:auto で中央寄せ）
      el.style.height = stripH + 'px';

      const ph = document.createElement('div');
      ph.className = 'wt-ph';
      ph.textContent = `p.${p}`;
      el.appendChild(ph);

      const img = document.createElement('img');
      img.className = 'wt-img';
      img.alt = '';
      img.style.display = 'none';
      el.appendChild(img);

      const ink = document.createElementNS(SVG_NS, 'svg');
      ink.setAttribute('class', 'wt-ink');
      ink.setAttribute('viewBox', `${a} 0 ${colW} ${colH}`);
      ink.setAttribute('preserveAspectRatio', 'none');
      el.appendChild(ink);

      const strip = { el, img, ink, ph, p, col: (a === 0 ? 0 : 1), px0: a, py0: 0, colW, colH, scale, rendered: false };
      el.__wt = strip;
      c.appendChild(el);
      state.strips.push(strip);
      state.io.observe(el);
    }
  }
}

function clearStrips() {
  if (state.io) { try { state.io.disconnect(); } catch {} }
  for (const u of state.objectUrls) { try { URL.revokeObjectURL(u); } catch {} }
  state.objectUrls.clear();
  state.pageRenderPromises.clear();
  if (state.container) state.container.innerHTML = '';
  state.strips = [];
  // IO は再利用するが observe はクリア済なので作り直す
  if (state.active && state.container) {
    state.io = new IntersectionObserver(onIntersect, {
      root: state.container, rootMargin: '600px 0px', threshold: 0.01,
    });
  }
}

function onIntersect(entries) {
  for (const en of entries) {
    if (!en.isIntersecting) continue;
    const strip = en.target.__wt;
    if (!strip || strip.rendered) continue;
    strip.rendered = true;
    ensurePageImage(strip.p);
    // チェック＝確定書き込み全部 / 再生＝その時点までの書き込み
    if (state.mode === 'play') renderStripInkAtTime(strip, state.lastPlayTimeMs || 0);
    else renderStripInk(strip);
  }
}

// 1ページを1回だけ描画し、その2列ぶんの短冊画像を埋める
function ensurePageImage(p) {
  if (state.pageRenderPromises.has(p)) return state.pageRenderPromises.get(p);
  const prom = (async () => {
    const page = await pdfDoc.getPage(p);
    const base = page.getViewport({ scale: 1 });
    const PW = base.width;
    // buildStrips で決めた表示幅に合わせて描く（短冊の CSS 幅と一致させる）
    const stripW = state.stripW || state.container.clientWidth || window.innerWidth;
    const colW = (state.colCount === 2) ? PW / 2 : PW;

    let renderScale = (stripW / colW) * SUPERSAMPLE;
    let vp = page.getViewport({ scale: renderScale });
    const longSide = Math.max(vp.width, vp.height);
    if (longSide > MAX_CANVAS_PX) {
      renderScale *= MAX_CANVAS_PX / longSide;
      vp = page.getViewport({ scale: renderScale });
    }

    const full = document.createElement('canvas');
    full.width = Math.ceil(vp.width);
    full.height = Math.ceil(vp.height);
    const ctx = full.getContext('2d');
    await page.render({ canvasContext: ctx, viewport: vp }).promise;
    if (!state.active) return;

    // このページの各短冊へ切り出し
    for (const strip of state.strips) {
      if (strip.p !== p) continue;
      const sx = Math.round(strip.px0 * renderScale);
      const sw = Math.round(strip.colW * renderScale);
      const sh = full.height;
      const cnv = document.createElement('canvas');
      cnv.width = sw; cnv.height = sh;
      cnv.getContext('2d').drawImage(full, sx, 0, sw, sh, 0, 0, sw, sh);
      // eslint-disable-next-line no-loop-func
      const blob = await new Promise((res) => cnv.toBlob(res, 'image/png'));
      if (!blob || !state.active) continue;
      const url = URL.createObjectURL(blob);
      state.objectUrls.add(url);
      strip.img.onload = () => { strip.img.style.display = 'block'; if (strip.ph) strip.ph.style.display = 'none'; };
      strip.img.src = url;
    }
  })().catch((e) => { console.warn('webtoon render failed p=' + p, e); })
     .finally(() => { /* promise は残してもよい（再描画防止） */ });
  state.pageRenderPromises.set(p, prom);
  return prom;
}

// ============================================================================
// 確定ストロークの描画（短冊ごと・通常ビューと同じ hidden/消去集合を尊重）
// ============================================================================
function visibleStrokesForColumn(strip) {
  const all = paths?.[strip.p] || [];
  if (!Array.isArray(all) || all.length === 0) return [];
  const hidden = getHiddenSet(strip.p);
  const erasedTl = getFinalErasedSet(strip.p);
  const x0 = strip.px0, x1 = strip.px0 + strip.colW;
  const out = [];
  for (const s of all) {
    if (!s || !s.id) continue;
    if (hidden.has(s.id) || erasedTl.has(s.id)) continue;
    const pts = s.points;
    if (!Array.isArray(pts) || pts.length < 2) continue;
    // この列に1点でも入っているストロークだけ描く（他列専有は skip）
    let hit = false;
    for (let i = 0; i < pts.length; i++) {
      const px = pts[i].x;
      if (px >= x0 && px <= x1) { hit = true; break; }
    }
    if (hit) out.push(s);
  }
  return out;
}

// この列に1点でも入っているか
function inColumn(strip, stroke) {
  const pts = stroke && stroke.points;
  if (!Array.isArray(pts)) return false;
  const x0 = strip.px0, x1 = strip.px0 + strip.colW;
  for (let i = 0; i < pts.length; i++) { const px = pts[i].x; if (px >= x0 && px <= x1) return true; }
  return false;
}

// 短冊に strokes を描き直す（確定パスだけ入れ替え・進行中liveは残す）。列外は描かない。
function paintStrip(strip, strokes) {
  const kids = Array.from(strip.ink.childNodes);
  for (const k of kids) {
    if (k.classList && k.classList.contains('wt-live')) continue;
    strip.ink.removeChild(k);
  }
  for (const s of strokes) {
    if (!s || !Array.isArray(s.points) || s.points.length < 2) continue;
    if (!inColumn(strip, s)) continue;
    const d = generateSVGPath(s.points, 1);   // ページ座標そのまま（viewBox空間）
    const median = calculateMedianPressure(s.points);
    const width = getWidthFromPressure(median, strip.scale);
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', `rgba(255,0,0,${0.8 + median * 0.2})`);
    path.setAttribute('stroke-width', width);
    path.setAttribute('vector-effect', 'non-scaling-stroke');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    strip.ink.appendChild(path);
  }
}

// チェック用：確定した全書き込み（hidden/消去を除外）を描く
function renderStripInk(strip) {
  paintStrip(strip, visibleStrokesForColumn(strip));
}

// 再生用：timeMs までに書かれたぶんだけ描く（書き途中は部分表示）。変化が無ければ再描画しない。
function renderStripInkAtTime(strip, timeMs) {
  const strokes = strokesForTime(strip.p, timeMs);
  const sig = strip.p + '|' + strokes.map(s => (s.id || '') + '.' + (s.points ? s.points.length : 0)).join(',');
  if (strip.__inkSig === sig) return;
  strip.__inkSig = sig;
  paintStrip(strip, strokes);
}

function rerenderPageInk(p) {
  for (const strip of state.strips) if (strip.p === p) renderStripInk(strip);
}

// ============================================================================
// 入力（描く/消す）— 指は touchMode に従う。ペン/マウスは常に描く。縦スクロールはネイティブ。
// ============================================================================
function shouldDraw(e) {
  if (state.mode !== 'check') return false;   // 再生(閲覧)モードは読み取り専用＝描かない
  if (appState.isPaused) return false;
  // ✋スクロール中（touchMode==='move'）は、ペンでも描かずに縦スクロール(pan-y)に任せる。
  // ＝ペンで短くドラッグして動かそうとしたのが手書きになってしまうのを防ぐ（指は元々描かない）。
  if (appState.touchMode === 'move') return false;
  if (e.pointerType === 'pen')   return !!appState.inputMode.pen;
  if (e.pointerType === 'mouse') return !!appState.inputMode.mouse;
  if (e.pointerType === 'touch') {
    if (!appState.inputMode.touch) return false;
    if (appState.penOnly) return false;             // ペン優先：指は描かない（スクロールはする）
    if (performance.now() < (appState.penActiveUntil || 0)) return false; // palm rejection
    return appState.touchMode === 'draw';           // ✍️手書きのときだけ指で描く
  }
  return false;
}

// 指で描くモードのときだけ縦スクロールを止める（それ以外は pan-y でスクロール優先）
function syncTouchAction() {
  if (!state.container) return;
  const touchDraw = (appState.touchMode === 'draw') && !appState.penOnly;
  state.container.style.touchAction = touchDraw ? 'none' : 'pan-y';
}

function wireTouchModeButtons() {
  if (state.tmodeWired) { syncTouchAction(); return; }
  ['touchModeDraw', 'touchModeAuto', 'touchModeMove', 'penOnly'].forEach((id) => {
    document.getElementById(id)?.addEventListener('click', () => setTimeout(syncTouchAction, 0));
  });
  state.tmodeWired = true;
}

function stripFromPoint(clientX, clientY) {
  const el = document.elementFromPoint(clientX, clientY);
  const w = el && el.closest ? el.closest('.wt-strip') : null;
  return w ? w.__wt : null;
}

function pageCoord(strip, clientX, clientY) {
  const r = strip.el.getBoundingClientRect();
  let fx = (clientX - r.left) / Math.max(1, r.width);
  let fy = (clientY - r.top) / Math.max(1, r.height);
  return { x: strip.px0 + fx * strip.colW, y: strip.py0 + fy * strip.colH };
}

// 手書きモード（指で描く設定）が有効か＝このとき touch-action:none でネイティブ
// スクロールが止まるので、2本指スクロールを自前で用意する必要がある。
function touchDrawOn() {
  return state.mode === 'check' && !appState.isPaused
    && !!appState.inputMode.touch && !appState.penOnly
    && appState.touchMode === 'draw';
}

// 描きかけ（live）を確定せず破棄する（退室した等）
function cancelLiveDraw() {
  const d = state.draw;
  if (!d) return;
  try { if (d.live && d.live.parentNode) d.live.parentNode.removeChild(d.live); } catch {}
  try { state.container.releasePointerCapture(d.pointerId); } catch {}
  state.draw = null;
}

function attachPointerHandlers(c) {
  c.addEventListener('pointerdown', onDown, { passive: false });
  c.addEventListener('pointermove', onMove, { passive: false });
  c.addEventListener('pointerup', onUp, { passive: false });
  c.addEventListener('pointercancel', onUp, { passive: false });
}

function onDown(e) {
  if (!state.active) return;
  if (e.pointerType === 'pen') appState.penActiveUntil = performance.now() + 800;

  // 指の本数を追う。手書きモード(touch-action:none)で既に1本描いている間に触れた
  // 追加の指（手のひら・親指など）は無視する＝描画を指1本に固定して乱さない。
  // こうすると「短い線を描いたのに動く」誤作動が起きない（スクロールは✋モードで行う）。
  if (e.pointerType === 'touch') {
    state.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (touchDrawOn() && state.draw && e.pointerId !== state.draw.pointerId) {
      e.preventDefault();
      return;
    }
  }

  if (!shouldDraw(e)) return;   // スクロールに任せる

  const strip = stripFromPoint(e.clientX, e.clientY);
  if (!strip) return;

  e.preventDefault();
  try { state.container.setPointerCapture(e.pointerId); } catch {}

  const erasing = (appState.drawingMode === DrawingMode.ERASING);
  const pt = pageCoord(strip, e.clientX, e.clientY);
  const live = document.createElementNS(SVG_NS, 'path');
  live.setAttribute('class', 'wt-live');
  live.setAttribute('fill', 'none');
  live.setAttribute('vector-effect', 'non-scaling-stroke');
  live.setAttribute('stroke-linecap', 'round');
  live.setAttribute('stroke-linejoin', 'round');
  live.setAttribute('stroke', erasing ? 'rgba(100,100,200,0.9)' : 'rgba(255,0,0,1)');
  live.setAttribute('stroke-width', erasing ? 10 : 2);
  strip.ink.appendChild(live);

  const pressure = (e.pointerType === 'touch') ? (e.pressure || 0.5) : (e.pressure || 0.5);
  state.draw = {
    pointerId: e.pointerId, strip, erasing, live,
    points: [{ x: pt.x, y: pt.y, pressure, ts: Date.now() }],
    pSum: pressure, pCount: 1,
  };
  updateLive();
}

function onMove(e) {
  if (e.pointerType === 'touch' && state.touches.has(e.pointerId)) {
    state.touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
  }

  const d = state.draw;
  if (!d || e.pointerId !== d.pointerId) return;
  e.preventDefault();
  const push = (ev) => {
    const pt = pageCoord(d.strip, ev.clientX, ev.clientY);
    if (!Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;
    const pressure = ev.pressure || 0.5;
    d.points.push({ x: pt.x, y: pt.y, pressure, ts: Date.now() });
    d.pSum += pressure; d.pCount++;
  };
  const coalesced = (typeof e.getCoalescedEvents === 'function') ? e.getCoalescedEvents() : null;
  if (coalesced && coalesced.length > 1) coalesced.forEach(push);
  else push(e);
  updateLive();
}

function updateLive() {
  const d = state.draw;
  if (!d) return;
  const dStr = generateSVGPath(d.points.length === 1 ? [d.points[0], d.points[0]] : d.points, 1);
  d.live.setAttribute('d', dStr);
  if (!d.erasing) {
    const meanP = d.pSum / Math.max(1, d.pCount);
    d.live.setAttribute('stroke-width', getWidthFromPressure(meanP, d.strip.scale));
  }
}

function onUp(e) {
  if (e.pointerType === 'touch') state.touches.delete(e.pointerId);

  const d = state.draw;
  if (!d || e.pointerId !== d.pointerId) return;
  e.preventDefault();
  try { state.container.releasePointerCapture(e.pointerId); } catch {}
  state.draw = null;

  const p = d.strip.p;
  // live を消す（確定分は再描画で出す）
  if (d.live.parentNode) d.live.parentNode.removeChild(d.live);

  if (d.erasing) {
    const ids = eraseHit(p, d.points, d.strip.scale);
    if (ids.length) { for (const id of ids) hideStrokeShared(p, id); rerenderPageInk(p); }
    return;
  }

  if (d.points.length === 1) d.points.push({ ...d.points[0], ts: Date.now() });
  if (d.points.length >= 2) {
    const id = (crypto && crypto.randomUUID) ? crypto.randomUUID()
      : 's-' + Math.random().toString(16).slice(2) + '-' + Date.now().toString(16);
    if (!paths[p]) paths[p] = [];
    paths[p].push({ type: 'path', id, points: d.points });
    logAddStroke(p, id);
    state.undoStack.push({ p, id });
    renderStripInk(d.strip);
  }
}

// 消しゴム：消し軌跡(ページ座標)から半径内のストロークを拾う
function eraseHit(p, eraserPts, scale) {
  const all = paths?.[p] || [];
  if (!Array.isArray(all) || all.length === 0) return [];
  const hidden = getHiddenSet(p);
  const rPage = 12 / Math.max(0.001, scale);  // 画面12px→ページ座標
  const r2 = rPage * rPage;
  const ep = [];
  for (let i = 0; i < eraserPts.length; i += 2) ep.push(eraserPts[i]);
  ep.push(eraserPts[eraserPts.length - 1]);

  const out = [];
  for (const s of all) {
    if (!s || !s.id || hidden.has(s.id)) continue;
    const pts = s.points;
    if (!Array.isArray(pts)) continue;
    let hit = false;
    for (let i = 0; i < pts.length && !hit; i += 2) {
      const sp = pts[i];
      for (const e of ep) {
        const dx = sp.x - e.x, dy = sp.y - e.y;
        if (dx * dx + dy * dy <= r2) { hit = true; break; }
      }
    }
    if (hit) out.push(s.id);
  }
  return out;
}

// ツールバーの「戻す」から呼ぶ（縦読み中はこちらを使う）
export function webtoonUndo() {
  for (let i = state.undoStack.length - 1; i >= 0; i--) {
    const { p, id } = state.undoStack[i];
    if (getHiddenSet(p).has(id)) continue;   // 既に消えている分は飛ばす
    hideStrokeShared(p, id);
    state.undoStack.splice(i, 1);
    rerenderPageInk(p);
    return;
  }
}

// ============================================================================
// スクロール → 録音タイムライン（最前面ページ＋可視矩形）
// ============================================================================
function onScroll() {
  if (!state.active) return;
  const now = performance.now();
  if (now - state.lastViewLogAt < SCROLL_THROTTLE_MS) return;
  state.lastViewLogAt = now;

  // 画面内の短冊を全部拾い、ビューポート中央に最も近いものを「最前面」とする
  const c = state.container;
  const cr = c.getBoundingClientRect();
  const midY = cr.top + cr.height / 2;
  const visible = [];   // {strip, r}
  let best = null, bestDist = Infinity;
  for (const strip of state.strips) {
    const r = strip.el.getBoundingClientRect();
    if (r.bottom < cr.top || r.top > cr.bottom) continue;  // 画面外
    visible.push({ strip, r });
    const sc = r.top + r.height / 2;
    const dist = Math.abs(sc - midY);
    if (dist < bestDist) { bestDist = dist; best = strip; }
  }
  if (!best) return;
  appState.currentPageNum = best.p;

  if (!isRecordingTimeline()) return;

  // ページ切替
  if (state.lastLoggedPage !== best.p) {
    logPage(best.p);
    state.lastLoggedPage = best.p;
  }

  // 視線枠(focus)：見ていた「列＋縦の帯」をページ正規化で記録。
  // ★viewではなくfocus＝再生側はズームせず緑枠で見せる（ブルブル震え対策）。
  // ★最前面と同じページで画面に入っている短冊ごとに矩形を作る＝左右の段をまたぐと2枚。
  //   （ページをまたぐ場合は最前面ページのぶんだけ＝page-matagiは割り切り。）
  //   変化があるとき＆150ms間隔でだけ記録して、イベント数を抑える。
  const pageW = best.colW * state.colCount;   // 元ページ幅（2列なら colW×2）
  const pageH = best.colH;
  const rects = [];
  for (const { strip, r } of visible) {
    if (strip.p !== best.p) continue;   // 同一ページの列だけ（左右段またぎを拾う）
    const visTopFrac = Math.min(1, Math.max(0, (cr.top - r.top) / r.height));
    const visBotFrac = Math.min(1, Math.max(0, (cr.bottom - r.top) / r.height));
    rects.push({
      nx: strip.px0 / pageW,
      nw: strip.colW / pageW,
      ny: (strip.py0 + visTopFrac * strip.colH) / pageH,
      nh: Math.max(0.02, (visBotFrac - visTopFrac) * strip.colH / pageH),
    });
  }
  if (rects.length === 0) return;

  // 左列→右列の順に並べる（枠の対応を安定させる）
  rects.sort((a, b) => a.nx - b.nx);
  const sig = best.p + '|' + rects
    .map(v => v.nx.toFixed(2) + ',' + v.ny.toFixed(3) + ',' + v.nw.toFixed(2) + ',' + v.nh.toFixed(3))
    .join(';');
  if (sig !== state.lastFocusSig && (now - (state.lastFocusLogAt || 0) >= 150)) {
    logFocus(best.p, rects);
    state.lastFocusSig = sig;
    state.lastFocusLogAt = now;
  }
}

// ============================================================================
// 閲覧(再生)：音声に合わせて視線追従オートスクロール＋手書き時系列表示
// ============================================================================
let playTimer = null;

function attachWebtoonPlayback(audioEl) {
  detachWebtoonPlayback(audioEl);
  const start = () => {
    clearInterval(playTimer);
    playTimer = setInterval(() => {
      if (!audioEl.paused && !audioEl.ended) applyPlaybackAtTime((audioEl.currentTime || 0) * 1000, false);
    }, 66);   // 約15fps
  };
  const stop = () => { clearInterval(playTimer); playTimer = null; };
  const seek = () => applyPlaybackAtTime((audioEl.currentTime || 0) * 1000, true);   // シークは即寄せ
  audioEl.__wtHandlers = { start, stop, seek };
  audioEl.addEventListener('play', start);
  audioEl.addEventListener('pause', stop);
  audioEl.addEventListener('ended', stop);
  audioEl.addEventListener('seeking', seek);
  applyPlaybackAtTime((audioEl.currentTime || 0) * 1000, true);   // 初期反映（再生前でも現在位置へ）
  if (!audioEl.paused && !audioEl.ended) start();
}

function detachWebtoonPlayback(audioEl) {
  clearInterval(playTimer); playTimer = null;
  const h = audioEl && audioEl.__wtHandlers;
  if (!h) return;
  audioEl.removeEventListener('play', h.start);
  audioEl.removeEventListener('pause', h.stop);
  audioEl.removeEventListener('ended', h.stop);
  audioEl.removeEventListener('seeking', h.seek);
  delete audioEl.__wtHandlers;
}

function applyPlaybackAtTime(timeMs, snap) {
  if (!state.active || state.mode !== 'play' || !state.container || state.strips.length === 0) return;
  state.lastPlayTimeMs = timeMs;

  // 1) 視線追従オートスクロール：focus の各矩形（左右段またぎなら2枚）の帯中心を平均し、
  //    その位置を画面中央へ寄せる。
  const f = computeFocusAt(timeMs);
  if (f && f.rects && f.rects.length) {
    let sum = 0, cnt = 0;
    for (const v of f.rects) {
      const col = (v.nx >= 0.25) ? 1 : 0;     // nx≈0.5→右列 / ≈0→左列
      const strip = state.strips.find(s => s.p === f.page && s.col === col)
                 || state.strips.find(s => s.p === f.page);
      if (strip && strip.el.offsetHeight) {
        const bandCenter = v.ny + v.nh / 2;
        sum += strip.el.offsetTop + bandCenter * strip.el.offsetHeight;
        cnt++;
      }
    }
    if (cnt) {
      const target = sum / cnt - state.container.clientHeight / 2;
      const cur = state.container.scrollTop;
      const next = snap ? target : (cur + (target - cur) * 0.3);   // 再生中はイージング、シーク/初期は即
      state.container.scrollTop = Math.max(0, next);
    }
  }

  // 2) 画面近辺の短冊に、timeMs までの手書きを時系列表示
  const cr = state.container.getBoundingClientRect();
  for (const strip of state.strips) {
    const r = strip.el.getBoundingClientRect();
    if (r.bottom < cr.top - 200 || r.top > cr.bottom + 200) continue;
    renderStripInkAtTime(strip, timeMs);
  }

  // 3) 発話の吹き出しを現在時刻の発話に更新
  updateBubble(timeMs);
}

// ============================================================================
// 発話の吹き出し（再生に同期した1つ・ドラッグで移動・位置は記憶）＋ 右端の縦フロート
// スマホの縦読み再生のときだけ出す。
// ============================================================================
const BUBBLE_POS_KEY = 'wtBubblePos';         // {fx,fy} ビューポート比で記憶（回転でも概ね維持）
const BUBBLE_HIDE_KEY = 'wtBubbleHidden';

function buildBubble() {
  if (!document.body.classList.contains('is-phone')) return;   // スマホのみ
  state.bubbleHidden = (localStorage.getItem(BUBBLE_HIDE_KEY) === '1');
  if (!state.bubble) {
    const b = document.createElement('div');
    b.className = 'wt-bubble';
    b.id = 'wtBubble';
    const grip = document.createElement('span');
    grip.className = 'wt-grip';
    grip.textContent = '💬 発話（ドラッグで移動）';
    const body = document.createElement('div');
    body.className = 'wt-btext';
    b.appendChild(grip);
    b.appendChild(body);
    document.body.appendChild(b);
    state.bubble = b;
    state.bubbleBody = body;
    attachBubbleDrag(b);
    placeBubble();
  }
  state.bubble.style.display = 'none';   // 中身が決まるまで出さない（updateBubble で出す）
  updateBubble(state.lastPlayTimeMs || 0);
}

function placeBubble() {
  const b = state.bubble;
  if (!b) return;
  let pos = null;
  try { pos = JSON.parse(localStorage.getItem(BUBBLE_POS_KEY)); } catch {}
  const w = b.offsetWidth || 260, h = b.offsetHeight || 64;
  let left, top;
  if (pos && isFinite(pos.fx) && isFinite(pos.fy)) {
    left = pos.fx * window.innerWidth;
    top = pos.fy * window.innerHeight;
  } else {                                 // 既定：下寄り中央
    left = (window.innerWidth - w) / 2;
    top = window.innerHeight - h - 96;
  }
  left = Math.max(6, Math.min(window.innerWidth - w - 6, left));
  top = Math.max(60, Math.min(window.innerHeight - h - 6, top));
  b.style.left = left + 'px';
  b.style.top = top + 'px';
}

function attachBubbleDrag(b) {
  const onDown = (e) => {
    const r = b.getBoundingClientRect();
    state.bubbleDrag = { dx: e.clientX - r.left, dy: e.clientY - r.top, id: e.pointerId };
    try { b.setPointerCapture(e.pointerId); } catch {}
    e.preventDefault();
  };
  const onMove = (e) => {
    const d = state.bubbleDrag;
    if (!d || e.pointerId !== d.id) return;
    e.preventDefault();
    const w = b.offsetWidth, h = b.offsetHeight;
    let left = Math.max(6, Math.min(window.innerWidth - w - 6, e.clientX - d.dx));
    let top = Math.max(60, Math.min(window.innerHeight - h - 6, e.clientY - d.dy));
    b.style.left = left + 'px';
    b.style.top = top + 'px';
  };
  const onUp = (e) => {
    const d = state.bubbleDrag;
    if (!d || e.pointerId !== d.id) return;
    state.bubbleDrag = null;
    try { b.releasePointerCapture(e.pointerId); } catch {}
    const r = b.getBoundingClientRect();
    try { localStorage.setItem(BUBBLE_POS_KEY, JSON.stringify({ fx: r.left / window.innerWidth, fy: r.top / window.innerHeight })); } catch {}
  };
  b.addEventListener('pointerdown', onDown, { passive: false });
  b.addEventListener('pointermove', onMove, { passive: false });
  b.addEventListener('pointerup', onUp, { passive: false });
  b.addEventListener('pointercancel', onUp, { passive: false });
}

function updateBubble(timeMs) {
  const b = state.bubble;
  if (!b) return;
  if (state.bubbleHidden) { b.style.display = 'none'; return; }
  const cap = getCaptionAt((timeMs || 0) / 1000);
  if (!cap || !cap.text) { b.style.display = 'none'; return; }
  if (state.bubbleBody.textContent !== cap.text) state.bubbleBody.textContent = cap.text;
  if (b.style.display === 'none') { b.style.display = ''; placeBubble(); }
  else b.style.display = '';
}

function buildPlayFabs() {
  const phone = document.body.classList.contains('is-phone');
  if (state.mode !== 'play' || !phone) { if (state.playFabs) state.playFabs.style.display = 'none'; return; }
  if (!state.playFabs) {
    const wrap = document.createElement('div');
    wrap.className = 'wt-playfabs';
    wrap.id = 'wtPlayFabs';
    const mk = (id, label, title) => {
      const btn = document.createElement('button');
      btn.id = id; btn.title = title; btn.textContent = label;
      wrap.appendChild(btn); return btn;
    };
    const playBtn = mk('wtPlayBtn', '▶', '再生 / 一時停止');
    const bubBtn  = mk('wtBubbleBtn', '💬', '発話の吹き出しを表示 / 非表示');
    const trBtn   = mk('wtTrBtn', '📝', '文字起こし');
    const sumBtn  = mk('wtSumBtn', '🗒️', 'チェックのまとめ');
    document.body.appendChild(wrap);
    state.playFabs = wrap;

    playBtn.addEventListener('click', () => {
      const a = document.getElementById('audioPlayer');
      if (!a) return;
      if (a.paused) a.play?.().catch(() => {}); else a.pause?.();
    });
    bubBtn.addEventListener('click', () => {
      state.bubbleHidden = !state.bubbleHidden;
      try { localStorage.setItem(BUBBLE_HIDE_KEY, state.bubbleHidden ? '1' : '0'); } catch {}
      bubBtn.classList.toggle('is-off', state.bubbleHidden);
      updateBubble(state.lastPlayTimeMs || 0);
    });
    // 文字起こし/まとめは既存ボタン（上部 or 隠し）をそのまま叩いて機能を再利用
    trBtn.addEventListener('click', () => document.getElementById('genTranscript')?.click());
    sumBtn.addEventListener('click', () => document.getElementById('genSummary')?.click());

    // 再生状態をボタンに反映
    const a = document.getElementById('audioPlayer');
    if (a) {
      const refl = () => { playBtn.textContent = a.paused ? '▶' : '⏸'; };
      a.addEventListener('play', refl);
      a.addEventListener('pause', refl);
      a.addEventListener('ended', refl);
      refl();
    }
    bubBtn.classList.toggle('is-off', state.bubbleHidden);
  }
  state.playFabs.style.display = 'flex';
  applyHandedness();   // 左利きなら左端へ
}

// ============================================================================
// 画面に浮くボタン（チェック中・スマホ縦読み）
// ============================================================================
// 上のツールバーは隠し（CSS wt-check-phone）、操作をすべてフロートに置く:
//   - 録音/停止 … 画面の一番上の中央。録音中は音量レベル＋パルスを表示。
//   - スクロール / ペン / 消しゴム（3択・押すと切替）＋ 戻す … 右端中央（左利きは左端＝親指で届く位置）
//   - マイクON/OFF（録音中のみ） … 右下（左利きは左下）
//   - 利き手 / 履歴 / ページ … 左下（左利きは右下＝触りにくい隅）
// ✋スクロール(touchMode==='move')中は指もペンもマウスも描かず、純粋に移動専用。
// 🖊️ペン/🧽消しゴム(touchMode==='draw')のときだけ描く/消す。
const HAND_KEY = 'wtLefthand';
function isLefthand() { return localStorage.getItem(HAND_KEY) === '1'; }
function applyHandedness() {
  const left = isLefthand();
  // lh クラスで各群が左右入れ替わる（主列: 右↔左 / マイク: 右下↔左下 / 隅: 左下↔右下 / 再生列: 右↔左）
  // 録音/停止は画面最上部の中央なので左右反転しない。
  if (state.checkFabs)  state.checkFabs.classList.toggle('lh', left);
  if (state.micFab)     state.micFab.classList.toggle('lh', left);
  if (state.cornerFabs) state.cornerFabs.classList.toggle('lh', left);
  if (state.playFabs)   state.playFabs.classList.toggle('lh', left);
}

// 録音の開始/終了（上部の本物のボタンを叩いて既存処理を再利用）
function toggleRecord() {
  if (appState.isRecording) { document.getElementById('recordStop')?.click(); return; }
  const rs = document.getElementById('recordServer');
  if (rs && !rs.disabled) { rs.click(); return; }   // ログイン時＝サーバー録音
  document.getElementById('recordLocal')?.click();  // 未ログイン時のフォールバック
}

function mkFab(id, icon, lab, title) {
  const b = document.createElement('button');
  b.className = 'wt-fabbtn'; b.id = id; b.title = title;
  b.innerHTML = `<span class="ic">${icon}</span>` + (lab ? `<span class="lab">${lab}</span>` : '');
  return b;
}

function buildFab() {
  buildCheckFabs();
}

// 消しゴムON/OFFを「確実に」その状態へ設定する（toggleDrawingMode は反転だけなので差分ぶん叩く）。
// drawingMode の初期値は 0（Symbol でない）なので、最大2回まで反転させて目的の状態へ寄せる。
function setEraser(on) {
  const want = on ? DrawingMode.ERASING : DrawingMode.DRAWING;
  let guard = 0;
  while (appState.drawingMode !== want && guard++ < 3) toggleDrawingMode();
}

// 現在のツール（'scroll' | 'pen' | 'eraser'）を求める。
function currentTool() {
  if (appState.touchMode !== 'draw') return 'scroll';
  return (appState.drawingMode === DrawingMode.ERASING) ? 'eraser' : 'pen';
}

// ツールを切り替える（スクロール＝指でスクロール / ペン＝描く / 消しゴム＝消す）。
function selectTool(tool) {
  if (tool === 'scroll') {
    setTouchMode('move');
  } else {
    setTouchMode('draw');
    setEraser(tool === 'eraser');
  }
  syncTouchAction();
  updateCheckFabs();
}

function buildCheckFabs() {
  const phone = document.body.classList.contains('is-phone');
  if (state.mode !== 'check' || !phone) {
    if (state.recFab)    state.recFab.style.display = 'none';
    if (state.micFab)    state.micFab.style.display = 'none';
    if (state.checkFabs) state.checkFabs.style.display = 'none';
    if (state.cornerFabs) state.cornerFabs.style.display = 'none';
    stopMeterLoop();
    return;
  }
  if (!state.checkFabs) {
    // 録音/停止：画面の一番上の中央（音量レベル表示つき）
    const recBtn = mkFab('wtRecBtn', '●', '録音', 'サーバー録音の開始 / 停止');
    recBtn.classList.add('wt-rec-top');
    const fill = document.createElement('span');     // 音量レベル表示（録音中、下から立ち上がる）
    fill.className = 'wt-rec-fill';
    recBtn.insertBefore(fill, recBtn.firstChild);
    recBtn.addEventListener('click', () => { toggleRecord(); });   // 反映は pr:ui で
    document.body.appendChild(recBtn);
    state.recFab = recBtn;
    state.recBtn = recBtn;

    // 主操作列：右端中央（スクロール / ペン / 消しゴム / 戻す）
    const col = document.createElement('div');
    col.className = 'wt-checkfabs';
    col.id = 'wtCheckFabs';
    const scrollBtn = mkFab('wtScrollBtn', '✋', 'スクロール', '指でスクロール'); scrollBtn.classList.add('wt-tool');
    const penBtn    = mkFab('wtPenBtn',    '🖊️', 'ペン',       '指・ペンで描く'); penBtn.classList.add('wt-tool');
    const eraserBtn = mkFab('wtEraserBtn', '🧽', '消しゴム',   '書き込みを消す'); eraserBtn.classList.add('wt-tool');
    const undoBtn   = mkFab('wtUndoBtn',   '↩️', '戻す',       '直前の書き込みを戻す');
    col.append(scrollBtn, penBtn, eraserBtn, undoBtn);
    document.body.appendChild(col);
    state.checkFabs = col;
    state.scrollBtn = scrollBtn;
    state.penBtn = penBtn;
    state.eraserBtn = eraserBtn;

    scrollBtn.addEventListener('click', () => selectTool('scroll'));
    penBtn.addEventListener('click',    () => selectTool('pen'));
    eraserBtn.addEventListener('click', () => selectTool('eraser'));
    undoBtn.addEventListener('click',   () => { webtoonUndo(); });

    // マイク ON/OFF：右下（録音中のみ表示）
    const mic = document.createElement('div');
    mic.className = 'wt-micfabs';
    mic.id = 'wtMicFabs';
    const micBtn = mkFab('wtMicBtn', '🎙️', '録音中', 'マイク ON / OFF（OFFの間は録音しない）'); micBtn.classList.add('wt-mic');
    mic.append(micBtn);
    document.body.appendChild(mic);
    state.micFab = mic;
    state.micBtn = micBtn;
    // マイク ON/OFF＝既存の一時停止（音声を止め、タイムラインの時計も止めるので再生とズレない）。
    micBtn.addEventListener('click', () => { togglePauseRecording(); updateCheckFabs(); });

    // 隅の操作：左下（利き手・履歴・ページ）
    const corner = document.createElement('div');
    corner.className = 'wt-cornerfabs';
    corner.id = 'wtCornerFabs';
    const pageBtn = mkFab('wtPageBtn', '📄', 'ページ', '通常のページ表示に戻る');
    const histBtn = mkFab('wtHistBtn', '📇', '履歴',   'この人への過去のチェック履歴');
    const handBtn = mkFab('wtHandBtn', '🫱', '利き手', '利き手（ボタンを左右に入れ替え）');
    corner.append(pageBtn, histBtn, handBtn);   // column-reverse なので画面では ページが下・利き手が上
    document.body.appendChild(corner);
    state.cornerFabs = corner;

    pageBtn.addEventListener('click', () => { toggleWebtoon(); });
    histBtn.addEventListener('click', () => {
      openPersonHistory(appState.reqUuid ? { req: appState.reqUuid } : { result: appState.uuid });
    });
    handBtn.addEventListener('click', () => {
      try { localStorage.setItem(HAND_KEY, isLefthand() ? '0' : '1'); } catch {}
      applyHandedness();
      updateCheckFabs();
    });
  }
  state.recFab.style.display = 'flex';
  state.checkFabs.style.display = 'flex';
  state.cornerFabs.style.display = 'flex';
  // マイクは録音中だけ出すので表示可否は updateCheckFabs に任せる（ここでは出さない）。
  applyHandedness();
  updateCheckFabs();
}

// 録音/停止ボタンに音量レベルを反映（下からの塗りの高さ）。
function setRecBtnLevel(pct) {
  const fill = state.recBtn && state.recBtn.querySelector('.wt-rec-fill');
  if (fill) fill.style.height = Math.max(0, Math.min(100, pct)) + '%';
}

// 録音中だけ、マイク音量をボタンに滑らかに反映し続ける（音が入っている様子を見せる）。
function startMeterLoop() {
  if (state.meterRAF) return;
  const tick = () => {
    if (!state.active || state.mode !== 'check' || !appState.isRecording) {
      state.meterRAF = null; state.meterShown = 0; setRecBtnLevel(0); return;
    }
    const target = appState.isPaused ? 0 : getRecLevel();   // ミュート中は0＝記録されていないことが分かる
    state.meterShown += (target - state.meterShown) * 0.35;  // イージングでブルブルを抑える
    setRecBtnLevel(state.meterShown);
    state.meterRAF = requestAnimationFrame(tick);
  };
  state.meterRAF = requestAnimationFrame(tick);
}
function stopMeterLoop() {
  if (state.meterRAF) { cancelAnimationFrame(state.meterRAF); state.meterRAF = null; }
  state.meterShown = 0;
  setRecBtnLevel(0);
}

function updateCheckFabs() {
  // 録音/停止（●＝録音開始 / ■＝停止）。録音中はパルス＋音量レベル表示。
  const rec = state.recBtn;
  const recording = !!appState.isRecording;
  if (rec) {
    rec.classList.toggle('is-rec', recording);
    const ic = rec.querySelector('.ic'), lb = rec.querySelector('.lab');
    if (ic) ic.textContent = recording ? '■' : '●';
    if (lb) lb.textContent = recording ? '停止' : '録音';
    rec.title = recording ? 'タップで録音を停止' : 'タップでサーバー録音を開始';
  }
  // 録音中だけ音量メーターを回す（それ以外は止めて0に）
  if (recording) startMeterLoop(); else stopMeterLoop();

  // ツール3択（スクロール / ペン / 消しゴム）：選ばれているものを強調。
  const tool = currentTool();
  if (state.scrollBtn) state.scrollBtn.classList.toggle('is-active', tool === 'scroll');
  if (state.penBtn)    state.penBtn.classList.toggle('is-active', tool === 'pen');
  if (state.eraserBtn) state.eraserBtn.classList.toggle('is-active', tool === 'eraser');

  // マイク ON/OFF：右下。録音中だけ表示。OFF（＝一時停止中）は灰色＋🔇。
  if (state.micFab) state.micFab.style.display = recording ? 'flex' : 'none';
  const mic = state.micBtn;
  if (mic) {
    const off = !!appState.isPaused;
    mic.classList.toggle('is-off', off);
    const ic = mic.querySelector('.ic'), lb = mic.querySelector('.lab');
    if (ic) ic.textContent = off ? '🔇' : '🎙️';
    if (lb) lb.textContent = off ? 'ミュート' : '録音中';
  }
  // 利き手アイコン
  const hand = state.cornerFabs?.querySelector('#wtHandBtn');
  if (hand) { const ic = hand.querySelector('.ic'); if (ic) ic.textContent = isLefthand() ? '🫲' : '🫱'; }
}

// 外部の状態変化（録音開始/終了など）をフロートに反映する（UIHandler が pr:ui を投げる）
function onWtUi() {
  if (state.active && state.mode === 'check') updateCheckFabs();
}

// main.js から1回だけ配線
export function initWebtoon() {
  const btn = document.getElementById('webtoonToggle');
  if (btn) btn.addEventListener('click', toggleWebtoon);
  updateToggleLabel();
}

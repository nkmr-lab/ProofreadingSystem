// transcriptHandler.js — OpenAI Whisper の文字起こしを同期字幕として表示（研究室ログイン限定）。
// 行クリックでその時刻へジャンプ、再生中は現在行をハイライト＆自動スクロール。
import { appState } from './appState.js';
import { escapeHtml, makePanel } from './subModule.js';

let segments = [];
let audioEl = null;
let listEl = null;
let panelEl = null;
let panel = null;      // makePanel(show/toggle)
let btnEl = null;
let curIdx = -1;
let synced = false;

function fmt(t){
  const s = Math.max(0, Math.floor(t));
  return String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0');
}
export function initTranscriptUI(){
  panelEl = document.getElementById('transcriptPanel');
  panel   = makePanel(panelEl, 't-open');
  listEl  = document.getElementById('transcriptList');
  btnEl   = document.getElementById('genTranscript');
  if (btnEl) btnEl.addEventListener('click', onButton);
  const closeBtn = document.getElementById('transcriptClose');
  if (closeBtn) closeBtn.addEventListener('click', () => panel.show(false));
  const regenBtn = document.getElementById('transcriptRegen');
  if (regenBtn) regenBtn.addEventListener('click', () => {
    if (confirm('文字起こしをやり直します（APIを再度呼びます）。よろしいですか？')) generate(true);
  });
}

let polling = false;

// 生成完了までGETで静かに待つ（長尺はサーバ側で時間がかかる＝504でも裏で継続している）。
// 失敗扱いのalertは出さない＝「録音が壊れた」という誤解を生まないため。
async function pollUntilReady(uuid, { maxMs = 10 * 60 * 1000, everyMs = 5000 } = {}){
  if (polling) return false;
  polling = true;
  const t0 = Date.now();
  try {
    while (Date.now() - t0 < maxMs){
      await new Promise(r => setTimeout(r, everyMs));
      try {
        const res = await fetch('transcribe.php?uuid=' + encodeURIComponent(uuid));
        if (!res.ok) continue;
        const d = await res.json();
        if (d.has && Array.isArray(d.segments) && d.segments.length){
          segments = d.segments;
          renderCaptions();
          if (btnEl) btnEl.textContent = '📝 文字起こし';
          panel.show(true);
          return true;
        }
        // state==='processing' はまだ生成中＝待つ
      } catch (_) { /* 一時的な失敗は無視して待つ */ }
    }
  } finally { polling = false; }
  if (btnEl) btnEl.textContent = '📝 文字起こし（準備中…）';   // 時間切れ：失敗ではなく「まだ」
  return false;
}

// 閲覧ページ読み込み時。未ログインは transcribe.php が401→静かに終了（UIも出さない）。
export async function loadTranscript(uuid){
  if (!uuid || !btnEl) return;
  try {
    const res = await fetch('transcribe.php?uuid=' + encodeURIComponent(uuid));
    if (res.status === 401) return;   // 未ログイン：文字起こしUIは出さない
    const data = await res.json();
    btnEl.style.display = '';          // ログイン済みならボタンを出す
    if (data.has && Array.isArray(data.segments) && data.segments.length){
      segments = data.segments;
      renderCaptions();
      btnEl.textContent = '📝 文字起こし';
      panel.show(true);                 // 既定で字幕を表示（音声なしでも読める。✕で閉じられる）
    } else if (data.state === 'processing'){
      // 録音直後など：まだ生成中。失敗扱いにせず「準備中」を出して完了まで待つ。
      btnEl.textContent = '⏳ 文字起こしを準備中…';
      pollUntilReady(uuid);
    } else {
      btnEl.textContent = '📝 文字起こし';   // 未生成：押すと生成
    }
  } catch (e) {
    console.warn('文字起こしの取得に失敗:', e);
  }
}

async function onButton(){
  if (segments.length){ panel.toggle(); return; }   // 生成済み→表示切替
  await generate();                                 // 未生成→生成
}

async function generate(force = false){
  const uuid = appState.uuid;
  if (!uuid) return;
  btnEl.disabled = true;
  btnEl.textContent = '⏳ 文字起こし中…';
  try {
    const body = 'uuid=' + encodeURIComponent(uuid) + (force ? '&force=1' : '');
    try {
      const res = await fetch('transcribe.php', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        keepalive: true,
      });
      if (res.ok){
        const data = await res.json();
        if (data.has && Array.isArray(data.segments) && data.segments.length){
          segments = data.segments;
          renderCaptions();
          btnEl.textContent = '📝 文字起こし';
          panel.show(true);
          return;
        }
        // 音声が無い等の本当のエラーだけ知らせる（準備中・504は下のポーリングへ）。
        if (data.status === 'error' && data.state !== 'processing'){
          alert('文字起こしできません: ' + (data.message || '') + '\n（録音と手書きは保存済みです）');
          btnEl.textContent = '📝 文字起こし';
          return;
        }
      }
      // res.ok=false（504等）や state=processing → 裏で生成継続中。ポーリングで待つ。
    } catch (_) { /* ネットワーク/タイムアウト → 裏で継続とみなしてポーリング */ }
    btnEl.textContent = '⏳ 文字起こしを準備中…';
    await pollUntilReady(uuid);
  } finally {
    btnEl.disabled = false;
  }
}

function renderCaptions(){
  audioEl = document.getElementById('audioPlayer');
  if (!listEl) return;
  listEl.innerHTML = '';
  segments.forEach((seg, i) => {
    const row = document.createElement('div');
    row.className = 'cap-row';
    row.dataset.i = i;
    row.innerHTML = `<span class="cap-t">${fmt(seg.start)}</span><span class="cap-x">${escapeHtml(seg.text)}</span>`;
    row.addEventListener('click', () => {
      if (audioEl){ audioEl.currentTime = seg.start; audioEl.play?.().catch(()=>{}); }
    });
    listEl.appendChild(row);
  });
  if (audioEl && !synced){
    audioEl.addEventListener('timeupdate', highlight);
    synced = true;
  }
}

// 縦読み再生の「発話吹き出し」用：字幕があるか／ある時刻の直近の発話を返す。
export function hasCaptions(){ return segments.length > 0; }
export function getCaptionAt(tSec){
  if (!segments.length) return null;
  let idx = -1;
  for (let i = 0; i < segments.length; i++){
    if (segments[i].start <= tSec) idx = i; else break;   // start<=t の最後＝直近の発話
  }
  if (idx < 0) return null;
  return { i: idx, text: segments[idx].text, start: segments[idx].start, end: segments[idx].end };
}

function highlight(){
  if (!segments.length || !audioEl || !listEl) return;
  const t = audioEl.currentTime;
  let idx = -1;
  for (let i = 0; i < segments.length; i++){
    if (t >= segments[i].start && t < segments[i].end){ idx = i; break; }
    if (t < segments[i].start) break;
  }
  if (idx === curIdx) return;
  const rows = listEl.children;
  if (curIdx >= 0 && rows[curIdx]) rows[curIdx].classList.remove('active');
  curIdx = idx;
  if (idx >= 0 && rows[idx]){
    rows[idx].classList.add('active');
    rows[idx].scrollIntoView({ block: 'nearest' });
  }
}


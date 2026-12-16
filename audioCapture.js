// audioCapture.js — pr の録音コア（AudioWorklet 方式。MediaRecorder は使わない）。
//
//   マイク → AudioWorklet(pr-capture, audioWorklet.js) で 24kHz/16bit/mono の生PCMを
//   100msごとに受け取り、約5秒ぶんを1チャンクにまとめて IndexedDB に積む。
//     ・サーバ録音: バックグラウンドで api.php(ingest_chunk)へ順次追記アップロード。
//                  終了時に ingest_finish でサーバが ffmpeg で m4a へ組み立てる。
//     ・ローカル録音: アップロードせず、終了時に全チャンクを 1本の WAV(24kHz) にして返す。
//
//   MediaRecorder の「一時停止したまま stop() すると stop が来ずハング」「30分級の
//   単一録画が落ちると全消え」を根本回避する。一時停止中はチャンク生成を止めるだけ
//   （音声はタイムライン時計と同じく一時停止分を含まない）。録音表示も正直に止められる。
//
//   LabRec(rec.nkmr.io) の worklet+キュー方式を踏襲。pr 用に 24kHz・サーバ組み立てへ調整。

import { appState } from './appState.js';
import { startRecUI, stopRecUI, setRecLevel } from './audioHandler.js';

const OUT_RATE        = 24000;          // audioWorklet.js の OUT_RATE と一致させる
const BYTES_PER_SAMPLE = 2;             // s16le
const FRAME_MS        = 100;            // worklet が1メッセージで渡す長さ
const FRAMES_PER_CHUNK = 50;            // 100ms * 50 = 5秒/チャンク
const GAP_WARN_MS     = 1500;           // これ以上フレームが途切れたら「録れてないかも」警告
const DRAIN_TIMEOUT_MS = 90_000;        // 終了時のアップロード吐き切り待ちの上限

// ---- IndexedDB（チャンク置き場）----
const DB_NAME = 'pr_rec';
const STORE   = 'chunks';               // keyPath 'seq'（0..）, value {seq, buf:ArrayBuffer}

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: 'seq' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
function txStore(db, mode) { return db.transaction(STORE, mode).objectStore(STORE); }
function idbReq(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }

async function dbClear(db)        { const s = txStore(db, 'readwrite'); await idbReq(s.clear()); }
async function dbPut(db, rec)     { const s = txStore(db, 'readwrite'); await idbReq(s.put(rec)); }
async function dbGet(db, seq)     { const s = txStore(db, 'readonly');  return idbReq(s.get(seq)); }
async function dbGetAll(db)       { const s = txStore(db, 'readonly');  return idbReq(s.getAll()); }

// ---- モジュール状態 ----
let ctx = null, node = null, stream = null, source = null;
let db = null;
let mode = null;            // 'server' | 'local'
let recUuid = null;

let frames = [];            // 現在のチャンクに溜めている Int16Array（100msごと）
let seq = 0;                // これまでに作ったチャンク数（= 次に積む seq）
let finalized = false;      // stop 済み（partial flush 完了）フラグ
let paused = false;
let active = false;

let lastFrameAt = 0;
let gapTimer = null;
let warnedGap = false;
let onGap = null;           // フレーム途切れ検知のコールバック（UI 警告用）

// ---- 画面ロック対策（Wake Lock）と、ロック明けのマイク復帰 ----
let wakeLock = null;
let lifecycleArmed = false;
let recoverArmed = false;
let recovering = false;
let recoverGestureHandler = null;

let uploadSeq = 0;          // 次にアップロードすべき seq（サーバ録音）
let serverBytes = 0;        // サーバが受領済みのバイト数（= 次の off）
let pumpPromise = null;     // アップロードループ

// dBFS(-99..0) → レベルバー%（音量メーター）
function dbToPct(d) {
  if (!Number.isFinite(d)) return 0;
  return Math.max(0, Math.min(100, Math.round((d + 60) * 2.2)));
}

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// frames を1本の Int16Array に連結して ArrayBuffer を返す
function concatFrames(list) {
  let n = 0;
  for (const f of list) n += f.length;
  const out = new Int16Array(n);
  let o = 0;
  for (const f of list) { out.set(f, o); o += f.length; }
  return out.buffer;   // ArrayBuffer（byteLength = n*2）
}

// 溜まっている frames を1チャンクとして IndexedDB に積む（空なら何もしない）
async function flushChunk() {
  if (frames.length === 0) return;
  const buf = concatFrames(frames);
  frames = [];
  const mySeq = seq++;
  await dbPut(db, { seq: mySeq, buf });
}

// ---- サーバ録音：チャンクを順次アップロード ----
async function postInit(uuid) {
  const form = new FormData();
  form.append('action', 'ingest_init');
  form.append('uuid', uuid);
  const res = await fetch('api.php', { method: 'POST', body: form });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j || j.status !== 'success') throw new Error(j?.message || `ingest_init HTTP ${res.status}`);
  return j.have | 0;
}

async function postChunk(uuid, off, buf) {
  const form = new FormData();
  form.append('action', 'ingest_chunk');
  form.append('uuid', uuid);
  form.append('off', String(off));
  form.append('chunk', new Blob([buf], { type: 'application/octet-stream' }), 'c.pcm');
  const res = await fetch('api.php', { method: 'POST', body: form });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j || j.status !== 'success') throw new Error(j?.message || `ingest_chunk HTTP ${res.status}`);
  return j.have | 0;   // サーバ上の累積バイト数（次の off）
}

async function postFinish(uuid) {
  const form = new FormData();
  form.append('action', 'ingest_finish');
  form.append('uuid', uuid);
  const res = await fetch('api.php', { method: 'POST', body: form });
  const j = await res.json().catch(() => null);
  if (!res.ok || !j || j.status !== 'success') throw new Error(j?.message || `ingest_finish HTTP ${res.status}`);
  return j;   // { audio }
}

// アップロードループ：seq 順に、録音が続く限り吐き続ける。
// チャンクは消さずに残す（最後まで失敗したらローカル WAV として丸ごと救済するため）。
async function pump() {
  for (;;) {
    if (uploadSeq < seq) {
      const rec = await dbGet(db, uploadSeq);
      if (!rec) { await sleep(100); continue; }
      try {
        serverBytes = await postChunk(recUuid, serverBytes, rec.buf);
        uploadSeq++;
      } catch (e) {
        // ネットワーク一時不調：録音は止めず、少し待って再送（順序は保たれる）
        await sleep(1200);
      }
    } else if (finalized) {
      return;                 // 全チャンク送信済み＆録音終了
    } else {
      await sleep(150);       // 新しいチャンク待ち
    }
  }
}

// ---- WAV 組み立て（ローカル録音・救済用。24kHz/16bit/mono）----
function toWav(pcm /* Int16Array */) {
  const dataBytes = pcm.length * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const v = new DataView(buf);
  const wr = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  wr(0, 'RIFF'); v.setUint32(4, 36 + dataBytes, true); wr(8, 'WAVE');
  wr(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);      // PCM
  v.setUint16(22, 1, true);                                                  // mono
  v.setUint32(24, OUT_RATE, true);
  v.setUint32(28, OUT_RATE * 2, true);                                       // byte rate
  v.setUint16(32, 2, true);                                                  // block align
  v.setUint16(34, 16, true);                                                 // bits
  wr(36, 'data'); v.setUint32(40, dataBytes, true);
  new Int16Array(buf, 44).set(pcm);
  return buf;
}

async function assembleWavBlob() {
  const all = await dbGetAll(db);
  all.sort((a, b) => a.seq - b.seq);
  let total = 0;
  for (const r of all) total += r.buf.byteLength;
  const pcm = new Int16Array(total / 2);
  let o = 0;
  for (const r of all) { const a = new Int16Array(r.buf); pcm.set(a, o); o += a.length; }
  return new Blob([toWav(pcm)], { type: 'audio/wav' });
}

// worklet から届く100msフレーム（PCM＋dBFS）。録音中/復帰後で共通に使う。
function onFrame(e) {
  const d = e.data;
  if (!d || !d.pcm) return;
  lastFrameAt = performance.now();
  // 音が戻った＝途切れ警告・復帰待ちを解除
  if (warnedGap || recoverArmed) { warnedGap = false; disarmRecoverGesture(); }
  setRecLevel(dbToPct(d.db));
  if (!active || paused) return;          // 停止後/一時停止中は捨てる
  frames.push(new Int16Array(d.pcm));
  if (frames.length >= FRAMES_PER_CHUNK) { flushChunk().catch(err => console.warn('flushChunk failed', err)); }
}

// マイク→AudioContext→worklet のグラフを作る（開始時・ロック明けの作り直しで共通）。
async function buildAudioGraph() {
  stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === 'suspended') { try { await ctx.resume(); } catch (_) {} }
  await ctx.audioWorklet.addModule('audioWorklet.js');
  node = new AudioWorkletNode(ctx, 'pr-capture', { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
  source = ctx.createMediaStreamSource(stream);
  source.connect(node);
  node.connect(ctx.destination);            // worklet は出力を書かない＝無音。グラフを確実に駆動させるため接続。
  node.port.onmessage = onFrame;
  lastFrameAt = performance.now();
}

// 画面をロックさせない（対応端末のみ・iOS16.4+/Android可。非対応や拒否は無視して録音継続）。
async function requestWakeLock() {
  try {
    if (navigator.wakeLock?.request && document.visibilityState === 'visible') {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener?.('release', () => { wakeLock = null; });
    }
  } catch (_) { wakeLock = null; }
}
function releaseWakeLock() {
  try { wakeLock && wakeLock.release(); } catch (_) {}
  wakeLock = null;
}

// 画面復帰（visible）で：Wake Lock を取り直し、ctx/マイクを復帰させる。
function onVisible() {
  if (document.visibilityState !== 'visible' || !active) return;
  requestWakeLock();
  tryRecover(true);
}
function armLifecycle() {
  if (lifecycleArmed) return;
  lifecycleArmed = true;
  document.addEventListener('visibilitychange', onVisible);
  requestWakeLock();
}
function disarmLifecycle() {
  if (!lifecycleArmed) return;
  lifecycleArmed = false;
  document.removeEventListener('visibilitychange', onVisible);
  disarmRecoverGesture();
  releaseWakeLock();
}

// 自動で戻らないとき、次のユーザー操作（タップ）を合図に確実に再開する
// （iOS は suspend 明けの resume/getUserMedia にユーザー操作が要る）。
function armRecoverGesture() {
  if (recoverArmed) return;
  recoverArmed = true;
  recoverGestureHandler = () => { disarmRecoverGesture(); tryRecover(true); };
  window.addEventListener('pointerdown', recoverGestureHandler, { passive: true });
  window.addEventListener('touchend', recoverGestureHandler, { passive: true });
}
function disarmRecoverGesture() {
  recoverArmed = false;
  if (recoverGestureHandler) {
    window.removeEventListener('pointerdown', recoverGestureHandler);
    window.removeEventListener('touchend', recoverGestureHandler);
    recoverGestureHandler = null;
  }
}

// マイク入力の復帰。full=false は ctx.resume() だけ（タイマーからの軽い再試行）。
// full=true は ctx 作り直し／マイク取り直しまで行う（visible・タップ時）。
async function tryRecover(full) {
  if (recovering || !active || paused || finalized) return;
  recovering = true;
  try {
    if (full && (!ctx || ctx.state === 'closed')) {
      try { source && source.disconnect(); } catch (_) {}
      try { node && node.disconnect(); } catch (_) {}
      try { stream && stream.getTracks().forEach(t => t.stop()); } catch (_) {}
      node = null; source = null; stream = null; ctx = null;
      await buildAudioGraph();               // db/seq は保持したまま録音継続
      return;
    }
    if (ctx && ctx.state === 'suspended') { try { await ctx.resume(); } catch (_) {} }
    if (full) {
      const tr = stream && stream.getAudioTracks ? stream.getAudioTracks()[0] : null;
      if (!tr || tr.readyState === 'ended') {   // マイクのトラックが死んでいたら取り直して繋ぎ直す
        try { source && source.disconnect(); } catch (_) {}
        try { stream && stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        source = ctx.createMediaStreamSource(stream);
        source.connect(node);
      }
    }
    // ★lastFrameAt はここで触らない：実フレームが来るまで途切れ検知を生かす
  } catch (e) {
    console.warn('audio recover failed', e);
  } finally {
    recovering = false;
  }
}

// ---- 録音開始 ----
// mode: 'server' | 'local'。onGapWarn: フレームが途切れた時に1度だけ呼ぶ（UI警告用）。
export async function startCapture(uuid, _mode, { onGapWarn } = {}) {
  if (!uuid) throw new Error('UUID is required to start recording.');
  if (!navigator.mediaDevices?.getUserMedia) throw new Error('この端末はマイク録音に対応していません。');
  if (!window.AudioWorkletNode) throw new Error('この端末は AudioWorklet に対応していません。');

  recUuid = uuid;
  mode = _mode;
  onGap = typeof onGapWarn === 'function' ? onGapWarn : null;

  frames = [];
  seq = 0;
  uploadSeq = 0;
  serverBytes = 0;
  finalized = false;
  paused = false;
  warnedGap = false;
  pumpPromise = null;

  db = await openDb();
  await dbClear(db);                        // 前回録音の残骸を掃除

  await buildAudioGraph();                   // マイク→ctx→worklet（復帰時も同じ経路を使う）

  // サーバ録音は先に init（0から追記開始）してからアップロードループを回す
  if (mode === 'server') {
    serverBytes = await postInit(uuid);     // 0
    active = true;
    pumpPromise = pump();
  } else {
    active = true;
  }

  // フレーム途切れ監視（worklet 死亡・マイク喪失・画面ロックの検知）
  gapTimer = setInterval(() => {
    if (!active || paused) return;
    if (performance.now() - lastFrameAt > GAP_WARN_MS) {
      tryRecover(false);          // まず軽く自動再開（ctx.resume）を試す
      if (!warnedGap) {
        warnedGap = true;
        armRecoverGesture();      // 戻らなければ次のタップで確実に再開
        if (onGap) try { onGap(); } catch (_) {}
      }
    }
  }, 500);

  armLifecycle();                 // 画面ロック抑止＋復帰ハンドラ
  startRecUI();
  appState.isRecording = true;
}

// ---- 一時停止/再開（音声）----
// 一時停止中はチャンクを作らない＝音声にも一時停止分が入らない（タイムライン時計と一致）。
export function setCapturePaused(p) { paused = !!p; }

// マイク/グラフを閉じる（stop 系から呼ぶ共通処理）
function teardown() {
  try { node && (node.port.onmessage = null); } catch (_) {}
  try { node && node.port.postMessage('stop'); } catch (_) {}
  try { source && source.disconnect(); } catch (_) {}
  try { node && node.disconnect(); } catch (_) {}
  try { stream && stream.getTracks().forEach(t => t.stop()); } catch (_) {}
  try { ctx && ctx.close(); } catch (_) {}
  clearInterval(gapTimer); gapTimer = null;
  disarmLifecycle();                         // Wake Lock 解放・復帰ハンドラ撤去
  node = null; source = null; stream = null; ctx = null;
}

// ---- サーバ録音の終了 ----
//   返り値:
//     { status:'success', audio }         … サーバで m4a 組み立て完了
//     { status:'upload_error', wavBlob }  … 送信/組み立て失敗。手元の全チャンクを WAV で救済
export async function stopCaptureServer() {
  if (!active && !finalized) return { status: 'error' };
  active = false;
  await flushChunk();          // 端数チャンクを確定
  finalized = true;
  stopRecUI();
  appState.isRecording = false;

  // アップロードの吐き切りを待つ（上限つき）
  try {
    await Promise.race([
      pumpPromise ?? Promise.resolve(),
      sleep(DRAIN_TIMEOUT_MS).then(() => { throw new Error('upload drain timeout'); }),
    ]);
    const j = await postFinish(recUuid);
    await dbClear(db);
    return { status: 'success', audio: j.audio };
  } catch (err) {
    console.error('server recording finalize failed:', err);
    try {
      const wavBlob = await assembleWavBlob();   // 送れた分も含め手元の全チャンクで丸ごと救済
      await dbClear(db);
      return { status: 'upload_error', wavBlob };
    } catch (e2) {
      console.error('WAV fallback failed:', e2);
      return { status: 'error' };
    }
  } finally {
    teardown();
  }
}

// ---- ローカル録音の終了 ----
//   返り値: { status:'local', wavBlob }（24kHz/16bit/mono の WAV）
export async function stopCaptureLocal() {
  if (!active && !finalized) return { status: 'error' };
  active = false;
  await flushChunk();
  finalized = true;
  stopRecUI();
  appState.isRecording = false;
  try {
    const wavBlob = await assembleWavBlob();
    await dbClear(db);
    return { status: 'local', wavBlob };
  } catch (e) {
    console.error('local assemble failed:', e);
    return { status: 'error' };
  } finally {
    teardown();
  }
}

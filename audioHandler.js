// audioHandler.js — 録音済み音声の再生まわり（音源切替・クリーン音声）と、
//   録音中の画面表示（録音インジケータ・経過タイマー・音量メーター）。
//   録音そのもの（マイク取り込み・チャンク化・保存）は audioCapture.js（AudioWorklet方式）が担う。
import { attachAudioSync, getRecordingMs } from './timelineHandler.js';
import { appState } from './appState.js';

export async function setAudioSourceOrFallback(audioUrl) {
    const audio = document.getElementById('audioPlayer');
    if (!audio) return;

    // まずサーバ音声を試す
    if (audioUrl) {
        audio.src = audioUrl;
        audio.load();

        // サーバに無い/403/壊れてる等は error イベントで拾える
        const ok = await new Promise((resolve) => {
            const onCanPlay = () => cleanup(true);
            const onErr = () => cleanup(false);

            const cleanup = (v) => {
                audio.removeEventListener('canplaythrough', onCanPlay);
                audio.removeEventListener('error', onErr);
                resolve(v);
            };

            audio.addEventListener('canplaythrough', onCanPlay, { once: true });
            audio.addEventListener('error', onErr, { once: true });

            // iOSで canplaythrough が来ないことがあるので保険（2秒）
            setTimeout(() => cleanup(true), 2000);
        });

        if (ok) {
            attachAudioSync(audio);
            return;
        }
    }

    // サーバ音声が再生できない場合はここで終了（以前のローカルファイル選択フォールバックは廃止）。
}

// ================================
// クリーン音声トグル（ノイズ除去＋音量調整した .clean.m4a への切替）
// 既定は元音。切替時は再生位置・速度・再生中かどうかを保持する。
// 同期(attachAudioSync)や無音スキップは同じ<audio>要素に付いたまま効き続ける
// （クリーン版は -D 遅延補正済みで元音と同じ尺・時間軸なので currentTime は 1:1）。
// ================================
export function setupCleanAudioToggle(originalUrl, cleanUrl){
    const audio = document.getElementById('audioPlayer');
    const btn = document.getElementById('cleanAudioToggle');
    // 表示/非表示は updateButtons() が appState.hasCleanAudio を見て管理する（setHiddenとの二重管理を避ける）
    appState.hasCleanAudio = !!cleanUrl;
    if (!audio || !btn) return;

    if (!cleanUrl){                 // クリーン版が無ければ挙動を外す
        btn.onclick = null;
        btn.classList.remove('active');
        return;
    }

    let useClean = false;
    const render = () => {
        btn.classList.toggle('active', useClean);   // .speedBtn.active の選択中スタイルを流用
        btn.setAttribute('aria-pressed', useClean ? 'true' : 'false');
        btn.textContent = useClean ? '✨クリーン音声 ON' : '✨クリーン音声';
        btn.title = useClean ? '元の録音に戻す' : '録音のノイズを抑え、音量を整えた音声に切り替えます';
    };

    render();

    btn.onclick = () => {
        useClean = !useClean;
        const t = audio.currentTime || 0;
        const wasPlaying = !audio.paused && !audio.ended;
        const rate = audio.playbackRate || 1;

        audio.src = useClean ? cleanUrl : originalUrl;
        audio.load();

        const onMeta = () => {
            audio.removeEventListener('loadedmetadata', onMeta);
            try { audio.currentTime = t; } catch (_) {}
            try { audio.playbackRate = rate; } catch (_) {}
            if (wasPlaying) audio.play().catch(() => {});
        };
        audio.addEventListener('loadedmetadata', onMeta, { once: true });
        render();
    };
}

// ================================
// Recording indicator + timer (30min) + level meter
//   経過は getRecordingMs()（一時停止分を除く・タイムライン時計と一致）。
//   音量メーターは audioCapture.js の worklet が出す dBFS→% を setRecLevel で受けて反映。
// ================================
const REC_MAX_MS = 30 * 60 * 1000;

let recTimerId = null;
export let recStartMs = null;

// mm:ss
function fmtMs(ms){
  const s = Math.floor(ms / 1000);
  const mm = String(Math.floor(s/60)).padStart(2,'0');
  const ss = String(s%60).padStart(2,'0');
  return `${mm}:${ss}`;
}

// 録音の音量メーター更新（audioCapture からフレームごとに呼ばれる）。pct は 0..100。
let _lastRecLevel = 0;
// 直近のマイク音量(0..100)。縦読み(webtoon)の録音ボタンのレベル表示などが読む。
export function getRecLevel(){ return _lastRecLevel; }
export function setRecLevel(pct){
  _lastRecLevel = Math.max(0, Math.min(100, pct|0));
  const level = document.getElementById('recLevel');
  if (level) level.style.setProperty('--level', `${_lastRecLevel}%`);
}

export function startRecUI(onAutoStop){
  const ind = document.getElementById('recIndicator');
  const t = document.getElementById('recTimer');
  const level = document.getElementById('recLevel');

  if (!ind || !t) return;

  ind.classList.remove('hidden');
  t.classList.remove('hidden');
  recStartMs = Date.now();
  t.textContent = "00:00";
  if (level) level.style.setProperty('--level', `0%`);

  clearInterval(recTimerId);
  recTimerId = setInterval(() => {
    // 録音経過は一時停止分を除いた値（タイムライン時計と一致）。開始直後は0。
    const elapsed = getRecordingMs() || (Date.now() - recStartMs);
    t.textContent = fmtMs(elapsed);

    if (elapsed >= REC_MAX_MS) {
      stopRecUI();
      if (typeof onAutoStop === 'function') onAutoStop();
    }
  }, 250);
}

export function stopRecUI(){
  const ind = document.getElementById('recIndicator');
  const t = document.getElementById('recTimer');
  const level = document.getElementById('recLevel');

  if (ind) {
    ind.classList.add('hidden');
    ind.classList.remove('blink');
  }
  if (t) t.classList.add('hidden');

  clearInterval(recTimerId);
  recTimerId = null;
  recStartMs = null;

  if (level) level.style.setProperty('--level', `0%`);
}

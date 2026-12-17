// summaryHandler.js — チェックのまとめ（研究室ログイン限定）。
// 録音の文字起こしから「チェック者が何を指摘・助言したか」の要点＋全体所感を作り、
// 閲覧時に表示する（対面MTGのまとめ風）。api.php の check_summary(GET=キャッシュ / POST=生成)を使う。
import { appState } from './appState.js';
import { escapeHtml, makePanel } from './subModule.js';

let panelEl = null, bodyEl = null, btnEl = null, panel = null;
let data = null, loaded = false;

function nl2br(s){ return escapeHtml(s).replace(/\n/g, '<br>'); }

export function initSummaryUI(){
  panelEl = document.getElementById('summaryPanel');
  panel   = makePanel(panelEl, 's-open');
  bodyEl  = document.getElementById('summaryBody');
  btnEl   = document.getElementById('genSummary');
  if (btnEl) btnEl.addEventListener('click', onButton);
  document.getElementById('summaryClose')?.addEventListener('click', () => panel.show(false));
  document.getElementById('summaryRegen')?.addEventListener('click', () => {
    if (confirm('チェックのまとめをやり直します（APIを再度呼びます）。よろしいですか？')) generate(true);
  });
}

// 閲覧ページ読み込み時。未ログインは api.php が401→静かに終了（UIも出さない）。
export async function loadSummary(uuid){
  if (!uuid || !btnEl) return;
  try {
    const res = await fetch('api.php?action=check_summary&uuid=' + encodeURIComponent(uuid));
    if (res.status === 401) return;   // 未ログイン：まとめUIは出さない
    const d = await res.json();
    btnEl.style.display = '';          // ログイン済みならボタンを出す
    if (d.has && d.summary){ data = d.summary; loaded = true; render(); }   // 生成済みは描画（開くのは明示的に）
  } catch (e) {
    console.warn('まとめの取得に失敗:', e);
  }
}

async function onButton(){
  if (loaded){ panel.toggle(); return; }   // 生成済み→表示切替
  await generate();                        // 未生成→生成
}

async function generate(force = false){
  const uuid = appState.uuid;
  if (!uuid) return;
  const old = btnEl.textContent;
  btnEl.disabled = true;
  btnEl.textContent = '🗒️ まとめ生成中…';
  try {
    const res = await fetch('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'check_summary', uuid, force: force ? 1 : 0 }),
    });
    const d = await res.json().catch(() => ({}));
    if (res.status === 422){   // 文字起こしがまだ＝失敗ではない。録音は無事。
      alert('まとめは文字起こしができてから作れます。少し待ってから、もう一度お試しください。\n（録音と手書きは保存済みです）');
      btnEl.textContent = old;
      return;
    }
    if (d.status !== 'success' || !d.summary) throw new Error(d.message || 'まとめを作れませんでした');
    data = d.summary; loaded = true;
    render();
    panel.show(true);
    btnEl.textContent = '🗒️ チェックのまとめ';
  } catch (e) {
    alert('チェックのまとめを作れませんでした: ' + (e.message || e) + '\n（録音と手書きは保存済みです）');
    btnEl.textContent = old;
  } finally {
    btnEl.disabled = false;
  }
}

function render(){
  if (!bodyEl || !data) return;
  const d = data;
  let h = '';
  if (Array.isArray(d.points) && d.points.length)
    h += `<div class="rv-sec"><h4>🔍 指摘・助言の要点</h4><ul>${d.points.map(s => `<li>${escapeHtml(s)}</li>`).join('')}</ul></div>`;
  if (d.overall)
    h += `<div class="rv-sec"><h4>ひとこと所感</h4><div class="rv-text">${nl2br(d.overall)}</div></div>`;
  if (!h) h = '<div class="rv-text">まとめはまだありません。</div>';
  h += `<div class="rv-meta">⚠️ 録音の文字起こしからAIが自動でまとめた参考情報です。</div>`;
  bodyEl.innerHTML = h;
}

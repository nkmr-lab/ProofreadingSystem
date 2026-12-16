// shareHandler.js — 校正結果の共有ダイアログ。
//  - 誰でも: 共有リンクのコピー/ネイティブ共有
//  - 作成者のみ: 「みんなに公開」か「指定した人だけ」を選び、研究室メンバーから相手を選択
// 相手は username（roster）で保持。api.php {action:'recipients'} に保存し、閲覧は api.php GET が制御。
import { appState } from './appState.js';
import { escapeHtml, fetchRoster, renderMemberPicker, setPickerStatus } from './subModule.js';

function shareUrl(){ return location.origin + '/' + appState.uuid; }

// 共有時に添える内容（タイトル・著者・チェック者・録音の要約）。copyOrShare が参照する。
let shareComposed = { title: '校正結果', body: '', full: shareUrl() };

// 「📄タイトル / ✍️著者 / 🔍チェック / 🗒️要約」＋URL のテキストを組み立てる。
function composeShareText(card){
  const url = shareUrl();
  const title = (card?.title || '').trim();
  const lines = [];
  lines.push(`📄 ${title || '（無題のPDF）'}`);
  if (card?.author)   lines.push(`✍️ 著者: ${card.author}`);
  if (card?.reviewer) lines.push(`🔍 チェック: ${card.reviewer}`);
  if (card?.summary)  lines.push(`🗒️ ${card.summary}`);
  const body = lines.join('\n');
  return { title: title || '校正結果', body, full: body + '\n' + url, url };
}

// 共有カードをサーバから取得してプレビュー欄を埋める（失敗してもURLだけで共有できる）。
async function loadShareCard(){
  shareComposed = composeShareText(null);   // まずはタイトル無しの枠（URLは必ず入る）
  const ta = document.getElementById('shareText');
  if (ta) ta.value = shareComposed.full;
  try {
    const res = await fetch(`api.php?action=share_card&uuid=${encodeURIComponent(appState.uuid)}`);
    const card = await res.json().catch(() => null);
    if (card && card.status === 'success') {
      shareComposed = composeShareText(card);
      const el = document.getElementById('shareText');
      if (el) el.value = shareComposed.full;
    }
  } catch (_) { /* URLだけで共有できるので握りつぶす */ }
}

export async function openShareDialog(){
  if (!appState.uuid) return;
  closeShareDialog();

  const backdrop = document.createElement('div');
  backdrop.className = 'share-backdrop';
  backdrop.id = 'shareBackdrop';
  backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closeShareDialog(); });

  const ownerSection = appState.isOwner ? `
    <div class="share-access">
      <div class="share-label">共有のしかた</div>
      <label class="share-opt"><input type="radio" name="vis" value="public"> リンクを知っている人みんな</label>
      <label class="share-opt"><input type="radio" name="vis" value="restricted"> 指定した人だけ（限定公開）</label>
      <label class="share-opt"><input type="radio" name="vis" value="open"> 指定した人に届ける＋他の人も見られる</label>
      <div id="shareMembers" class="share-members"><div class="share-loading">読み込み中…</div></div>
      <div class="share-foot">
        <span id="shareStatus" class="share-status"></span>
        <button id="shareSave" class="btn btn--primary">保存</button>
      </div>
    </div>` : '';

  backdrop.innerHTML = `
    <div class="share-modal" role="dialog" aria-modal="true">
      <div class="share-head">
        <span>🔗 共有</span>
        <button id="shareClose" class="btn btn--icon" title="閉じる">✕</button>
      </div>
      <textarea id="shareText" class="share-text" readonly rows="4"
        style="width:100%;box-sizing:border-box;resize:vertical;font:inherit;line-height:1.5;padding:8px;margin-bottom:8px;border:1px solid #ccc;border-radius:8px;white-space:pre-wrap;">${escapeHtml(shareUrl())}</textarea>
      <div class="share-link" style="display:flex;gap:8px;flex-wrap:wrap;">
        <button id="shareCopyText" class="btn">📋 コピー</button>
        <button id="shareCopy" class="btn btn--primary">${navigator.share ? '📤 内容ごと共有' : '📋 内容ごとコピー'}</button>
      </div>
      ${ownerSection}
    </div>`;

  document.body.appendChild(backdrop);
  document.getElementById('shareClose').addEventListener('click', closeShareDialog);
  document.getElementById('shareCopy').addEventListener('click', copyOrShare);
  document.getElementById('shareCopyText').addEventListener('click', copyText);

  loadShareCard();   // タイトル・著者・要約を取り寄せてプレビューに反映（非同期）

  if (appState.isOwner) initOwnerControls();
}

export function closeShareDialog(){
  document.getElementById('shareBackdrop')?.remove();
}

// テキスト欄の内容をそのままクリップボードへ（選択不要の専用ボタン）。
async function copyText(){
  const ta = document.getElementById('shareText');
  const text = (ta?.value ?? shareComposed.full);
  const btn = document.getElementById('shareCopyText');
  const flash = (msg) => { if (btn){ const o = btn.textContent; btn.textContent = msg; setTimeout(()=>{ btn.textContent = o; }, 1500); } };
  try {
    await navigator.clipboard.writeText(text);
    flash('コピーしました');
  } catch {
    // クリップボードAPIが使えない環境：テキストを選択状態にして手動コピーを促す
    if (ta){ ta.focus(); ta.select(); try { document.execCommand('copy'); flash('コピーしました'); return; } catch {} }
    window.prompt('コピーしてください', text);
  }
}

async function copyOrShare(){
  // プレビュー欄を正とする（ユーザが手で編集した場合も尊重）。未取得でも URL だけは入っている。
  const ta = document.getElementById('shareText');
  const full = (ta?.value ?? shareComposed.full).trim();
  const url = shareComposed.url || shareUrl();
  // navigator.share は本文(body)＋URLを分けて渡す（本文にURL重複を入れない）。
  const body = (ta && ta.value.trim() === shareComposed.full.trim()) ? shareComposed.body : full.replace(url, '').trim();
  try {
    if (navigator.share) { await navigator.share({ title: shareComposed.title || '校正結果', text: body, url }); return; }
  } catch (e) { if (e && e.name === 'AbortError') return; }
  try {
    await navigator.clipboard.writeText(full);
    const btn = document.getElementById('shareCopy');
    if (btn) { const o = btn.textContent; btn.textContent = 'コピーしました'; setTimeout(()=>{ btn.textContent = o; }, 1500); }
  } catch {
    window.prompt('コピーして共有してください', full);
  }
}

async function initOwnerControls(){
  // 現在のモードを判定: 相手なし=public / 相手あり&restricted=restricted / 相手あり&公開=open
  let mode = 'public';
  if (appState.recipients.length > 0) mode = appState.restricted ? 'restricted' : 'open';
  for (const r of document.querySelectorAll('input[name="vis"]')){
    r.checked = (r.value === mode);
    r.addEventListener('change', reflectVis);
  }
  document.getElementById('shareSave').addEventListener('click', saveRecipients);

  const membersEl = document.getElementById('shareMembers');
  try {
    const users = await fetchRoster();
    membersEl.innerHTML = renderMembers(users, appState.recipients);
  } catch (e) {
    membersEl.innerHTML = '<div class="share-loading">メンバー一覧を取得できませんでした</div>';
  }
  reflectVis();
}

function reflectVis(){
  const vis = document.querySelector('input[name="vis"]:checked')?.value;
  const m = document.getElementById('shareMembers');
  // public 以外(相手を指定するモード)ではメンバー選択を出す
  if (m) m.style.display = (vis === 'public') ? 'none' : '';
}

// 共有相手は全学年が候補・現在の指定相手を既定チェックにする（data-name は不要）。
function renderMembers(users, selected){
  return renderMemberPicker(users, { selected });
}

async function saveRecipients(){
  const vis = document.querySelector('input[name="vis"]:checked')?.value;
  let recipients = [];
  let restricted = false;
  if (vis !== 'public'){
    recipients = Array.from(document.querySelectorAll('#shareMembers input[type="checkbox"]:checked')).map(c => c.value);
    if (recipients.length === 0){ setStatus('相手を1人以上選んでください', true); return; }
    restricted = (vis === 'restricted');   // open は公開のまま届ける
  }
  const btn = document.getElementById('shareSave');
  btn.disabled = true; setStatus('保存中…', false);
  try {
    const res = await fetch('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'recipients', uuid: appState.uuid, recipients, restricted }),
    });
    const data = await res.json();
    if (data.status !== 'success') throw new Error(data.message || '保存に失敗しました');
    appState.recipients = data.recipients || [];
    appState.restricted = !!data.restricted;
    let msg;
    if (!appState.recipients.length) msg = 'みんなに公開にしました';
    else if (appState.restricted) msg = `${appState.recipients.length}人だけに限定しました`;
    else msg = `${appState.recipients.length}人に届けました（公開のまま）`;
    setStatus(msg, false);
  } catch (e) {
    setStatus(e.message || String(e), true);
  } finally {
    btn.disabled = false;
  }
}

function setStatus(msg, isErr){
  setPickerStatus(document.getElementById('shareStatus'), msg, isErr);
}

// personHistoryHandler.js — 依頼者（人）ごとのチェック履歴（MTG記録風）。
// 「この人に過去どんなチェックをしたか」を、日付・原稿タイトル・まとめ（指摘の要点）で時系列に並べる。
// 対象は自分が被依頼者の原稿だけ（api.php の person_history が関所）。他のチェック者の中身は出さない。
import { escapeHtml } from './subModule.js';

let overlay = null, listEl = null, titleEl = null;

function ensureUI(){
  if (overlay) return;
  const style = document.createElement('style');
  style.id = 'ph-style';
  style.textContent = `
  .ph-ov{position:fixed; inset:0; z-index:80; background:rgba(0,0,0,.45);
    display:none; align-items:stretch; justify-content:center;}
  .ph-ov.open{display:flex;}
  .ph-sheet{background:#fff; width:min(720px,100%); max-height:100%; overflow:auto;
    display:flex; flex-direction:column; box-shadow:0 0 30px rgba(0,0,0,.3);}
  .ph-head{position:sticky; top:0; background:#1f2937; color:#fff; padding:12px 14px;
    display:flex; align-items:center; gap:10px; z-index:1;}
  .ph-head h3{margin:0; font-size:16px; flex:1; line-height:1.3;}
  .ph-head button{appearance:none; border:none; background:rgba(255,255,255,.18); color:#fff;
    border-radius:8px; padding:6px 12px; font-size:14px; cursor:pointer;}
  .ph-body{padding:12px 14px 48px;}
  .ph-empty{color:#6b7280; padding:20px 4px; line-height:1.6;}
  .ph-item{border:1px solid #e5e7eb; border-radius:12px; padding:12px 14px; margin:0 0 12px;}
  .ph-when{font-size:12px; color:#6b7280;}
  .ph-title{font-weight:700; margin:2px 0 6px; font-size:15px; line-height:1.4;}
  .ph-badge{display:inline-block; font-size:11px; border-radius:999px; padding:1px 8px; margin-left:6px; vertical-align:middle;}
  .ph-badge.done{background:#dcfce7; color:#166534;}
  .ph-badge.pending{background:#fef9c3; color:#854d0e;}
  .ph-sec-h{font-size:13px; font-weight:700; color:#374151; margin:8px 0 4px;}
  .ph-points{margin:0; padding-left:1.1em;}
  .ph-points li{margin:2px 0; font-size:14px; line-height:1.5;}
  .ph-overall{font-size:14px; line-height:1.6; white-space:pre-wrap;}
  .ph-note{font-size:12px; color:#9ca3af; margin-top:6px;}
  .ph-links{margin-top:8px; display:flex; gap:14px; flex-wrap:wrap;}
  .ph-links a{font-size:13px; color:#2563eb; text-decoration:none;}
  .ph-others{font-size:12px; color:#6b7280; margin-top:6px;}
  `;
  document.head.appendChild(style);

  overlay = document.createElement('div');
  overlay.className = 'ph-ov';
  overlay.id = 'personHistoryOverlay';
  overlay.innerHTML = `
    <div class="ph-sheet">
      <div class="ph-head"><h3 id="phTitle">チェック履歴</h3><button id="phClose" type="button">閉じる</button></div>
      <div class="ph-body" id="phBody"><div class="ph-empty">読み込み中…</div></div>
    </div>`;
  document.body.appendChild(overlay);
  listEl  = overlay.querySelector('#phBody');
  titleEl = overlay.querySelector('#phTitle');
  overlay.querySelector('#phClose').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
}

function close(){ if (overlay) overlay.classList.remove('open'); }

function fmtDate(iso){
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth()+1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ctx: { req } 依頼uuid / { result } 結果uuid / { email } 依頼者メール のいずれか
export async function openPersonHistory(ctx = {}){
  ensureUI();
  overlay.classList.add('open');
  titleEl.textContent = 'チェック履歴';
  listEl.innerHTML = '<div class="ph-empty">読み込み中…</div>';
  const q = ctx.email  ? ('email='  + encodeURIComponent(ctx.email))
          : ctx.req    ? ('req='    + encodeURIComponent(ctx.req))
          : ctx.result ? ('result=' + encodeURIComponent(ctx.result)) : '';
  if (!q){ listEl.innerHTML = '<div class="ph-empty">対象の人を特定できませんでした。</div>'; return; }
  try {
    const res = await fetch('api.php?action=person_history&' + q);
    if (res.status === 401){ listEl.innerHTML = '<div class="ph-empty">研究室アカウントでのログインが必要です。</div>'; return; }
    const d = await res.json();
    if (d.status !== 'success'){ listEl.innerHTML = `<div class="ph-empty">${escapeHtml(d.message || '取得できませんでした')}</div>`; return; }
    render(d);
  } catch (e){
    listEl.innerHTML = `<div class="ph-empty">取得に失敗しました: ${escapeHtml(e.message || String(e))}</div>`;
  }
}

function render(d){
  const name = (d.person && (d.person.name || d.person.email)) || 'この人';
  titleEl.textContent = `📇 ${name} さんへのチェック履歴`;
  const items = Array.isArray(d.items) ? d.items : [];
  if (!items.length){
    listEl.innerHTML = '<div class="ph-empty">この人へのチェック履歴はまだありません。<br>（自分が依頼を受けてチェックした原稿がここに並びます）</div>';
    return;
  }
  listEl.innerHTML = items.map(it => {
    const when = fmtDate(it.at || it.created);
    const done = it.myStatus === 'done';
    let body = '';
    const s = it.summary;
    if (s && ((s.points && s.points.length) || s.overall)){
      if (s.points && s.points.length)
        body += `<div class="ph-sec-h">🔍 指摘・助言の要点</div><ul class="ph-points">${s.points.map(p => `<li>${escapeHtml(p)}</li>`).join('')}</ul>`;
      if (s.overall)
        body += `<div class="ph-sec-h">ひとこと所感</div><div class="ph-overall">${escapeHtml(s.overall)}</div>`;
      body += `<div class="ph-note">⚠️ 録音の文字起こしからAIが自動でまとめた参考情報です。</div>`;
    } else if (it.resultUuid){
      body += `<div class="ph-note">このチェックのまとめは未生成です。チェックを開いて「まとめ」を押すと作れます。</div>`;
    } else {
      body += `<div class="ph-note">まだチェックしていません。</div>`;
    }
    const links = [];
    if (it.resultUuid) links.push(`<a href="/${encodeURIComponent(it.resultUuid)}">▶ このチェックを開く</a>`);
    links.push(`<a href="/?req=${encodeURIComponent(it.reqUuid)}">📄 原稿を開く</a>`);
    const others = (it.others || []).map(o => `${escapeHtml(o.name || '')}（${o.status === 'done' ? '済' : '未'}）`).join('・');
    return `<div class="ph-item">
      <div class="ph-when">${escapeHtml(when)}</div>
      <div class="ph-title">${escapeHtml(it.title || '（無題）')}<span class="ph-badge ${done ? 'done' : 'pending'}">${done ? 'チェック済' : '未チェック'}</span></div>
      ${it.message ? `<div class="ph-overall" style="color:#6b7280;font-size:13px;">依頼メッセージ: ${escapeHtml(it.message)}</div>` : ''}
      ${body}
      ${others ? `<div class="ph-others">他のチェック者: ${others}</div>` : ''}
      <div class="ph-links">${links.join('')}</div>
    </div>`;
  }).join('');
}

// /?person=<email> で開かれたら起動時に全画面で表示する（個別ページ）。
export function maybeOpenPersonFromQuery(){
  const p = new URLSearchParams(location.search).get('person');
  if (p){ openPersonHistory({ email: p }); return true; }
  return false;
}

// researchPrecheckHandler.js — 届いた原稿チェック依頼を LabResearch(research.nkmr.io) の
// AI 原稿チェック / 論文査読へ“代行で”回し、その結果をここで見るためのオーバーレイ。
//
// ・送信は依頼のレビュア本人だけ（api.php の research_precheck POST が関所）。
//   実行は押した本人の LabResearch アカウント・その人のポイントで行われる。
// ・結果は本人の LabResearch に残り、pr にも取り込まれるので、依頼者(学生)もここで読める。
// ・隙間時間で「とりあえずAIに回して、あとで自分でもチェック」する使い方を想定。
import { escapeHtml } from './subModule.js';

let overlay = null, bodyEl = null, titleEl = null;
let cur = null;        // { uuid, canSend }
let pollTimer = null;

function ensureUI(){
  if (overlay) return;
  const style = document.createElement('style');
  style.id = 'rp-style';
  style.textContent = `
  .rp-ov{position:fixed; inset:0; z-index:82; background:rgba(0,0,0,.45);
    display:none; align-items:stretch; justify-content:center;}
  .rp-ov.open{display:flex;}
  .rp-sheet{background:#fff; width:min(760px,100%); max-height:100%; overflow:auto;
    display:flex; flex-direction:column; box-shadow:0 0 30px rgba(0,0,0,.3);}
  .rp-head{position:sticky; top:0; background:#0f766e; color:#fff; padding:12px 14px;
    display:flex; align-items:center; gap:10px; z-index:1;}
  .rp-head h3{margin:0; font-size:16px; flex:1; line-height:1.3;}
  .rp-head button{appearance:none; border:none; background:rgba(255,255,255,.18); color:#fff;
    border-radius:8px; padding:6px 12px; font-size:14px; cursor:pointer;}
  .rp-body{padding:12px 14px 48px;}
  .rp-send{border:1px solid #99f6e4; background:#f0fdfa; border-radius:12px; padding:12px 14px; margin:0 0 14px;}
  .rp-send .rp-lead{font-size:14px; color:#115e59; line-height:1.6; margin:0 0 8px;}
  .rp-tools{display:flex; gap:8px; flex-wrap:wrap; margin:0 0 10px;}
  .rp-tool{flex:1 1 180px; border:1.5px solid #cbd5e1; border-radius:10px; padding:10px 12px; cursor:pointer;
    background:#fff; text-align:left;}
  .rp-tool.sel{border-color:#0f766e; background:#ccfbf1;}
  .rp-tool b{display:block; font-size:14px; color:#0f172a;}
  .rp-tool span{display:block; font-size:12px; color:#64748b; margin-top:2px; line-height:1.4;}
  .rp-go{appearance:none; border:none; background:#0f766e; color:#fff; border-radius:10px;
    padding:10px 16px; font-size:15px; font-weight:700; cursor:pointer;}
  .rp-go:disabled{opacity:.55; cursor:default;}
  .rp-note{font-size:12px; color:#6b7280; margin-top:8px; line-height:1.5;}
  .rp-item{border:1px solid #e5e7eb; border-radius:12px; padding:12px 14px; margin:0 0 12px;}
  .rp-when{font-size:12px; color:#6b7280;}
  .rp-ititle{font-weight:700; margin:2px 0 4px; font-size:15px;}
  .rp-badge{display:inline-block; font-size:11px; border-radius:999px; padding:1px 8px; margin-left:6px; vertical-align:middle;}
  .rp-badge.done{background:#dcfce7; color:#166534;}
  .rp-badge.pending{background:#fef9c3; color:#854d0e;}
  .rp-badge.error{background:#fee2e2; color:#991b1b;}
  .rp-sec-h{font-size:13px; font-weight:700; color:#374151; margin:10px 0 4px;}
  .rp-plain{font-size:14px; line-height:1.7; white-space:pre-wrap; background:#f8fafc; border-radius:8px; padding:10px 12px;}
  .rp-ul{margin:0; padding-left:1.1em;}
  .rp-ul li{margin:3px 0; font-size:14px; line-height:1.55;}
  .rp-steps{margin:0; padding-left:1.3em;}
  .rp-steps li{margin:4px 0; font-size:14px; line-height:1.55;}
  .rp-overall{font-size:14px; line-height:1.7; white-space:pre-wrap;}
  .rp-score{font-size:13px; color:#0f766e; font-weight:700;}
  .rp-links{margin-top:10px; display:flex; gap:14px; flex-wrap:wrap;}
  .rp-links a{font-size:13px; color:#2563eb; text-decoration:none;}
  .rp-empty{color:#6b7280; padding:16px 4px; line-height:1.6;}
  .rp-err{color:#991b1b; font-size:13px; line-height:1.5;}
  details.rp-det{margin-top:8px;}
  details.rp-det>summary{cursor:pointer; font-size:13px; color:#0f766e;}
  `;
  document.head.appendChild(style);

  overlay = document.createElement('div');
  overlay.className = 'rp-ov';
  overlay.id = 'researchPrecheckOverlay';
  overlay.innerHTML = `
    <div class="rp-sheet">
      <div class="rp-head"><h3 id="rpTitle">🤖 AI下読み（LabResearch）</h3><button id="rpClose" type="button">閉じる</button></div>
      <div class="rp-body" id="rpBody"><div class="rp-empty">読み込み中…</div></div>
    </div>`;
  document.body.appendChild(overlay);
  bodyEl  = overlay.querySelector('#rpBody');
  titleEl = overlay.querySelector('#rpTitle');
  overlay.querySelector('#rpClose').addEventListener('click', close);
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
}

function close(){
  if (pollTimer){ clearInterval(pollTimer); pollTimer = null; }
  if (overlay) overlay.classList.remove('open');
}

function fmtDate(iso){
  if (!iso) return '';
  const d = new Date(iso);
  if (isNaN(d.getTime())) return String(iso);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}/${p(d.getMonth()+1)}/${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ctx: { uuid, canSend }  canSend=true のときだけ送信UIを出す（レビュア用）。
export async function openResearchPrecheck(ctx = {}){
  ensureUI();
  cur = { uuid: ctx.uuid || '', canSend: !!ctx.canSend };
  overlay.classList.add('open');
  bodyEl.innerHTML = '<div class="rp-empty">読み込み中…</div>';
  if (!cur.uuid){ bodyEl.innerHTML = '<div class="rp-empty">対象の原稿を特定できませんでした。</div>'; return; }
  await refresh();
  // 保留中があれば定期的に更新（文字起こしと同じ温度感で5秒おき）
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(async () => {
    if (!overlay.classList.contains('open')){ clearInterval(pollTimer); pollTimer = null; return; }
    const items = await fetchItems();
    if (!items) return;
    if (!items.some(it => it.status === 'pending' || it.status === 'processing')){ clearInterval(pollTimer); pollTimer = null; }
    render(items);
  }, 5000);
}

async function fetchItems(){
  try {
    const res = await fetch('api.php?action=research_precheck&uuid=' + encodeURIComponent(cur.uuid));
    if (res.status === 401) return null;
    const d = await res.json();
    if (d.status !== 'success') return null;
    return Array.isArray(d.items) ? d.items : [];
  } catch { return null; }
}

async function refresh(){
  const items = await fetchItems();
  if (items === null){ bodyEl.innerHTML = '<div class="rp-empty">研究室アカウントでのログインが必要です。</div>'; return; }
  render(items);
}

let selTool = 'resume';

function render(items){
  let html = '';
  if (cur.canSend){
    html += `<div class="rp-send">
      <p class="rp-lead">余裕がないときは、AIに“下読み”を頼めます。結果はあなたの LabResearch に残り、依頼者にもここで見せられます。あとで自分でもチェックできます。</p>
      <div class="rp-tools">
        <button type="button" class="rp-tool ${selTool==='resume'?'sel':''}" data-tool="resume">
          <b>📝 原稿チェック</b><span>レジュメ・概要・申請書など短め。学生向けに「良い点→直すと効く所」を建設的に。</span></button>
        <button type="button" class="rp-tool ${selTool==='paper'?'sel':''}" data-tool="paper">
          <b>🔬 論文査読</b><span>論文原稿向け。査読者の観点で strengths / weaknesses / コメントを返す。</span></button>
      </div>
      <button type="button" class="rp-go" id="rpGo">このツールで AI に下読みを頼む</button>
      <p class="rp-note">※ 実行は<strong>あなたの LabResearch アカウント</strong>で行われ、<strong>あなたのポイント</strong>を消費します（AIサブスク中なら無料）。結果が出るまで数分かかります。</p>
    </div>`;
  }

  if (!items.length){
    html += cur.canSend
      ? '<div class="rp-empty">まだ AI 下読みはありません。上のボタンから頼めます。</div>'
      : '<div class="rp-empty">まだ AI 下読みはありません。</div>';
  } else {
    html += items.slice().sort((a,b)=>String(b.at).localeCompare(String(a.at))).map(renderItem).join('');
  }
  bodyEl.innerHTML = html;

  // ツール選択
  bodyEl.querySelectorAll('.rp-tool').forEach(btn => {
    btn.addEventListener('click', () => { selTool = btn.dataset.tool; render(items); });
  });
  const go = bodyEl.querySelector('#rpGo');
  if (go) go.addEventListener('click', () => send(selTool, go));
}

function toolLabel(t){ return t === 'paper' ? '🔬 論文査読' : '📝 原稿チェック'; }

function renderItem(it){
  const when = fmtDate(it.finished_at || it.at);
  const by = it.by_name ? `${escapeHtml(it.by_name)} さんが依頼` : '';
  let badge = '', bodyHtml = '';
  if (it.status === 'done'){
    badge = '<span class="rp-badge done">完了</span>';
    bodyHtml = (it.tool === 'paper') ? renderPaper(it) : renderResume(it);
  } else if (it.status === 'error'){
    badge = '<span class="rp-badge error">失敗</span>';
    bodyHtml = `<div class="rp-err">AIのチェックに失敗しました：${escapeHtml(it.error_msg || '不明')}<br>原稿PDFは無事です。もう一度試せます。</div>`;
  } else {
    badge = '<span class="rp-badge pending">AIがチェック中…</span>';
    bodyHtml = '<div class="rp-note">数分で結果が出ます。この画面を開いたままにしておくと自動で表示されます。</div>';
  }
  const links = [];
  if (it.view_url) links.push(`<a href="${escapeHtml(it.view_url)}" target="_blank" rel="noopener">🔬 LabResearch で詳しく見る</a>`);
  return `<div class="rp-item">
    <div class="rp-when">${escapeHtml(when)}　${by}</div>
    <div class="rp-ititle">${toolLabel(it.tool)}${badge}</div>
    ${bodyHtml}
    ${links.length ? `<div class="rp-links">${links.join('')}</div>` : ''}
  </div>`;
}

function renderResume(it){
  const r = it.result || {};
  let h = '';
  if (typeof r.overall_score === 'number') h += `<div class="rp-score">提出までの目安: ${r.overall_score} / 5</div>`;
  if (r.plain_summary_for_student) h += `<div class="rp-sec-h">まとめ（これだけ読めばOK）</div><div class="rp-plain">${escapeHtml(r.plain_summary_for_student)}</div>`;
  if (Array.isArray(r.good_points) && r.good_points.length)
    h += `<div class="rp-sec-h">👍 良いところ</div><ul class="rp-ul">${r.good_points.map(p=>`<li>${escapeHtml(p)}</li>`).join('')}</ul>`;
  if (Array.isArray(r.next_three_steps) && r.next_three_steps.length)
    h += `<div class="rp-sec-h">✏️ 次にやると効く3ステップ</div><ol class="rp-steps">${r.next_three_steps.map(p=>`<li>${escapeHtml(p)}</li>`).join('')}</ol>`;
  if (r.comments_to_author) h += `<div class="rp-sec-h">総合コメント</div><div class="rp-overall">${escapeHtml(r.comments_to_author)}</div>`;
  // 細かい観点は畳んで
  const detail = renderResumeDetail(r);
  if (detail) h += `<details class="rp-det"><summary>観点ごとの詳しい指摘を見る</summary>${detail}</details>`;
  h += `<div class="rp-note">🤖 AIによる下読みです。最終判断は人のチェックで。</div>`;
  if (!h) h = '<div class="rp-note">結果を読み込めませんでした。</div>';
  return h;
}

function renderResumeDetail(r){
  const aspects = [
    ['background_validity','背景の説明'],
    ['logical_flow','論理の流れ'],
    ['jargon_explanation','専門用語の説明'],
    ['japanese_connectives','接続詞'],
    ['terminology_consistency','表記ゆれ'],
    ['citations_check','引用'],
    ['statistical_validity','統計'],
  ];
  let h = '';
  for (const [k, label] of aspects){
    const a = r[k];
    if (!a || typeof a !== 'object') continue;
    const sc = (typeof a.score === 'number') ? ` (${a.score}/5)` : '';
    h += `<div class="rp-sec-h">${escapeHtml(label)}${sc}</div>`;
    if (a.comment) h += `<div class="rp-overall">${escapeHtml(a.comment)}</div>`;
    const sub = [];
    for (const key of ['issues','missing','variations']){
      if (Array.isArray(a[key])) for (const x of a[key]){
        if (typeof x === 'string') sub.push(x);
        else if (x && typeof x === 'object') sub.push([x.original, x.suggested, x.location, x.explanation, x.suggestion, x.issue_type].filter(Boolean).join(' → '));
      }
    }
    if (sub.length) h += `<ul class="rp-ul">${sub.map(s=>`<li>${escapeHtml(s)}</li>`).join('')}</ul>`;
  }
  if (Array.isArray(r.rewrite_suggestions) && r.rewrite_suggestions.length){
    h += `<div class="rp-sec-h">書き換え案</div><ul class="rp-ul">${r.rewrite_suggestions.map(s=>{
      const o = s.original ? `「${escapeHtml(s.original)}」` : '';
      const n = s.suggested_rewrite ? ` → 「${escapeHtml(s.suggested_rewrite)}」` : '';
      const why = s.reason ? `（${escapeHtml(s.reason)}）` : '';
      return `<li>${o}${n}${why}</li>`;
    }).join('')}</ul>`;
  }
  return h;
}

function renderPaper(it){
  const rev = it.result || {};
  let h = '';
  if (rev.decision) h += `<div class="rp-score">判定の目安: ${escapeHtml(String(rev.decision))}${(typeof rev.score!=='undefined')?`（${escapeHtml(String(rev.score))}）`:''}</div>`;
  if (Array.isArray(rev.strengths) && rev.strengths.length)
    h += `<div class="rp-sec-h">強み</div><ul class="rp-ul">${rev.strengths.map(p=>`<li>${escapeHtml(typeof p==='string'?p:JSON.stringify(p))}</li>`).join('')}</ul>`;
  if (Array.isArray(rev.weaknesses) && rev.weaknesses.length)
    h += `<div class="rp-sec-h">弱み・直すと良い所</div><ul class="rp-ul">${rev.weaknesses.map(p=>`<li>${escapeHtml(typeof p==='string'?p:JSON.stringify(p))}</li>`).join('')}</ul>`;
  const c = rev.comments_to_authors || rev.comments_to_author;
  if (c) h += `<div class="rp-sec-h">著者へのコメント</div><div class="rp-overall">${escapeHtml(String(c))}</div>`;
  if (Array.isArray(it.sections) && it.sections.length)
    h += `<details class="rp-det"><summary>章ごとの要約を見る</summary><ul class="rp-ul">${it.sections.map(s=>`<li><b>${escapeHtml(s.title||'')}</b>：${escapeHtml(s.summary_ja||'')}</li>`).join('')}</ul></details>`;
  h += `<div class="rp-note">🤖 AIによる査読です。最終判断は人のチェックで。詳しくは LabResearch の結果ページでも読めます。</div>`;
  if (!h.trim()) h = '<div class="rp-note">結果を読み込めませんでした。LabResearch の結果ページを開いてください。</div>';
  return h;
}

async function send(tool, btn){
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = 'AIに送っています…';
  try {
    const res = await fetch('api.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'research_precheck', uuid: cur.uuid, tool }),
    });
    const d = await res.json().catch(() => ({}));
    if (!res.ok || d.status !== 'success'){
      alert(d.message || `送れませんでした（HTTP ${res.status}）`);
      btn.disabled = false; btn.textContent = old;
      return;
    }
    await refresh();
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(async () => {
      if (!overlay.classList.contains('open')){ clearInterval(pollTimer); pollTimer = null; return; }
      const items = await fetchItems();
      if (!items) return;
      if (!items.some(it => it.status === 'pending' || it.status === 'processing')){ clearInterval(pollTimer); pollTimer = null; }
      render(items);
    }, 5000);
  } catch (e){
    alert(e?.message || '送信に失敗しました');
    btn.disabled = false; btn.textContent = old;
  }
}

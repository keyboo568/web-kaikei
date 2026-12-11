// WEB会計 総勘定元帳・補助元帳・PDF（v0.8.0）
// 元帳の形はMFの総勘定元帳に合わせる：取引No・日付・相手科目・補助科目・摘要・借方・貸方・残高、
// 最初の行に前期繰越、月ごとに【◯月計】、最後に【合計】。決算整理仕訳は【決算整理計】としてまとめる。
// PDFはブラウザの印刷で作る（印刷の画面で「PDFに保存」を選ぶ）。

const SETTINGS_PATH = 'masters/settings.json';
let settingsF = { data: {}, sha: null };   // { company: 会社名 }（置き場に置く。公開のコードには書かない）
async function loadSettings(treeList) {
  const t = treeList.find((x) => x.path === SETTINGS_PATH);
  settingsF = t ? { data: JSON.parse(await readBlobText(t.sha)), sha: t.sha } : { data: {}, sha: null };
}
const companyName = () => settingsF.data.company || '';
const periodText = (fy) => (fy - 1) + '/11/01〜' + fy + '/10/31';

// ---------- 元帳の中身 ----------
// 取引No：その年度の仕訳を、入れた順（at）に1から数える
function yearJournals(fy) {
  const list = journalsOfFy(fy).slice();   // v0.13.0：仕訳は月ごとのファイル
  const byAt = list.slice().sort((a, b) => ((a.at || '') + a.id < (b.at || '') + b.id ? -1 : 1));
  const no = new Map(byAt.map((j, i) => [j.id, i + 1]));
  // 並び：ふつうの仕訳は日付順、決算整理仕訳は最後
  list.sort((a, b) => (!!a.adjust - !!b.adjust) || (a.date < b.date ? -1 : a.date > b.date ? 1 : no.get(a.id) - no.get(b.id)));
  return { list, no };
}
const lineSubName = (l) => {
  if (l.sub) { const s = subOf(l.account, l.sub); return s ? s.name : ''; }
  if (l.partner) { const p = partnerById(l.partner); return p ? p.name : ''; }
  return '';
};
const accName = (id) => { const a = accById(id); return a ? a.name : id; };

// acc の元帳（sk を渡すと、その小科目・取引先だけ＝補助元帳）
function ledgerOf(fy, acc, sk) {
  const d = yearData(fy);
  let open = 0;
  for (const r of d.bs) if (r.acc === acc && (sk == null || r.sub === sk)) open += r.open;
  const sg = rSign(acc);
  const { list, no } = yearJournals(fy);
  const rows = [];
  let bal = open, tdr = 0, tcr = 0;
  for (const j of list) {
    for (const l of j.lines) {
      if (l.account !== acc || !l.amount || (sk != null && subKey(l) !== sk)) continue;
      const other = j.lines.filter((x) => x.side !== l.side && x.account);
      const one = other.length === 1 ? other[0] : null;
      const dr = l.side === 'dr' ? l.amount : 0, cr = l.side === 'cr' ? l.amount : 0;
      bal += sg * (dr - cr); tdr += dr; tcr += cr;
      rows.push({
        no: no.get(j.id), date: j.date, adjust: !!j.adjust, jid: j.id,
        acc: one ? accName(one.account) : '諸口', sub: one ? lineSubName(one) : '',
        memo: l.memo || (j.lines.find((x) => x.memo) || {}).memo || '',
        dr, cr, bal,
      });
    }
  }
  return { open, rows, tdr, tcr, close: bal };
}

// その年度に、前期繰越か動きがある科目（マスタの順）
function ledgerAccounts(fy) {
  const used = new Set();
  for (const r of yearData(fy).bs) if (r.open) used.add(r.acc);
  for (const j of yearJournals(fy).list) for (const l of j.lines) if (l.account && l.amount) used.add(l.account);
  return mList('accounts').filter((a) => used.has(a.id)).map((a) => a.id);
}
// 科目の小科目・取引先の鍵（補助元帳用）。小科目も取引先も無い科目は出さない
function ledgerSubs(fy, acc) {
  const ks = new Set();
  for (const r of yearData(fy).bs) if (r.acc === acc && r.open) ks.add(r.sub);
  for (const j of yearJournals(fy).list) for (const l of j.lines) if (l.account === acc && l.amount) ks.add(subKey(l));
  if (![...ks].some((k) => k)) return [];
  // 並び：小科目はマスタの順、その後に取引先（名前の順）、最後に（小科目なし）
  const a = accById(acc), order = new Map(((a && a.subs) || []).map((x, i) => [x.id, i]));
  const rank = (k) => (k === '' ? [2, 0, ''] : k.startsWith('p:') ? [1, 0, subName(acc, k)] : [0, order.has(k) ? order.get(k) : 1e9, '']);
  return [...ks].sort((x, y) => { const p = rank(x), q = rank(y); return p[0] - q[0] || p[1] - q[1] || (p[2] < q[2] ? -1 : p[2] > q[2] ? 1 : 0); });
}

// 元帳の表（画面とPDFで同じもの）
function ledgerTable(fy, acc, sk, head) {
  const L = ledgerOf(fy, acc, sk);
  const cell = (x) => '<td class="num">' + (x ? yen(x) : '') + '</td>';
  const sumRow = (label, dr, cr) => '<tr class="lsum"><td></td><td></td><td colspan="3">' + label + '</td><td class="num">' + (dr ? yen(dr) : '') + '</td><td class="num">' + (cr ? yen(cr) : '') + '</td><td></td></tr>';
  let h = '<table class="ltable"><thead>' + (head || '')
    + '<tr><th class="lno">取引No</th><th class="ldate">日付</th><th>相手科目</th><th>補助科目</th><th>摘要</th><th class="num">借方</th><th class="num">貸方</th><th class="num">残高</th></tr></thead><tbody>'
    + '<tr><td></td><td>11/01</td><td colspan="3">前期繰越</td><td></td><td></td><td class="num">' + yen(L.open) + '</td></tr>';
  let grp = null, gdr = 0, gcr = 0;
  const flush = () => { if (grp) h += sumRow(grp === 'adj' ? '【決算整理計】' : '【' + Number(grp.slice(5)) + '月計】', gdr, gcr); };
  for (const r of L.rows) {
    const g = r.adjust ? 'adj' : r.date.slice(0, 7);
    if (g !== grp) { flush(); grp = g; gdr = 0; gcr = 0; }
    gdr += r.dr; gcr += r.cr;
    h += '<tr class="lrow" data-jid="' + r.jid + '"><td class="lno">' + r.no + '</td><td class="ldate">' + md(r.date) + (r.adjust ? '<div class="ladj">決算</div>' : '') + '</td><td>' + esc(r.acc) + '</td><td>' + esc(r.sub) + '</td><td class="lmemo">' + esc(r.memo) + '</td>'
      + cell(r.dr) + cell(r.cr) + '<td class="num">' + yen(r.bal) + '</td></tr>';
  }
  flush();
  h += sumRow('【合計】', L.tdr, L.tcr) + '</tbody></table>';
  return h;
}

// PDFの表の上に毎ページ出す見出し（MFと同じ：期間・単位・会社名・帳票名・科目）
function printHead(cols, title, sub, fy) {
  return '<tr class="phead"><th colspan="' + cols + '"><div class="ph">'
    + '<span class="ph-l">' + esc(fy ? periodText(fy) : '') + '<br>（単位：円）</span>'
    + '<span class="ph-c"><b>' + esc(title) + '</b>' + (sub ? '<br>' + esc(sub) : '') + '</span>'
    + '<span class="ph-r">' + esc(companyName()) + '</span></div></th></tr>';
}

// ---------- 画面 ----------
function renderLedger() {
  const box = $('report');
  const isSub = rState.kind === 'sl';
  $('r-part').hidden = true;
  $('r-dept').closest('label').hidden = true;
  $('r-acc').closest('label').hidden = false;
  $('r-pdf-all').hidden = false;
  $('r-pdf').textContent = isSub ? 'この小科目をPDF' : 'この科目をPDF';
  $('r-pdf-all').textContent = isSub ? '全部の補助元帳をPDF' : '全科目をPDF';
  const fy = rState.fy;
  if (yearData(fy).past) {
    $('r-acc').innerHTML = ''; $('r-sub').closest('label').hidden = true;
    $('r-note').textContent = '';
    box.innerHTML = '<p class="muted">' + fy + '年10月期はMFから移した年度で、1本ずつの仕訳を持っていないので元帳は出せません（MFの元帳を見てください）。</p>';
    box.classList.remove('wide');
    return;
  }
  let accs = ledgerAccounts(fy);
  if (isSub) accs = accs.filter((a) => ledgerSubs(fy, a).length);
  if (!accs.includes(rState.acc)) rState.acc = accs[0] || '';
  $('r-acc').innerHTML = accs.map((a) => '<option value="' + esc(a) + '"' + (a === rState.acc ? ' selected' : '') + '>' + esc(accName(a)) + '</option>').join('');
  const subs = isSub && rState.acc ? ledgerSubs(fy, rState.acc) : [];
  $('r-sub').closest('label').hidden = !isSub;
  if (isSub) {
    if (!subs.includes(rState.sub)) rState.sub = subs[0];
    $('r-sub').innerHTML = subs.map((k) => '<option value="' + esc(k) + '"' + (k === rState.sub ? ' selected' : '') + '>' + esc(subName(rState.acc, k)) + '</option>').join('');
  }
  $('r-note').textContent = '相手科目は、相手が2行以上のとき「諸口」です。取引Noは、その年度に仕訳を入れた順の番号です。行を押すと仕訳を開きます。';
  box.classList.remove('wide');
  if (!rState.acc) { box.innerHTML = '<p class="muted">' + (isSub ? '小科目・取引先のある科目がありません。' : 'この年度の仕訳がありません。') + '</p>'; return; }
  box.innerHTML = '<h3 class="ltitle">' + esc(accName(rState.acc)) + (isSub ? '　／　' + esc(subName(rState.acc, rState.sub)) : '') + '</h3>'
    + ledgerTable(fy, rState.acc, isSub ? rState.sub : null);
}

// ---------- PDF（印刷） ----------
function printPages(pages) {
  const p = $('print');
  p.innerHTML = pages.map((x) => '<section class="pg' + (x.wide ? ' wide' : '') + '">' + x.html + '</section>').join('');
  document.body.classList.add('printing');
  const done = () => { document.body.classList.remove('printing'); p.innerHTML = ''; window.removeEventListener('afterprint', done); };
  window.addEventListener('afterprint', done);
  window.print();
}
function ledgerPage(fy, acc, sk) {
  const isSub = sk != null;
  const head = printHead(8, isSub ? '補助元帳' : '総勘定元帳', accName(acc) + (isSub ? '　' + subName(acc, sk) : ''), fy);
  return { html: ledgerTable(fy, acc, sk, head) };
}
function pdfLedger(all) {
  const fy = rState.fy, isSub = rState.kind === 'sl';
  if (yearData(fy).past || !rState.acc) return;
  const pages = [];
  const accs = all ? ledgerAccounts(fy) : [rState.acc];
  for (const a of accs) {
    if (!isSub) { pages.push(ledgerPage(fy, a, null)); continue; }
    const subs = all ? ledgerSubs(fy, a) : [rState.sub];
    for (const k of subs) pages.push(ledgerPage(fy, a, k));
  }
  if (pages.length) printPages(pages);
}
// 試算表・月次推移・年度推移は、画面の表をそのままPDFにする
function pdfReport() {
  const t = document.querySelector('#report table');
  if (!t) return;
  const c = t.cloneNode(true);
  for (const s of c.querySelectorAll('.tw')) s.remove();
  const kind = rState.kind, isBs = rState.part === 'bs';
  const title = { tb: '残高試算表', month: '月次推移表', year: '年度推移表' }[kind] + '　' + (isBs ? '貸借対照表' : '損益計算書');
  const d = !isBs && rState.dept ? $('r-dept').selectedOptions[0].textContent.trim() : '';
  const cols = c.querySelector('thead tr').children.length;
  c.querySelector('thead').insertAdjacentHTML('afterbegin', printHead(cols, title, d ? '部門：' + d : '', kind === 'year' ? null : rState.fy));
  if (kind === 'year') {
    const ys = reportYears();
    c.querySelector('.ph-l').innerHTML = esc((ys[0] - 1) + '/11〜' + ys[ys.length - 1] + '/10') + '<br>（単位：円）';
  }
  c.className = 'rtable ptable';
  printPages([{ html: c.outerHTML, wide: kind !== 'tb' }]);
}

function setupLedger() {
  $('r-acc').addEventListener('change', (e) => { rState.acc = e.target.value; rState.sub = undefined; renderReport(); });
  $('r-sub').addEventListener('change', (e) => { rState.sub = e.target.value; renderReport(); });
  $('r-pdf').addEventListener('click', () => { if (rState.kind === 'gl' || rState.kind === 'sl') pdfLedger(false); else if (rState.kind === 'bank') pdfBankCheck(); else pdfReport(); });
  $('r-pdf-all').addEventListener('click', () => pdfLedger(true));
  // 元帳の行を押すと、その仕訳を開く
  $('report').addEventListener('click', (e) => {
    const tr = e.target.closest('tr.lrow[data-jid]');
    if (!tr || !$('busy').hidden) return;
    const j = journalById(tr.dataset.jid);
    if (!j) return;
    const r = (j.stmts || []).length ? rowById(j.stmts[0]) : null;
    openJournal({ stmt: r, journal: j });
  });
}

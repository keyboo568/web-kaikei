'use strict';
// WEB会計 — マスタ（勘定科目・小科目・取引先・部門・税区分）を見る・足す・直す
// データは置き場の masters/*.json。app.js の gh・putFile・esc などを使う（このファイルは app.js より先に読み込む）

const MASTER_DIR = 'masters';
const MASTER_FILES = { accounts: 'accounts', partners: 'partners', departments: 'departments', taxes: 'taxes' };

// 科目の分類（区分ごと。並びは決算書の順）
const CATS = [
  ['資産', ['現金及び預金', '売上債権', '有価証券', '棚卸資産', '他流動資産', '有形固定資産', '無形固定資産', '投資その他の資産', '繰延資産', '諸口']],
  ['負債', ['仕入債務', '他流動負債', '固定負債']],
  ['純資産', ['資本金', '新株式申込証拠金', '資本準備金', 'その他資本剰余金', '利益準備金', '任意積立金', '繰越利益剰余金', '自己株式', '自己株式申込証拠金', '評価・換算差額等', '新株予約権']],
  ['収益', ['売上高', '営業外収益', '特別利益']],
  ['費用', ['売上原価', '販売費及び一般管理費', '営業外費用', '特別損失', '法人税等']],
];
const groupOf = (cat) => (CATS.find(([, cs]) => cs.includes(cat)) || ['その他'])[0];

// masters[種類] = { data, sha }（ファイルが無ければ data は空、sha は null）
let masters = {};
const EMPTY = { accounts: { accounts: [] }, partners: { partners: [] }, departments: { departments: [] }, taxes: { taxes: [] } };

async function loadMasters(treeList) {
  masters = {};
  for (const kind of Object.keys(MASTER_FILES)) {
    const t = treeList.find((x) => x.path === MASTER_DIR + '/' + MASTER_FILES[kind] + '.json');
    masters[kind] = t ? { data: JSON.parse(await readBlobText(t.sha)), sha: t.sha } : { data: JSON.parse(JSON.stringify(EMPTY[kind])), sha: null };
  }
}
const mList = (kind) => masters[kind].data[kind];
const hasMasters = () => Object.values(masters).some((m) => m.sha);

async function saveMaster(kind, message) {
  const bytes = new TextEncoder().encode(JSON.stringify(masters[kind].data, null, 1));
  const saved = await putFile(MASTER_DIR + '/' + MASTER_FILES[kind] + '.json', bytes, message, masters[kind].sha);
  masters[kind].sha = saved.sha;
}

function nextId(prefix, items, width) {
  let max = 0;
  for (const x of items) { const n = Number(String(x.id).slice(prefix.length)); if (n > max) max = n; }
  return prefix + String(max + 1).padStart(width, '0');
}
const taxById = (id) => mList('taxes').find((t) => t.id === id);
const taxShort = (id) => { const t = taxById(id); return t ? t.short : ''; };
const allSubs = () => mList('accounts').flatMap((a) => a.subs);

// ---------- 表示 ----------
const mState = { kind: 'accounts', showUnused: false, q: '', open: new Set() };

function renderMaster() {
  const el = $('master');
  if (!el) return;
  const note = hasMasters() ? '' : '<p class="muted">マスタはまだ入っていません（MFからの移行待ち）。</p>';
  const q = mState.q.trim().toLowerCase();
  const hit = (s) => !q || String(s).toLowerCase().includes(q);
  const vis = (x) => mState.showUnused || !x.unused;
  const flag = (x) => (x.unused ? ' <span class="tag">使わない</span>' : '');
  const btn = (act, id, label) => '<button type="button" class="link" data-act="' + act + '" data-id="' + esc(id) + '">' + label + '</button>';
  let html = '';

  if (mState.kind === 'accounts') {
    const accs = mList('accounts');
    html += '<div class="m-actions">' + btn('add-account', '', '＋ 科目を足す') + '</div>';
    for (const [group, cats] of CATS) {
      const list = accs.filter((a) => cats.includes(a.cat) && vis(a) && (hit(a.name) || a.subs.some((s) => vis(s) && hit(s.name))));
      if (!list.length) continue;
      html += '<h3>' + group + '</h3>';
      html += list.map((a) => {
        const subs = a.subs.filter(vis);
        const open = mState.open.has(a.id) || (q && subs.some((s) => hit(s.name)));
        return '<details class="acc"' + (open ? ' open' : '') + ' data-id="' + a.id + '"><summary>'
          + '<span class="a-name">' + esc(a.name) + flag(a) + '</span>'
          + '<span class="muted">' + esc(a.cat) + '</span>'
          + '<span class="muted">' + esc(taxShort(a.tax)) + '</span>'
          + '<span class="muted">小科目 ' + subs.length + '</span>'
          + btn('edit-account', a.id, '変更') + '</summary>'
          + '<div class="subs">'
          + (subs.length ? '<table><tbody>' + subs.map((s) => '<tr><td class="name">' + esc(s.name) + flag(s) + '</td>'
            + '<td class="muted">' + (s.tax ? esc(taxShort(s.tax)) : '科目と同じ') + '</td>'
            + '<td>' + btn('edit-sub', a.id + '/' + s.id, '変更') + '</td></tr>').join('') + '</tbody></table>'
            : '<p class="muted">小科目はありません</p>')
          + btn('add-sub', a.id, '＋ 小科目を足す') + '</div></details>';
      }).join('');
    }
  } else if (mState.kind === 'partners') {
    const list = mList('partners').filter((p) => vis(p) && hit(p.name));
    html += '<div class="m-actions">' + btn('add-partner', '', '＋ 取引先を足す') + '<span class="muted">' + list.length + '件</span></div>';
    html += '<table><tbody>' + list.map((p) => '<tr><td class="name">' + esc(p.name) + flag(p) + '</td><td>' + btn('edit-partner', p.id, '変更') + '</td></tr>').join('') + '</tbody></table>';
  } else if (mState.kind === 'departments') {
    const deps = mList('departments');
    const tops = deps.filter((d) => !d.parent);
    html += '<div class="m-actions">' + btn('add-department', '', '＋ 部門を足す') + '</div><table><tbody>';
    for (const t of tops) {
      const kids = deps.filter((d) => d.parent === t.id && vis(d) && hit(d.name));
      if (!(vis(t) && hit(t.name)) && !kids.length) continue;
      html += '<tr><td class="name"><b>' + esc(t.name) + '</b>' + flag(t) + '</td><td>' + btn('edit-department', t.id, '変更') + '</td></tr>';
      html += kids.map((d) => '<tr><td class="name child">' + esc(d.name) + flag(d) + '</td><td>' + btn('edit-department', d.id, '変更') + '</td></tr>').join('');
    }
    html += '</tbody></table>';
  } else {
    const list = mList('taxes').filter((t) => vis(t) && (hit(t.name) || hit(t.short)));
    html += '<div class="m-actions">' + btn('add-tax', '', '＋ 税区分を足す') + '<span class="muted">' + list.length + '件</span></div>';
    html += '<table><thead><tr><th>税区分</th><th>略称</th><th class="num">税率</th><th></th></tr></thead><tbody>'
      + list.map((t) => '<tr><td class="name">' + esc(t.name) + flag(t) + '</td><td>' + esc(t.short) + '</td><td class="num">'
        + (Math.round(t.rate * 10000) / 100) + '%</td><td>' + btn('edit-tax', t.id, '変更') + '</td></tr>').join('') + '</tbody></table>';
  }
  el.innerHTML = note + html;
}

// ---------- 足す・直す（入力の小窓） ----------
// fields: [{ key, label, type: 'text'|'select'|'check'|'number', options: [[値, 表示]] }]
function openEditor(title, fields, values, onSave) {
  const dlg = $('m-dialog');
  $('m-title').textContent = title;
  $('m-error').textContent = '';
  $('m-fields').innerHTML = fields.map((f) => {
    const v = values[f.key];
    if (f.type === 'check') return '<label class="check"><input type="checkbox" name="' + f.key + '"' + (v ? ' checked' : '') + '> ' + f.label + '</label>';
    if (f.type === 'select') {
      return '<label>' + f.label + '<select name="' + f.key + '">' + f.options.map(([ov, ol]) => '<option value="' + esc(ov) + '"'
        + (String(ov) === String(v == null ? '' : v) ? ' selected' : '') + '>' + esc(ol) + '</option>').join('') + '</select></label>';
    }
    return '<label>' + f.label + '<input name="' + f.key + '" type="' + (f.type === 'number' ? 'number' : 'text') + '"'
      + (f.type === 'number' ? ' step="any"' : '') + ' value="' + esc(v == null ? '' : v) + '" autocomplete="off"></label>';
  }).join('');
  const form = $('m-form');
  form.onsubmit = async (e) => {
    e.preventDefault();
    const out = {};
    for (const f of fields) {
      const inp = form.elements[f.key];
      out[f.key] = f.type === 'check' ? inp.checked : f.type === 'number' ? Number(inp.value) : inp.value.trim();
    }
    const sub = form.querySelector('button[type=submit]');
    sub.disabled = true;
    try {
      await onSave(out);
      if (dlg.open) dlg.close();
    } catch (err) {
      $('m-error').textContent = err.message;
    } finally {
      sub.disabled = false;
    }
  };
  $('m-cancel').onclick = () => dlg.close();
  dlg.showModal();
  const first = form.querySelector('input[type=text]');
  if (first) first.focus();
}

function taxOptions(current, withSame) {
  const opts = mList('taxes').filter((t) => !t.unused || t.id === current).map((t) => [t.id, t.name]);
  return withSame ? [['', '科目と同じ']].concat(opts) : opts;
}
const catOptions = () => CATS.flatMap(([g, cs]) => cs.map((c) => [c, g + '／' + c]));

function needName(name) { if (!name) throw new Error('名前を入れてください'); }
function noDup(list, name, selfId, what) {
  if (list.some((x) => x.id !== selfId && x.name === name)) throw new Error('同じ名前の' + what + 'がもうあります：' + name);
}

// 保存。失敗したら元に戻す
async function commit(kind, change, message) {
  const backup = JSON.stringify(masters[kind].data);
  change();
  try {
    busyOn('保存しています…');
    await saveMaster(kind, message);
  } catch (e) {
    masters[kind].data = JSON.parse(backup);
    if (e instanceof AuthError) { busyOff(); $('m-dialog').close(); onAuthError(e); return; }
    throw e;
  } finally {
    busyOff();
  }
  renderMaster();
}

function editAccount(id) {
  const accs = mList('accounts');
  const a = id ? accs.find((x) => x.id === id) : null;
  const v = a ? { name: a.name, cat: a.cat, tax: a.tax, unused: a.unused } : { name: '', cat: '販売費及び一般管理費', tax: (mList('taxes').find((t) => t.name === '対象外') || {}).id, unused: false };
  openEditor(a ? '科目を変える' : '科目を足す', [
    { key: 'name', label: '科目名', type: 'text' },
    { key: 'cat', label: '分類', type: 'select', options: catOptions() },
    { key: 'tax', label: '税区分（ふだん使うもの）', type: 'select', options: taxOptions(v.tax) },
    { key: 'unused', label: '使わない（仕訳の選択肢に出さない）', type: 'check' },
  ], v, async (o) => {
    needName(o.name); noDup(accs, o.name, a && a.id, '科目');
    if (a) {
      await commit('accounts', () => Object.assign(a, o), 'マスタ: 科目「' + o.name + '」を変更');
    } else {
      const na = { id: nextId('A', accs, 3), name: o.name, cat: o.cat, tax: o.tax, unused: o.unused, subs: [] };
      // 同じ分類の最後の科目のうしろに入れる
      let at = -1;
      accs.forEach((x, i) => { if (x.cat === o.cat) at = i; });
      await commit('accounts', () => accs.splice(at >= 0 ? at + 1 : accs.length, 0, na), 'マスタ: 科目「' + o.name + '」を追加');
      mState.open.add(na.id);
      renderMaster();
    }
  });
}

function editSub(accId, subId) {
  const a = mList('accounts').find((x) => x.id === accId);
  const s = subId ? a.subs.find((x) => x.id === subId) : null;
  const v = s ? { name: s.name, tax: s.tax || '', unused: s.unused } : { name: '', tax: '', unused: false };
  openEditor((s ? '小科目を変える' : '小科目を足す') + '（' + a.name + '）', [
    { key: 'name', label: '小科目名', type: 'text' },
    { key: 'tax', label: '税区分', type: 'select', options: taxOptions(v.tax, true) },
    { key: 'unused', label: '使わない（仕訳の選択肢に出さない）', type: 'check' },
  ], v, async (o) => {
    needName(o.name); noDup(a.subs, o.name, s && s.id, '小科目');
    const apply = (x) => { x.name = o.name; x.unused = o.unused; if (o.tax) x.tax = o.tax; else delete x.tax; };
    mState.open.add(a.id);
    if (s) {
      await commit('accounts', () => apply(s), 'マスタ: 小科目「' + a.name + '／' + o.name + '」を変更');
    } else {
      const ns = { id: nextId('S', allSubs(), 4) };
      apply(ns);
      await commit('accounts', () => a.subs.push(ns), 'マスタ: 小科目「' + a.name + '／' + o.name + '」を追加');
    }
  });
}

function editPartner(id) {
  const list = mList('partners');
  const p = id ? list.find((x) => x.id === id) : null;
  openEditor(p ? '取引先を変える' : '取引先を足す', [
    { key: 'name', label: '取引先名', type: 'text' },
    { key: 'unused', label: '使わない（仕訳の選択肢に出さない）', type: 'check' },
  ], p ? { name: p.name, unused: p.unused } : { name: '', unused: false }, async (o) => {
    needName(o.name); noDup(list, o.name, p && p.id, '取引先');
    if (p) await commit('partners', () => Object.assign(p, o), 'マスタ: 取引先「' + o.name + '」を変更');
    else await commit('partners', () => list.push({ id: nextId('P', list, 3), ...o }), 'マスタ: 取引先「' + o.name + '」を追加');
  });
}

function editDepartment(id) {
  const list = mList('departments');
  const d = id ? list.find((x) => x.id === id) : null;
  const hasKids = d && list.some((x) => x.parent === d.id);
  // 階層は2段まで：親になれるのは上の段の部門だけ。子を持つ部門は下の段に移せない
  const parents = list.filter((x) => !x.parent && (!d || x.id !== d.id));
  const fields = [{ key: 'name', label: '部門名', type: 'text' }];
  if (!hasKids) fields.push({ key: 'parent', label: '上の部門', type: 'select', options: [['', '（なし：いちばん上）']].concat(parents.map((x) => [x.id, x.name])) });
  fields.push({ key: 'unused', label: '使わない（仕訳の選択肢に出さない）', type: 'check' });
  openEditor(d ? '部門を変える' : '部門を足す', fields,
    d ? { name: d.name, parent: d.parent || '', unused: d.unused } : { name: '', parent: '', unused: false }, async (o) => {
      needName(o.name);
      const parent = hasKids ? null : (o.parent || null);
      noDup(list.filter((x) => (x.parent || null) === parent), o.name, d && d.id, '部門');
      if (d) {
        await commit('departments', () => { d.name = o.name; d.parent = parent; d.unused = o.unused; }, 'マスタ: 部門「' + o.name + '」を変更');
      } else {
        const nd = { id: nextId('D', list, 3), name: o.name, parent, unused: o.unused };
        // 上の部門があればその子の最後に、なければいちばん後ろに入れる
        let at = list.length - 1;
        if (parent) list.forEach((x, i) => { if (x.id === parent || x.parent === parent) at = i; });
        await commit('departments', () => list.splice(at + 1, 0, nd), 'マスタ: 部門「' + o.name + '」を追加');
      }
    });
}

function editTax(id) {
  const list = mList('taxes');
  const t = id ? list.find((x) => x.id === id) : null;
  openEditor(t ? '税区分を変える' : '税区分を足す', [
    { key: 'name', label: '税区分名', type: 'text' },
    { key: 'short', label: '略称', type: 'text' },
    { key: 'rate', label: '税率（10% なら 0.1）', type: 'number' },
    { key: 'unused', label: '使わない（仕訳の選択肢に出さない）', type: 'check' },
  ], t ? { name: t.name, short: t.short, rate: t.rate, unused: t.unused } : { name: '', short: '', rate: 0, unused: false }, async (o) => {
    needName(o.name); noDup(list, o.name, t && t.id, '税区分');
    if (!Number.isFinite(o.rate) || o.rate < 0 || o.rate >= 1) throw new Error('税率は 0 以上 1 未満で入れてください（10% なら 0.1）');
    if (!o.short) o.short = o.name;
    if (t) await commit('taxes', () => Object.assign(t, o), 'マスタ: 税区分「' + o.name + '」を変更');
    else await commit('taxes', () => list.push({ id: nextId('T', list, 3), ...o }), 'マスタ: 税区分「' + o.name + '」を追加');
  });
}

function setupMaster() {
  for (const b of document.querySelectorAll('#mtabs button')) {
    b.addEventListener('click', () => {
      mState.kind = b.dataset.m;
      for (const x of document.querySelectorAll('#mtabs button')) x.classList.toggle('on', x === b);
      renderMaster();
    });
  }
  $('m-unused').addEventListener('change', (e) => { mState.showUnused = e.target.checked; renderMaster(); });
  $('m-q').addEventListener('input', (e) => { mState.q = e.target.value; renderMaster(); });
  $('master').addEventListener('toggle', (e) => {
    const d = e.target;
    if (d.classList && d.classList.contains('acc')) { if (d.open) mState.open.add(d.dataset.id); else mState.open.delete(d.dataset.id); }
  }, true);
  $('master').addEventListener('click', (e) => {
    const b = e.target.closest('button[data-act]');
    if (!b) return;
    e.preventDefault();
    const id = b.dataset.id;
    const act = {
      'add-account': () => editAccount(null), 'edit-account': () => editAccount(id),
      'add-sub': () => editSub(id, null), 'edit-sub': () => { const [a, s] = id.split('/'); editSub(a, s); },
      'add-partner': () => editPartner(null), 'edit-partner': () => editPartner(id),
      'add-department': () => editDepartment(null), 'edit-department': () => editDepartment(id),
      'add-tax': () => editTax(null), 'edit-tax': () => editTax(id),
    }[b.dataset.act];
    if (act) act();
  });
}

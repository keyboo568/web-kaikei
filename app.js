'use strict';
// WEB会計 — 明細CSVの入口（受け取って GitHub の非公開の置き場に保存するだけ。仕訳はまだしない）
// 鍵は代表者が GitHub で発行し、端末ごとに1回入れる。ブラウザの中にだけ保存し、コードには書かない。

const VERSION = '0.2.0';

const API = 'https://api.github.com';
const IMPORT_DIR = 'imports';
const LS_CONF = 'wk_github';        // { owner, repo, token }（この端末にだけ保存）
const ACCEPT_EXT = ['csv', 'txt', 'tsv'];

const $ = (id) => document.getElementById(id);

// ---------- 設定（この端末に保存） ----------
function getConf() {
  try {
    const c = JSON.parse(localStorage.getItem(LS_CONF) || 'null');
    if (c && c.owner && c.repo && c.token) return c;
  } catch { /* 壊れていたら無いものとする */ }
  return null;
}
function saveConf(c) {
  try { localStorage.setItem(LS_CONF, JSON.stringify(c)); } catch { /* 保存できないブラウザでは毎回入れる */ }
}
function forgetToken() {
  const c = getConf();
  try {
    if (c) localStorage.setItem(LS_CONF, JSON.stringify({ owner: c.owner, repo: c.repo, token: '' }));
  } catch { /* 無視 */ }
}
function savedOwnerRepo() {
  try { return JSON.parse(localStorage.getItem(LS_CONF) || 'null') || {}; } catch { return {}; }
}

// ---------- 画面の切り替え ----------
function show(section) {
  for (const id of ['setup', 'main']) $(id).hidden = id !== section;
  $('reset').hidden = section !== 'main';
}
function showError(msg) {
  const el = $('error');
  el.textContent = msg || '';
  el.hidden = !msg;
}

// ---------- GitHub API ----------
class AuthError extends Error {}

// 安全装置：設定したデータの置き場以外には、絶対にアクセスしない
function repoBase(c) {
  return '/repos/' + encodeURIComponent(c.owner) + '/' + encodeURIComponent(c.repo);
}
async function gh(method, path, body, conf) {
  const c = conf || getConf();
  if (!c) throw new AuthError('鍵が入っていません');
  const base = repoBase(c);
  if (!(path === base || path.startsWith(base + '/'))) {
    throw new Error('データの置き場の外にはアクセスしません: ' + path);
  }
  const headers = {
    Authorization: 'Bearer ' + c.token,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(API + path, {
    method, headers, cache: 'no-store', body: body ? JSON.stringify(body) : undefined,
  });
  if (res.status === 401) throw new AuthError('鍵が使えません（間違っているか、取り消されています）');
  const text = await res.text();
  let j = null;
  try { j = JSON.parse(text); } catch { /* JSON 以外 */ }
  if (!res.ok) {
    const err = new Error((j && j.message) || ('HTTP ' + res.status));
    err.status = res.status;
    throw err;
  }
  return j;
}

// 置き場が「非公開」で「書き込める」ことを確かめる。違えば止める
let repoState = null; // { branch }
async function checkRepo(conf) {
  const c = conf || getConf();
  let j;
  try {
    j = await gh('GET', repoBase(c), null, c);
  } catch (e) {
    if (e.status === 404) {
      throw new Error('置き場「' + c.owner + '/' + c.repo + '」が見つかりません。名前を確かめるか、鍵がこの置き場に使えるか確かめてください。');
    }
    throw e;
  }
  if (!j.private) {
    throw new Error('置き場「' + c.owner + '/' + c.repo + '」が公開になっています。会計データが誰でも見られてしまうので、保存を止めました。GitHub で非公開（Private）にしてください。');
  }
  if (j.permissions && j.permissions.push === false) {
    throw new Error('この鍵では置き場に書き込めません。鍵の権限で「Contents」を「Read and write」にしてください。');
  }
  repoState = { branch: j.default_branch || 'main' };
  return repoState;
}

async function listImports() {
  const c = getConf();
  if (!repoState) await checkRepo(c);
  let j;
  try {
    j = await gh('GET', repoBase(c) + '/git/trees/' + encodeURIComponent(repoState.branch) + '?recursive=1');
  } catch (e) {
    if (e.status === 409 || e.status === 404) return []; // 置き場がまだ空
    throw e;
  }
  return (j.tree || []).filter((t) => t.type === 'blob' && t.path.startsWith(IMPORT_DIR + '/'));
}

function encPath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}
function toBase64(buf) {
  const u = new Uint8Array(buf);
  let s = '';
  for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
  return btoa(s);
}
// 同じ名前のファイルがその日にもうあれば「名前 (2).csv」のように変えて保存する（上書きはしない）
async function uploadNew(dir, name, buf) {
  const c = getConf();
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ex = dot > 0 ? name.slice(dot) : '';
  const content = toBase64(buf);
  for (let n = 1; n <= 30; n++) {
    const fname = n === 1 ? name : stem + ' (' + n + ')' + ex;
    const path = dir + '/' + fname;
    const body = { message: '明細CSVを取り込み: ' + fname, content };
    try {
      const j = await gh('PUT', repoBase(c) + '/contents/' + encPath(path), body);
      return j.content;
    } catch (e) {
      if (e.status === 422) continue; // 同じ名前がある → 次の名前で
      throw e;
    }
  }
  throw new Error('同じ名前のファイルが多すぎます');
}

// Git と同じ計算で中身の印（ハッシュ）を出す（同じ中身のファイルを二重に保存しないため）
async function gitBlobSha(buf) {
  const head = new TextEncoder().encode('blob ' + buf.byteLength + '\0');
  const all = new Uint8Array(head.length + buf.byteLength);
  all.set(head, 0);
  all.set(new Uint8Array(buf), head.length);
  const h = new Uint8Array(await crypto.subtle.digest('SHA-1', all));
  return Array.from(h, (b) => b.toString(16).padStart(2, '0')).join('');
}

// ---------- CSV の中身を軽く見る（文字コードと行数だけ） ----------
function peek(buf) {
  let text, enc;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf);
    enc = 'UTF-8';
  } catch {
    text = new TextDecoder('shift_jis').decode(buf);
    enc = 'Shift_JIS';
  }
  const rows = text.replace(/^﻿/, '').split(/\r\n|\n|\r/).filter((l) => l.trim() !== '').length;
  return { enc, rows };
}

// ---------- 取り込み ----------
function today() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}
function cleanName(name) {
  // フォルダの区切りや制御文字を除く
  const n = name.replace(/[\\/\u0000-\u001f\u007f]/g, '_').replace(/^\.+/, '').trim();
  return n || 'meisai.csv';
}
function ext(name) {
  const m = /\.([^.]+)$/.exec(name);
  return m ? m[1].toLowerCase() : '';
}
function fmtSize(n) {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function onAuthError(e) {
  forgetToken();
  repoState = null;
  fillSetup();
  show('setup');
  showError(e.message + '。もう一度、鍵を入れてください。');
}

let busy = false;
async function handleFiles(fileList) {
  const files = Array.from(fileList || []);
  if (!files.length || busy) return;
  busy = true;
  showError('');
  const out = $('results');
  out.innerHTML = '<p class="muted">保存中…</p>';
  const rows = [];
  try {
    await checkRepo(); // 保存の前に毎回、非公開かを確かめる
    const existing = await listImports();
    const known = new Map(existing.map((f) => [f.sha, f.path]));
    const dir = IMPORT_DIR + '/' + today();
    for (const f of files) {
      const r = { name: f.name, size: f.size, info: '', status: '', cls: '' };
      rows.push(r);
      if (!ACCEPT_EXT.includes(ext(f.name))) {
        r.status = 'CSVではないので飛ばしました'; r.cls = 'skip';
        continue;
      }
      try {
        const buf = await f.arrayBuffer();
        const p = peek(buf);
        r.info = p.enc + '・' + p.rows + '行';
        const sha = await gitBlobSha(buf);
        if (known.has(sha)) {
          r.status = '同じ中身のファイルが保存済みなので飛ばしました（' + known.get(sha).slice(IMPORT_DIR.length + 1) + '）';
          r.cls = 'skip';
          continue;
        }
        const saved = await uploadNew(dir, cleanName(f.name), buf);
        known.set(saved.sha || sha, saved.path);
        r.status = '保存しました'; r.cls = 'ok';
      } catch (e) {
        if (e instanceof AuthError) throw e;
        r.status = '失敗：' + e.message; r.cls = 'ng';
      }
    }
  } catch (e) {
    busy = false;
    out.innerHTML = '';
    if (e instanceof AuthError) { onAuthError(e); return; }
    showError('保存できませんでした：' + e.message);
    return;
  }
  out.innerHTML = rows.length ? '<table><thead><tr><th>ファイル</th><th>中身</th><th>結果</th></tr></thead><tbody>'
    + rows.map((r) => '<tr><td class="name">' + esc(r.name) + '<div class="muted">' + fmtSize(r.size) + '</div></td>'
      + '<td>' + esc(r.info) + '</td><td class="' + r.cls + '">' + esc(r.status) + '</td></tr>').join('')
    + '</tbody></table>' : '';
  busy = false;
  await refreshReceived();
}

async function refreshReceived() {
  const box = $('received');
  try {
    const files = await listImports();
    if (!files.length) { box.innerHTML = '<p class="muted">まだありません</p>'; return; }
    files.sort((a, b) => (b.path > a.path ? 1 : -1));
    box.innerHTML = '<table><thead><tr><th>受け取った日</th><th>ファイル</th><th>大きさ</th></tr></thead><tbody>'
      + files.map((f) => {
        const rel = f.path.slice(IMPORT_DIR.length + 1);
        const i = rel.indexOf('/');
        const day = i > 0 ? rel.slice(0, i) : '';
        const name = i > 0 ? rel.slice(i + 1) : rel;
        return '<tr><td>' + esc(day) + '</td><td class="name">' + esc(name) + '</td><td class="num">' + fmtSize(f.size || 0) + '</td></tr>';
      }).join('')
      + '</tbody></table>';
  } catch (e) {
    if (e instanceof AuthError) { onAuthError(e); return; }
    box.innerHTML = '<p class="error">一覧を読めませんでした：' + esc(e.message) + '</p>';
  }
}

// ---------- ドラッグ＆ドロップ ----------
function setupDrop() {
  const dz = $('dropzone');
  // 枠の外に落としてもブラウザがファイルを開いてしまわないようにする
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault();
    if (!$('main').hidden) handleFiles(e.dataTransfer.files);
  });
  let depth = 0;
  dz.addEventListener('dragenter', () => { depth++; dz.classList.add('over'); });
  dz.addEventListener('dragleave', () => { depth = Math.max(0, depth - 1); if (!depth) dz.classList.remove('over'); });
  window.addEventListener('drop', () => { depth = 0; dz.classList.remove('over'); });
  $('pick').addEventListener('click', () => $('file-input').click());
  $('file-input').addEventListener('change', (e) => { handleFiles(e.target.files); e.target.value = ''; });
}

// ---------- 起動 ----------
function fillSetup() {
  const s = savedOwnerRepo();
  if (s.owner) $('owner').value = s.owner;
  if (s.repo) $('repo').value = s.repo;
  $('token').value = '';
}

async function enterMain() {
  show('main');
  showError('');
  try {
    await checkRepo();
  } catch (e) {
    if (e instanceof AuthError) { onAuthError(e); return; }
    $('received').innerHTML = '';
    showError(e.message);
    return;
  }
  refreshReceived();
}

function init() {
  $('version').textContent = 'v' + VERSION;
  $('import-dir').textContent = IMPORT_DIR + '/<受け取った日>/';
  setupDrop();

  $('setup-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const c = { owner: $('owner').value.trim(), repo: $('repo').value.trim(), token: $('token').value.trim() };
    if (!c.owner || !c.repo) { showError('ユーザー名と置き場の名前を入れてください。'); return; }
    if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(c.token)) { showError('鍵の形が違うようです。github_pat_ で始まる文字をそのまま貼ってください。'); return; }
    showError('');
    try {
      await checkRepo(c);
    } catch (err) {
      showError(err.message);
      return;
    }
    saveConf(c);
    $('token').value = '';
    enterMain();
  });
  $('reset').addEventListener('click', () => { forgetToken(); repoState = null; fillSetup(); show('setup'); });

  if (!getConf()) { fillSetup(); show('setup'); return; }
  enterMain();
}

init();

/** Basic page for DevUserEditorController. User data is only ever set via textContent / value (never innerHTML). */
export const DEV_USER_EDITOR_HTML = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>User editor</title>
<style>
body{font:14px system-ui,sans-serif;margin:0;background:#f4f5f7;color:#222}
.wrap{max-width:900px;margin:0 auto;padding:16px}
input,select,button{font:inherit;padding:7px 9px;border:1px solid #bbb;border-radius:6px}
button{background:#2563eb;color:#fff;border:0;cursor:pointer}button:disabled{opacity:.5}
.row{display:flex;gap:8px;margin-bottom:12px}.row input{flex:1}
.card{background:#fff;border-radius:8px;padding:12px;margin-bottom:12px;box-shadow:0 1px 2px #0002}
.hit{display:flex;align-items:center;gap:10px;padding:6px;cursor:pointer;border-radius:6px}.hit:hover{background:#eef}
.hit img{width:36px;height:36px;border-radius:50%;object-fit:cover;background:#ddd}
.f{display:grid;grid-template-columns:220px 1fr;gap:8px;align-items:center;padding:4px 0;border-bottom:1px solid #eee}
.f label{color:#555;word-break:break-all}.f input,.f select{width:100%;box-sizing:border-box}
.f.changed input,.f.changed select{border-color:#f59e0b;background:#fffbeb}
.f input[readonly]{background:#f1f1f1;color:#777}
#avatar{width:120px;height:120px;border-radius:12px;object-fit:cover;cursor:zoom-in;background:#ddd}
#big{position:fixed;inset:0;background:#000c;display:none;align-items:center;justify-content:center;cursor:zoom-out}
#big img{max-width:95vw;max-height:95vh}
#msg{min-height:20px;margin:8px 0}.err{color:#c00}.ok{color:#080}
.bar{position:sticky;bottom:0;background:#fff;padding:10px;border-top:1px solid #ddd;display:flex;gap:8px;align-items:center}
</style></head><body><div class="wrap">
<div id="login" class="card"><b>Password</b><div class="row" style="margin-top:8px"><input id="pw" type="password" autocomplete="current-password"><button id="go">Open</button></div></div>
<div id="app" hidden>
<div class="row"><input id="q" placeholder="User id, display id, email, name or phone"><button id="find">Search</button><button id="out" style="background:#666">Log out</button></div>
<div id="hits" class="card" hidden></div>
<div id="user" class="card" hidden>
<div style="display:flex;gap:16px;align-items:center;margin-bottom:10px"><img id="avatar" alt=""><div><div id="uname" style="font-size:18px;font-weight:600"></div><div id="uid" style="color:#666"></div></div></div>
<div id="fields"></div>
<div class="bar"><button id="save" disabled>Save changes</button><button id="reset" style="background:#666">Undo changes</button><span id="msg"></span></div>
</div></div></div>
<div id="big"><img alt=""></div>
<script>
const base = location.pathname.replace(/\\/+$/, '');
const $ = (id) => document.getElementById(id);
let pass = localStorage.getItem('devpass') || '';
let current = null;

async function api(path, opts = {}) {
  const r = await fetch(base + path, { ...opts, headers: { 'x-dev-pass': pass, 'Content-Type': 'application/json' } });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401) { logout(); throw new Error('Wrong password'); }
  if (!r.ok || j.success === false) throw new Error((j.error && j.error.message) || j.message || ('HTTP ' + r.status));
  return j.data !== undefined ? j.data : j;
}
function safeImg(u) { return u && /^(https?:\\/\\/|\\/)/.test(u) ? u : ''; }
function msg(t, cls) { $('msg').textContent = t; $('msg').className = cls || ''; }
function logout() { pass = ''; localStorage.removeItem('devpass'); $('app').hidden = true; $('login').hidden = false; }
async function login() {
  pass = $('pw').value;
  try { await api('/users?q='); localStorage.setItem('devpass', pass); $('login').hidden = true; $('app').hidden = false; $('q').focus(); }
  catch (e) { alert(e.message); }
}
async function search() {
  const hits = $('hits'); hits.replaceChildren(); hits.hidden = false;
  try {
    const list = await api('/users?q=' + encodeURIComponent($('q').value));
    if (!list.length) hits.textContent = 'No user found';
    for (const u of list) {
      const d = document.createElement('div'); d.className = 'hit';
      const img = document.createElement('img'); img.src = safeImg(u.avatarUrl);
      const t = document.createElement('span'); t.textContent = '#' + u.id + '  (' + u.displayId + ')  ' + (u.name || '') + '  ' + (u.email || '');
      d.append(img, t); d.onclick = () => openUser(u.id); hits.append(d);
    }
    if (list.length === 1) openUser(list[0].id);
  } catch (e) { hits.textContent = e.message; }
}
async function openUser(id) {
  try {
    const { fields } = await api('/users/' + id);
    current = { id, fields };
    const v = (n) => (fields.find((f) => f.name === n) || {}).value;
    $('avatar').src = safeImg(v('avatarUrl'));
    $('uname').textContent = v('name') || v('displayName') || '(no name)';
    $('uid').textContent = 'id ' + id + '  ·  display id ' + v('displayId') + '  ·  ' + (v('email') || '');
    const box = $('fields'); box.replaceChildren();
    for (const f of fields) {
      const row = document.createElement('div'); row.className = 'f';
      const l = document.createElement('label'); l.textContent = f.name + '  (' + f.type + (f.required ? '' : ', optional') + (f.locked ? ', locked' : '') + ')';
      let inp;
      const opts = f.options || (f.type === 'Boolean' ? ['true', 'false'] : null);
      if (opts && !f.locked) {
        inp = document.createElement('select');
        if (!f.required) inp.append(new Option('(empty)', ''));
        for (const o of opts) inp.append(new Option(o, o));
      } else { inp = document.createElement('input'); inp.readOnly = f.locked; }
      inp.value = f.value ?? '';
      inp.dataset.name = f.name; inp.dataset.orig = f.value ?? '';
      inp.oninput = inp.onchange = () => { row.classList.toggle('changed', inp.value !== inp.dataset.orig); dirty(); };
      row.append(l, inp); box.append(row);
    }
    $('user').hidden = false; msg(''); dirty();
  } catch (e) { alert(e.message); }
}
function changes() {
  const out = {};
  for (const i of $('fields').querySelectorAll('[data-name]')) if (i.value !== i.dataset.orig) out[i.dataset.name] = i.value;
  return out;
}
function dirty() { $('save').disabled = !Object.keys(changes()).length; }
async function save() {
  const c = changes();
  if (!confirm('Save ' + Object.keys(c).length + ' change(s)?\\n\\n' + Object.entries(c).map(([k, v]) => k + ' = ' + v).join('\\n'))) return;
  try { await api('/users/' + current.id, { method: 'PATCH', body: JSON.stringify(c) }); await openUser(current.id); msg('Saved', 'ok'); }
  catch (e) { msg(e.message, 'err'); }
}
$('go').onclick = login; $('pw').onkeydown = (e) => e.key === 'Enter' && login();
$('find').onclick = search; $('q').onkeydown = (e) => e.key === 'Enter' && search();
$('out').onclick = logout; $('save').onclick = save; $('reset').onclick = () => current && openUser(current.id);
$('avatar').onclick = () => { if (!$('avatar').src) return; $('big').firstChild.src = $('avatar').src; $('big').style.display = 'flex'; };
$('big').onclick = () => { $('big').style.display = 'none'; };
if (pass) api('/users?q=').then(() => { $('login').hidden = true; $('app').hidden = false; }).catch(() => {});
</script></body></html>`;

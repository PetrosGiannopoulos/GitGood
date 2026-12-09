// ============================================
// FILE PROPERTIES (Changes → ⚙ Properties)
// ============================================
// The diff pane's second view of the selected file: what the file *is*, and every switch
// that changes it. Main half: file:* and unity:fileObjects in main.js; pure half
// lib/file-props.js.
//
// It is drawn as Unity's own editor windows (`.uinsp`, Unity's dark skin, its light skin on a
// light theme): a Hierarchy of every object in a scene/prefab, and an Inspector — the selected
// object's header (active, name, static, tag, layer) and its components as foldouts, each
// property a live field as Unity draws it: vectors as X/Y/Z, colours as a swatch, bools as a
// tick, references as an object field, numbers that can be dragged by their label. A texture
// gets Unity's import settings form (26-unity-edit.js mountTextureEditor). The file's own
// properties follow as three more components:
//
//   - File: size, modified, read-only, the executable bit (an index mode, so it is staged);
//   - Content: encoding / byte-order mark and line endings, with what git will do to them;
//   - Git: LFS (a root .gitattributes line for this one path), assume-unchanged and
//     skip-worktree (both hide the file from Changes — the dialog behind "Hidden files…" is
//     the only way back), and every attribute check-attr reports.
//
// Every property is the *working-tree* file's, whichever section of Changes it was picked in.
// Unity values are written through 26-unity-edit.js (ueditWrite → unity:setValues), so they
// keep its rules: one line rewritten, refused if the value changed on disk since it was shown.
// A field being typed in, dragged or saved carries `uedit-open`/`uedit-saving`, which is what
// unityEditBusy (and so the watcher) looks for before redrawing anything.
//
// ⚙ Debug (Unity's Debug inspector) shows what Unity's normal inspector hides — hide flags,
// prefab links, the stored quaternion — under their serialized names.

const fileProps = { on: false, debug: false, memo: new Map(), last: null };
const FP_ROWS = 300;

function filePropsWanted() { return fileProps.on; }

// Per path (a .meta drawn inside its asset's view has its own): the selected object, the
// expanded hierarchy rows, the folded components and properties, the filters.
function filePropsMemo(path) {
  if (!fileProps.memo.has(path)) {
    if (fileProps.memo.size > 40) fileProps.memo.delete(fileProps.memo.keys().next().value);
    fileProps.memo.set(path, {
      selected: null, expanded: null, filter: '', limit: FP_ROWS, metaOpen: null,
      folds: new Map(), closed: new Set(), propFilter: '',
    });
  }
  return fileProps.memo.get(path);
}

function syncFilePropsButton() {
  document.querySelectorAll('[data-diffprops]').forEach(b => {
    b.classList.toggle('active', fileProps.on);
    b.textContent = fileProps.on ? '◆ Diff' : '⚙ Properties';
    b.title = fileProps.on ? 'Back to the file\'s changes' : 'Every property of this file — on disk, in git, and Unity\'s — editable';
  });
}

// Switch the Changes pane between the diff and the properties of the selected file.
function toggleFileProps(on) {
  fileProps.on = on == null ? !fileProps.on : !!on;
  syncFilePropsButton();
  state.diffRenderedKey = null;
  // Several files selected: the pane is theirs, in whichever mode was just picked (a selection
  // of scripts has no inspector without Properties, so updateMultiInspector falls back to one
  // file's diff then).
  if (typeof multiSelectedPaths === 'function' && multiSelectedPaths().size >= 2) {
    _multi.sig = null;
    updateMultiInspector(true);
    return;
  }
  if (state.selectedFile) selectFile(state.selectedFile, state.selectedFileStaged);
}

// From the Changes list's context menu.
function showFileProperties(path, staged) {
  fileProps.on = true;
  syncFilePropsButton();
  state.diffRenderedKey = null;
  selectFile(path, staged);
}

// ---------- Unity's look: names, icons, rows ----------

const fpAttr = (s) => escapeHtml(String(s)).replace(/"/g, '&quot;');

// Unity's ObjectNames.NicifyVariableName: m_LocalPosition → Local Position, _MainTex →
// Main Tex, kMaxCount → Max Count, UVScale → UV Scale.
function uinspNice(s) {
  s = String(s).replace(/^m_/, '').replace(/^_+/, '').replace(/^k([A-Z])/, '$1');
  s = s.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');
  return s.charAt(0).toUpperCase() + s.slice(1);
}

// A small glyph per component kind, standing in for Unity's icons.
const UINSP_ICONS = [
  [/Importer$/, '⚙'], [/^RectTransform$/, '⬚'], [/Transform$/, '✥'], [/^Camera$/, '◉'], [/Light/, '☀'], [/^MeshFilter$/, '△'],
  [/Renderer$/, '▦'], [/Collider/, '▢'], [/^Rigidbody/, '●'], [/Joint/, '⚯'], [/^Audio/, '♪'], [/^Anim/, '▶'],
  [/^Canvas/, '▭'], [/^(Image|RawImage|SpriteRenderer)$/, '▣'], [/Text/, 'T'], [/Particle/, '✦'],
  [/^Prefab/, '⬢'], [/^NavMesh/, '⌗'], [/^(Material)$/, '◍'], [/^Terrain/, '⛰'],
  [/^(RenderSettings|LightmapSettings|NavMeshSettings|OcclusionCullingSettings)$/, '⚙'],
];
const uinspIcon = (type, script) => (script ? '#' : (UINSP_ICONS.find(([re]) => re.test(type)) || [0, '◆'])[1]);

// What the asset header calls the file.
function uinspAssetKind(path) {
  const ext = fileExt(path);
  if (ext === 'meta') return ['⚙', 'Meta file (import settings)'];
  if (ext === 'unity') return ['◭', 'Scene'];
  if (ext === 'prefab') return ['⬢', 'Prefab'];
  if (ext === 'cs') return ['#', 'C# Script'];
  if (ext === 'mat') return ['◍', 'Material'];
  if (ext === 'asset') return ['◈', 'Asset'];
  if (ext === 'anim') return ['▶', 'Animation Clip'];
  if (ext === 'controller') return ['▶', 'Animator Controller'];
  if (ext === 'shader' || ext === 'hlsl' || ext === 'cginc') return ['◐', 'Shader'];
  if (isImagePath(path)) return ['▨', 'Texture'];
  if (/^(fbx|obj|blend|dae|3ds|max)$/.test(ext)) return ['△', 'Model'];
  if (/^(wav|mp3|ogg|aif|aiff|flac)$/.test(ext)) return ['♪', 'Audio Clip'];
  if (SMART_UNITY_EXT.has(ext)) return ['◈', 'Unity asset'];
  return ['▤', ext ? ext.toUpperCase() + ' file' : 'File'];
}

const uinspRow = (label, value, { depth = 0, title, search, scrub, cls } = {}) =>
  `<div class="uinsp-row${cls ? ' ' + cls : ''}" style="--d:${depth}"${search != null ? ` data-search="${fpAttr(search)}"` : ''}>` +
  `<span class="uinsp-label${scrub ? ' scrub' : ''}"${scrub ? ' data-scrub="1"' : ''}${title ? ` title="${fpAttr(title)}"` : ''}>${label}</span>` +
  `<span class="uinsp-val">${value}</span></div>`;

const uinspComp = (key, icon, name, body, { closed, head = '', cls = '' } = {}) =>
  `<details class="uinsp-comp${cls ? ' ' + cls : ''}" data-ckey="${fpAttr(key)}"${closed ? '' : ' open'}>` +
  `<summary class="uinsp-chead"><span class="uinsp-farrow"></span><span class="uinsp-cico">${icon}</span>${head}` +
  `<span class="uinsp-cname">${name}</span></summary><div class="uinsp-body">${body}</div></details>`;

const uinspHelp = (html) => `<div class="uinsp-help"><span class="uinsp-help-ico">ⓘ</span><span>${html}</span></div>`;

// ---------- The file's own properties, as components ----------

const fpCheck = (prop, checked, { disabled, why } = {}) =>
  `<input type="checkbox" class="uinsp-check" data-fprop="${prop}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}${why ? ` title="${fpAttr(why)}"` : ''}>`;

function fpStatusOf(path, staged) {
  const f = ((staged ? state.stagedFiles : state.unstagedFiles) || []).find(x => x.path === path);
  return f ? f.status : null;
}

const FP_BOM = { utf8: 'UTF-8 with BOM', utf16le: 'UTF-16 LE', utf16be: 'UTF-16 BE', utf32le: 'UTF-32 LE', utf32be: 'UTF-32 BE' };
const FP_EOL = { lf: 'LF (Unix)', crlf: 'CRLF (Windows)', cr: 'CR (classic Mac)', mixed: 'Mixed', none: 'None (a single line)' };

// What git does to this file's line endings, in one sentence — the reason a conversion here
// sometimes changes nothing git can see.
function fpEolStory(p) {
  const a = (n) => { const x = (p.attrs || []).find(y => y.name === n); return x ? x.value : null; };
  const text = a('text'), eol = a('eol');
  if (text === 'unset' || a('binary') === 'set') return 'Marked <code>-text</code>: git stores these bytes exactly as they are.';
  if (eol === 'lf' || eol === 'crlf') return `<code>eol=${eol}</code> in .gitattributes: git stores LF and checks out ${eol.toUpperCase()}.`;
  if (text === 'set' || text === 'auto') return `<code>text${text === 'auto' ? '=auto' : ''}</code> in .gitattributes: git stores LF${p.config.eol ? ` and checks out ${escapeHtml(p.config.eol.toUpperCase())}` : ''}.`;
  if (p.config.autocrlf === 'true') return '<code>core.autocrlf=true</code>: git stores LF and checks out CRLF, so a conversion here changes only your working copy.';
  if (p.config.autocrlf === 'input') return '<code>core.autocrlf=input</code>: git stores LF; your working copy is left as it is.';
  return 'No conversion is configured: git stores exactly the line endings on disk.';
}

function fpFileSectionsHtml(p, staged) {
  const memo = filePropsMemo(p.path);
  const status = fpStatusOf(p.path, staged);
  const t = p.text;
  const tracked = !!p.index;
  const notTracked = 'Not tracked yet — stage the file first; git keeps this in the index';
  const type = !p.exists ? '<span class="fp-warn">Not on disk</span>' : p.symlink ? 'Symbolic link' : p.isDir ? 'Folder' : 'File';
  const ro = (html) => `<span class="uinsp-static">${html}</span>`;

  const file = uinspComp('fp|file', '▤', 'File',
    uinspRow('Location', `<code class="fp-path">${escapeHtml(p.path)}</code>`) +
    uinspRow('Type', ro(type)) +
    (p.exists && !p.isDir ? uinspRow('Size', ro(`${formatBytes(p.size)} <span class="fp-dim">(${Number(p.size).toLocaleString()} bytes)</span>`)) : '') +
    (p.exists ? uinspRow('Modified', ro(escapeHtml(new Date(p.mtime).toLocaleString()))) : '') +
    (p.exists && !p.isDir ? uinspRow('Read-only', fpCheck('readOnly', p.readOnly), { title: 'The file system\'s read-only flag. Unity and editors cannot save over a read-only file.' }) : '') +
    uinspRow('Executable', fpCheck('executable', !!(p.index && p.index.executable),
      { disabled: !tracked || (p.index && (p.index.symlink || p.index.gitlink)), why: !tracked ? notTracked : 'The mode git records (100755). Changing it stages a mode change.' }) +
      (p.head && p.index && p.head.executable !== p.index.executable ? ` <span class="fp-dim">(was ${p.head.executable ? 'executable' : 'not executable'} in HEAD)</span>` : '')),
    { closed: memo.closed.has('fp|file') });

  let content = '';
  if (t) {
    const enc = t.binary ? 'Binary' : t.bom ? FP_BOM[t.bom] : 'UTF-8 / ASCII (no BOM)';
    const textOk = !t.binary && !t.wide && t.editable && !p.lfsPointer;
    const why = p.lfsPointer ? 'This is an LFS pointer, not the file\'s content'
      : !t.editable ? 'Too large to rewrite here' : t.wide ? 'Only UTF-8 and ASCII files are rewritten here' : '';
    const counts = [t.crlf && `${t.crlf.toLocaleString()} CRLF`, t.lf && `${t.lf.toLocaleString()} LF`, t.cr && `${t.cr.toLocaleString()} CR`].filter(Boolean).join(' · ');
    const eolSel = textOk && t.eol !== 'none'
      ? `<select class="uinsp-pop" data-fprop="eol">` +
          (['lf', 'crlf'].includes(t.eol) ? '' : `<option value="" selected disabled>${FP_EOL[t.eol]}</option>`) +
          ['lf', 'crlf'].map(k => `<option value="${k}"${t.eol === k ? ' selected' : ''}>${t.eol === k ? FP_EOL[k] : 'Convert to ' + FP_EOL[k]}</option>`).join('') +
        `</select>`
      : ro(escapeHtml(FP_EOL[t.eol] || t.eol));
    content = uinspComp('fp|content', '¶', 'Content',
      uinspRow('Encoding', ro(escapeHtml(enc) + (p.lfsPointer ? ` <span class="fp-warn">— an LFS pointer on disk (content never downloaded)</span>` : ''))) +
      (!t.binary && !t.wide ? uinspRow('Byte-order mark', fpCheck('bom', t.bom === 'utf8', { disabled: !textOk, why: why || 'A UTF-8 BOM (EF BB BF) at the start of the file. Visual Studio writes one; most tools do not need it.' })) : '') +
      (!t.binary && !t.wide ? uinspRow('Line endings', eolSel + (counts ? ` <span class="fp-dim">${counts}${t.sampled ? ' (first 8 MB)' : ''}</span>` : ''), { title: why }) : '') +
      (!t.binary && !t.wide && t.eol !== 'none' ? uinspRow('Final newline', ro(t.finalNewline ? 'Yes' : 'No')) : '') +
      (!t.binary && !t.wide ? uinspHelp(fpEolStory(p)) : ''),
      { closed: memo.closed.has('fp|content') });
  }

  const lfsWhy = !p.lfsInstalled && !p.lfs ? 'Git LFS is not installed (git lfs install)'
    : 'Adds (or removes) a line for exactly this path in the root .gitattributes';
  const attrs = (p.attrs || []).map(a =>
    `<span class="fp-attr">${escapeHtml(a.value === 'set' ? a.name : a.value === 'unset' ? '-' + a.name : `${a.name}=${a.value}`)}</span>`).join('');
  const git = uinspComp('fp|git', '⎇', 'Git',
    uinspRow('Status', status ? `<span class="fp-chip">${escapeHtml(status)}</span> <span class="fp-dim">${staged ? 'staged' : 'not staged'}</span>` : ro('<span class="fp-dim">—</span>')) +
    uinspRow('Mode', p.index ? ro(`<code>${p.index.mode}</code>${p.head && p.head.mode !== p.index.mode ? ` <span class="fp-dim">(HEAD <code>${p.head.mode}</code>)</span>` : ''}`) : ro('<span class="fp-dim">not in the index</span>')) +
    uinspRow('Stored in Git LFS', fpCheck('lfs', p.lfs, { disabled: !p.lfsInstalled && !p.lfs, why: lfsWhy }) +
      (p.lfsLines && p.lfsLines.length ? ` <span class="fp-dim" title="${fpAttr(p.lfsLines.join('\n'))}">(own line in .gitattributes)</span>` : '')) +
    uinspRow('Assume unchanged', fpCheck('assumeUnchanged', p.assumeUnchanged, { disabled: !tracked, why: tracked ? 'git stops checking this file for changes — it leaves the Changes list' : notTracked })) +
    uinspRow('Skip worktree', fpCheck('skipWorktree', p.skipWorktree, { disabled: !tracked, why: tracked ? 'git keeps its own copy and ignores yours, even on pull — it leaves the Changes list' : notTracked })) +
    uinspRow('Attributes', attrs ? `<span class="fp-attrs">${attrs}</span>` : ro('<span class="fp-dim">none</span>'), { title: 'Everything .gitattributes says about this path (git check-attr -a)' }) +
    `<div class="uinsp-btnrow"><button type="button" class="uinsp-btn" data-fp-hidden="1">Files hidden from Changes…</button></div>`,
    { closed: memo.closed.has('fp|git') });
  return file + content + git;
}

// ---------- The panel ----------

// The texture an import-settings form is for: the image itself, or the image a .meta belongs to.
function fpTextureOf(p) {
  const u = p.unity || {};
  if (u.metaPath && isImagePath(p.path)) return p.path;
  if (u.meta && isImagePath(p.path.slice(0, -5))) return p.path.slice(0, -5);
  return null;
}

function fpUnityHtml(p) {
  const u = p.unity || {};
  const memo = filePropsMemo(p.path);
  let html = '';
  const tex = fpTextureOf(p);
  if (tex) {
    html += uinspComp('fp|import', '▨', `Import Settings <span class="uinsp-cdim">${escapeHtml(tex.split('/').pop())}</span>`,
      `<div class="fp-tex-host" data-tex="${fpAttr(tex)}"></div>`, { closed: memo.closed.has('fp|import'), cls: 'fp-import' });
  }
  // The .meta itself (its importer and identity, every key) is drawn open — unless a texture's
  // import form above already covers it; then, as for the asset's own .meta, it is folded.
  if (u.meta && !tex) html += `<div class="fp-meta-own">${fpHostHtml(p.path, '')}</div>`;
  const metaPath = u.metaPath || (u.meta && tex ? p.path : null);
  if (metaPath) {
    const open = memo.metaOpen == null ? (!u.yaml && !tex) : memo.metaOpen;
    html += `<details class="uinsp-comp fp-meta"${open ? ' open' : ''}><summary class="uinsp-chead"><span class="uinsp-farrow"></span><span class="uinsp-cico">⚙</span>` +
      `<span class="uinsp-cname">${tex ? 'All import properties' : 'Import Settings'} <span class="uinsp-cdim">${escapeHtml(metaPath.split('/').pop())}</span></span></summary>` +
      `<div class="fp-meta-body" data-meta="${fpAttr(metaPath)}"></div></details>`;
  }
  return html;
}

function fpToolbarHtml(p) {
  return `<div class="uinsp-toolbar"><span class="uinsp-tab"><span class="uinsp-tab-ico">ⓘ</span>Properties</span>` +
    `<span class="uinsp-hint" title="Every property here is the working-tree file's. Unity notices a changed file when it next has focus.">✎ working tree</span>` +
    `<span class="uinsp-tools">` +
      `<button type="button" class="uinsp-btn${fileProps.debug ? ' on' : ''}" data-fp-act="debug" title="Unity's Debug inspector: also show what the normal inspector hides, under serialized names">Debug</button>` +
      (p.exists ? `<button type="button" class="uinsp-btn" data-fp-act="reveal">Show in folder</button>` : '') +
      (p.exists && !p.isDir ? `<button type="button" class="uinsp-btn" data-fp-act="open">${escapeHtml(editorMenuLabel('Open in'))}</button>` : '') +
      `<button type="button" class="uinsp-btn" data-fp-act="diff">◆ Diff</button>` +
    `</span></div>`;
}

function fpAssetHeadHtml(p, staged) {
  const [ico, kind] = uinspAssetKind(p.path);
  const status = fpStatusOf(p.path, staged);
  return `<div class="uinsp-assethead"><span class="uinsp-bigico">${ico}</span><span class="uinsp-atext">` +
    `<span class="uinsp-aname">${escapeHtml(p.path.split('/').pop())}</span>` +
    `<span class="uinsp-asub">${escapeHtml(kind)}${status ? ` · ${escapeHtml(status)}` : ''} · <span class="uinsp-apath">${escapeHtml(p.path)}</span></span></span></div>`;
}

// selectFile hands over here while the Properties view is on. `inPlace`: the same file is
// already drawn (the watcher, after an edit) — update it without collapsing anything.
async function renderFileProps(path, staged, inPlace) {
  const box = document.getElementById('diff-content');
  // selectFile set the render key (repo + side + path) just before calling: if it moved while
  // git ran, another file — or another repository with the same path — is on screen now.
  const myKey = state.diffRenderedKey;
  const r = await gs.fileProperties(path);
  if (state.diffRenderedKey !== myKey || state.selectedFile !== path || !fileProps.on) return;
  if (inPlace && typeof unityEditBusy === 'function' && unityEditBusy()) {
    if (typeof scheduleWatchRefresh === 'function') scheduleWatchRefresh({ worktree: true });
    return;
  }
  if (!r.ok) { box.innerHTML = `<div class="empty-state"><p class="text-red">${escapeHtml(r.error)}</p></div>`; return; }
  const p = r.data;
  fileProps.last = { path, staged, props: p };
  const root = box.querySelector('.fprops');
  if (inPlace && root && root.dataset.path === path) {
    root.querySelector('.fp-head-host').innerHTML = fpToolbarHtml(p);
    root.querySelector('.fp-asset-host').innerHTML = fpAssetHeadHtml(p, staged);
    root.querySelector('.fp-file').innerHTML = fpFileSectionsHtml(p, staged);
    // Re-read what is open, in place: an edit made in Unity meanwhile shows up.
    const objs = root.querySelector('.fp-objs');
    if (objs) fpLoadObjects(objs, path, true);
    root.querySelectorAll('.uall-host').forEach(h => { if (!h.closest('.fp-objs')) unityLoadAllProps(h); });
    const tex = root.querySelector('.fp-tex-host');
    if (tex && tex.closest('details').open) mountTextureEditor(tex, [tex.dataset.tex], { single: true });
    return;
  }
  const u = p.unity || {};
  const scene = u.yaml && !u.meta;
  box.innerHTML = `<div class="uinsp fprops" data-path="${fpAttr(path)}">` +
    `<div class="fp-head-host">${fpToolbarHtml(p)}</div>` +
    // For a Unity file its objects are what was asked for; the file's properties come after.
    (scene ? `<div class="fp-objs" data-path="${fpAttr(path)}"><div class="uinsp-loading"><span class="loading"></span> Reading the file…</div></div>` : '') +
    `<div class="uinsp-filewin"><div class="fp-asset-host">${fpAssetHeadHtml(p, staged)}</div>` +
      fpUnityHtml(p) + `<div class="fp-file">${fpFileSectionsHtml(p, staged)}</div></div>` +
    `</div>`;
  fpWire(box.querySelector('.fprops'), path);
}

function fpWire(root, path) {
  const memo = filePropsMemo(path);
  root.addEventListener('change', (e) => {
    const el = e.target.closest('[data-fprop]');
    if (!el) return;
    const prop = el.dataset.fprop;
    const value = el.type === 'checkbox' ? el.checked : el.value;
    fpSet(path, prop, value, el);
  });
  root.addEventListener('click', async (e) => {
    if (e.target.closest('[data-fp-hidden]')) { e.preventDefault(); showHiddenFilesDialog(); return; }
    const act = e.target.closest('[data-fp-act]');
    if (!act) return;
    e.preventDefault();
    const a = act.dataset.fpAct;
    if (a === 'diff') toggleFileProps(false);
    else if (a === 'open') openPathsInEditor([path]);
    else if (a === 'debug') {
      fileProps.debug = !fileProps.debug;
      act.classList.toggle('on', fileProps.debug);
      root.querySelectorAll('.uall-host[data-look="inspector"]').forEach(h => { if (h._data) uinspDraw(h, h._data); });
    } else if (a === 'reveal') {
      const r = await gs.revealPath(path);
      if (!r.ok) showToast(r.error || 'Could not open the folder', 'error', 5000);
    }
  });
  // Folded components of the file's own sections are remembered like the inspector's.
  root.addEventListener('toggle', (e) => {
    const det = e.target;
    if (!det.classList || !det.classList.contains('uinsp-comp') || !det.dataset.ckey || !det.dataset.ckey.startsWith('fp|')) return;
    if (det.open) memo.closed.delete(det.dataset.ckey); else memo.closed.add(det.dataset.ckey);
    if (det.classList.contains('fp-import')) fpFillTexture(root);
  }, true);
  uinspWire(root);
  const objs = root.querySelector('.fp-objs');
  if (objs) fpLoadObjects(objs, path, false);
  const own = root.querySelector('.fp-meta-own > .uall-host');
  if (own) unityLoadAllProps(own);
  fpFillTexture(root);
  const meta = root.querySelector('.fp-meta');
  if (meta) {
    const fill = () => {
      const body = meta.querySelector('.fp-meta-body');
      if (meta.open && !body.firstChild) {
        body.innerHTML = fpHostHtml(body.dataset.meta, '');
        unityLoadAllProps(body.firstChild);
      }
    };
    meta.addEventListener('toggle', () => { memo.metaOpen = meta.open; fill(); });
    fill();
  }
}

function fpFillTexture(root) {
  const host = root.querySelector('.fp-tex-host');
  if (host && host.closest('details').open && !host.firstChild) mountTextureEditor(host, [host.dataset.tex], { single: true });
}

// ---------- Changing one of the file's own properties ----------

const FP_LABEL = { readOnly: 'read-only flag', executable: 'executable bit', bom: 'byte-order mark', eol: 'line endings',
  lfs: 'LFS storage', assumeUnchanged: 'assume-unchanged', skipWorktree: 'skip-worktree' };

async function fpSet(path, prop, value, el) {
  const name = path.split('/').pop();
  const undo = () => {
    const last = fileProps.last;
    const host = document.querySelector('.fprops .fp-file');
    if (host && last && last.path === path) host.innerHTML = fpFileSectionsHtml(last.props, last.staged);
  };
  if ((prop === 'assumeUnchanged' || prop === 'skipWorktree') && value) {
    const ok = await modal.confirm({
      title: prop === 'assumeUnchanged' ? 'Assume unchanged?' : 'Skip worktree?',
      message: `${name} will disappear from Changes and git status, and ${prop === 'skipWorktree'
        ? 'git will keep its own copy even when you pull — your edits stay local'
        : 'git will stop looking at it, so changes you make will not be committed'}. ` +
        'To bring it back: Properties → "Files hidden from Changes…", or the command palette.',
      confirmText: 'Hide from Changes',
    });
    if (!ok) { undo(); return; }
  }
  if (prop === 'lfs') {
    const ok = await modal.confirm({
      title: value ? 'Store in Git LFS?' : 'Take out of Git LFS?',
      message: value
        ? `A line for ${name} is added to the root .gitattributes, so its content is stored in Git LFS from the next commit. Older commits are not changed.`
        : `A line for ${name} is added to the root .gitattributes, so from the next commit it is stored as an ordinary git file. Older commits keep their LFS objects.`,
      confirmText: value ? 'Store in LFS' : 'Store in plain git',
    });
    if (!ok) { undo(); return; }
  }
  const r = await withLoading(`Changing the ${FP_LABEL[prop] || prop} of ${name}`,
    () => gs.fileSetProperty(path, prop, value), { local: true });
  if (!r.ok) { undo(); showToast(r.error || 'Could not change it', 'error', 7000); return; }
  const host = document.querySelector('.fprops .fp-file');
  if (host && state.selectedFile === path) {
    fileProps.last = { path, staged: state.selectedFileStaged, props: r.data.props };
    host.innerHTML = fpFileSectionsHtml(r.data.props, state.selectedFileStaged);
  }
  showToast(r.data.note || `${FP_LABEL[prop] || prop} changed`, 'success', r.data.note ? 4500 : 2200);
  // The index or .gitattributes may have changed, which the watcher does not always see.
  if (typeof refreshStatus === 'function') refreshStatus();
}

// ---------- Unity: Hierarchy ----------

// An Inspector for one object (or a .meta, node ''); unityLoadAllProps hands its answer to
// uinspDraw because of data-look.
const fpHostHtml = (path, node) =>
  `<div class="uall-host" data-look="inspector" data-uedit-path="${fpAttr(path)}" data-node="${fpAttr(node)}">` +
  `<div class="uinsp-loading"><span class="loading"></span> Reading every property…</div></div>`;

async function fpLoadObjects(host, path, reload) {
  const memo = filePropsMemo(path);
  const r = await gs.unityFileObjects(path);
  if (!host.isConnected) return;
  if (!r.ok) { host.innerHTML = `<div class="imgdiff-error">${escapeHtml(r.error)}</div>`; return; }
  const objects = r.data.objects || [];
  if (!objects.length) { host.innerHTML = uinspHelp('This file holds no objects.'); return; }
  host._objects = objects;
  // One object (a material, a ScriptableObject) has no hierarchy worth a window: just its inspector.
  const single = objects.length === 1;
  if (!host.querySelector('.uinsp-split') || host.querySelector('.uinsp-split').classList.contains('single') !== single) {
    host.innerHTML = `<div class="uinsp-split${single ? ' single' : ''}">` +
      (single ? '' : `<div class="uinsp-win uinsp-hierwin"><div class="uinsp-wintab"><span class="uinsp-tab"><span class="uinsp-tab-ico">☰</span>Hierarchy</span></div>` +
        `<div class="uinsp-hbar"><input type="search" class="uinsp-search fp-objs-filter" spellcheck="false" /><span class="fp-objs-count"></span></div>` +
        `<div class="uinsp-hrows" tabindex="0"></div></div>`) +
      `<div class="uinsp-win uinsp-inspwin"><div class="uinsp-wintab"><span class="uinsp-tab"><span class="uinsp-tab-ico">ⓘ</span>Inspector</span></div>` +
        `<div class="uinsp-insp"></div></div></div>`;
    const filter = host.querySelector('.fp-objs-filter');
    if (filter) {
      filter.value = memo.filter;
      filter.oninput = () => { memo.filter = filter.value; memo.limit = FP_ROWS; fpDrawObjects(host, path); };
      fpWireHierarchy(host, path);
    }
  }
  const filter = host.querySelector('.fp-objs-filter');
  if (filter) filter.placeholder = `Search ${objects.length.toLocaleString()} objects…`;
  if (memo.expanded == null) {
    // Unity opens a prefab on its root; a scene's roots start folded.
    const roots = objects.filter(o => o.inHierarchy && o.depth === 0);
    memo.expanded = new Set(roots.length <= 3 ? roots.map(o => o.id) : []);
  }
  if (!memo.selected || !objects.some(o => o.id === memo.selected)) memo.selected = objects[0].id;
  if (!single) fpDrawObjects(host, path);
  fpShowObject(host, path, reload);
}

// The rows a folded hierarchy shows: depth-first order, skipping what sits under a closed row.
function fpVisibleObjects(objects, expanded) {
  const out = [];
  let hideBelow = Infinity;
  objects.forEach((o, i) => {
    if (!o.inHierarchy) return;
    if (o.depth > hideBelow) return;
    hideBelow = Infinity;
    const next = objects[i + 1];
    const kids = !!(next && next.inHierarchy && next.depth > o.depth);
    out.push({ o, kids });
    if (kids && !expanded.has(o.id)) hideBelow = o.depth;
  });
  return out;
}

function fpDrawObjects(host, path) {
  const memo = filePropsMemo(path);
  const rows = host.querySelector('.uinsp-hrows');
  if (!rows) return;
  const objects = host._objects || [];
  const terms = memo.filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hay = (o) => (o.name + ' ' + o.kind + ' ' + o.comps.join(' ') + ' ' + o.parent).toLowerCase();
  const rowHtml = (o, kids, flat) => {
    const prefab = o.kind === 'Prefab instance';
    const open = memo.expanded.has(o.id);
    const where = flat && o.parent ? `<span class="uinsp-hpath">${escapeHtml(o.parent)}/</span>` : '';
    return `<div class="uinsp-hrow${o.id === memo.selected ? ' sel' : ''}${prefab ? ' prefab' : ''}" data-node="${fpAttr(o.id)}" style="--d:${flat ? 0 : Math.min(o.depth, 30)}"` +
      ` title="${fpAttr([o.kind, ...o.comps].filter((c, i, a) => c && a.indexOf(c) === i).join(' · '))}">` +
      `<span class="uinsp-harrow${kids ? (open ? ' open' : ' closed') : ''}"${kids ? ' data-harrow="1"' : ''}></span>` +
      (prefab ? '<span class="uinsp-hico prefab">⬢</span>' : o.inHierarchy ? SDU_CUBE : `<span class="uinsp-hico">${uinspIcon(o.kind)}</span>`) +
      `${where}<span class="uinsp-hname">${escapeHtml(o.name)}</span></div>`;
  };
  let list, html;
  if (terms.length) {
    list = objects.filter(o => { const h = hay(o); return terms.every(t => h.includes(t)); });
    html = list.slice(0, memo.limit).map(o => rowHtml(o, false, true)).join('');
  } else {
    const vis = fpVisibleObjects(objects, memo.expanded);
    const outside = objects.filter(o => !o.inHierarchy);
    list = vis.concat(outside.map(o => ({ o, kids: false })));
    const shown = list.slice(0, memo.limit);
    html = shown.map(({ o, kids }, i) =>
      (!o.inHierarchy && (i === 0 || shown[i - 1].o.inHierarchy) ? `<div class="uinsp-hsep">Not in the hierarchy</div>` : '') + rowHtml(o, kids, false)).join('');
  }
  rows.innerHTML = html +
    (list.length > memo.limit ? `<div class="uinsp-hmore"><button type="button" class="uinsp-btn" data-fp-more="1">Show ${Math.min(FP_ROWS, list.length - memo.limit)} more</button> of ${(list.length - memo.limit).toLocaleString()} left</div>` : '') +
    (!list.length ? `<div class="uinsp-hsep">No object matches the search.</div>` : '');
  const count = host.querySelector('.fp-objs-count');
  if (count) count.textContent = terms.length ? `${list.length.toLocaleString()} / ${objects.length.toLocaleString()}` : '';
}

function fpWireHierarchy(host, path) {
  const memo = filePropsMemo(path);
  const rows = host.querySelector('.uinsp-hrows');
  const toggle = (id, open) => {
    if (open == null ? !memo.expanded.has(id) : open) memo.expanded.add(id); else memo.expanded.delete(id);
    fpDrawObjects(host, path);
  };
  const select = (id) => {
    if (memo.selected === id) return;
    memo.selected = id;
    rows.querySelectorAll('.uinsp-hrow.sel').forEach(r => r.classList.remove('sel'));
    const row = rows.querySelector(`.uinsp-hrow[data-node="${CSS.escape(id)}"]`);
    if (row) { row.classList.add('sel'); row.scrollIntoView({ block: 'nearest' }); }
    fpShowObject(host, path, false);
  };
  rows.addEventListener('mousedown', (e) => {
    const more = e.target.closest('[data-fp-more]');
    if (more) { e.preventDefault(); memo.limit += FP_ROWS; fpDrawObjects(host, path); return; }
    const row = e.target.closest('.uinsp-hrow');
    if (!row) return;
    if (e.target.closest('[data-harrow]')) { e.preventDefault(); rows.focus(); toggle(row.dataset.node); return; }
    select(row.dataset.node);
  });
  rows.addEventListener('dblclick', (e) => {
    const row = e.target.closest('.uinsp-hrow');
    if (row && row.querySelector('[data-harrow]')) toggle(row.dataset.node);
  });
  // Unity's keys: ↑/↓ move, → opens (or steps in), ← closes (or steps out).
  rows.addEventListener('keydown', (e) => {
    const all = [...rows.querySelectorAll('.uinsp-hrow')];
    const i = all.findIndex(r => r.dataset.node === memo.selected);
    const cur = all[i];
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const next = all[Math.max(0, Math.min(all.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)))];
      if (next) select(next.dataset.node);
    } else if (e.key === 'ArrowRight' && cur) {
      e.preventDefault();
      if (cur.querySelector('.uinsp-harrow.closed')) toggle(cur.dataset.node, true);
      else if (cur.querySelector('.uinsp-harrow.open') && all[i + 1]) select(all[i + 1].dataset.node);
    } else if (e.key === 'ArrowLeft' && cur) {
      e.preventDefault();
      if (cur.querySelector('.uinsp-harrow.open')) { toggle(cur.dataset.node, false); return; }
      const d = Number(cur.style.getPropertyValue('--d'));
      for (let j = i - 1; j >= 0; j--) if (Number(all[j].style.getPropertyValue('--d')) < d) { select(all[j].dataset.node); break; }
    }
  });
}

// The Inspector half: the selected object's properties. `reload` re-reads the same object
// in place (the watcher); a different object gets a fresh host.
function fpShowObject(host, path, reload) {
  const memo = filePropsMemo(path);
  const insp = host.querySelector('.uinsp-insp');
  if (!insp) return;
  const cur = insp.querySelector('.uall-host');
  if (cur && cur.dataset.node === memo.selected) { if (reload) unityLoadAllProps(cur); return; }
  // A value being typed is saved before its object goes away, as Unity does on selection.
  const a = document.activeElement;
  if (a && insp.contains(a)) a.blur();
  insp.innerHTML = fpHostHtml(path, memo.selected);
  insp.scrollTop = 0;
  unityLoadAllProps(insp.firstChild);
}

// ---------- Unity: Inspector ----------

// What Unity's normal inspector does not show (⚙ Debug shows them). m_Enabled sits in the
// component's header, m_LocalRotation is edited as the Euler angles Unity shows.
const UINSP_HIDDEN = /^(m_ObjectHideFlags|m_CorrespondingSourceObject|m_PrefabInstance|m_PrefabAsset|m_PrefabParentObject|m_PrefabInternal|m_GameObject|m_EditorHideFlags|m_EditorClassIdentifier|m_Father|m_RootOrder|m_LocalEulerAnglesHint|m_Enabled|m_ConstrainProportionsScale)$/;
// Unity's 0/1 bools look like ints and enums; these names are bools wherever they turn up
// (m_CastShadows, also 0/1, is an enum and stays a number).
const UINSP_BOOLISH = /(^|\.)(m_)?(Is[A-Z]\w*|is[A-Z]\w*|Has[A-Z]\w*|Use[A-Z]\w*|use[A-Z]\w*|Enabled?|enabled|ReceiveShadows|Convex|Loop|loop|Mute|PlayOnAwake|BypassEffects|BypassListenerEffects|BypassReverbZones|AutoBake|RaycastTarget|PreserveAspect|FillCenter|Maskable|RichText|WordWrapping|AlphaIsTransparency|sRGBTexture|isReadable|enableMipMap|ApplyRootMotion)$/;

const uinspNum = (n) => {
  if (!isFinite(n)) return '0';
  if (Math.abs(n) < 1e-7) return '0';
  const s = String(Number(n.toPrecision(7)));
  return s === '-0' ? '0' : s;
};

// Unity's Quaternion.Euler (Z, then X, then Y) and back.
function uinspEulerToQuat(x, y, z) {
  const r = Math.PI / 360;
  const cx = Math.cos(x * r), sx = Math.sin(x * r), cy = Math.cos(y * r), sy = Math.sin(y * r), cz = Math.cos(z * r), sz = Math.sin(z * r);
  return {
    x: cy * sx * cz + sy * cx * sz,
    y: sy * cx * cz - cy * sx * sz,
    z: cy * cx * sz - sy * sx * cz,
    w: cy * cx * cz + sy * sx * sz,
  };
}
function uinspQuatToEuler(q) {
  const d = 180 / Math.PI;
  const sinx = Math.max(-1, Math.min(1, 2 * (q.w * q.x - q.y * q.z)));
  return {
    x: Math.asin(sinx) * d,
    y: Math.atan2(2 * (q.w * q.y + q.x * q.z), 1 - 2 * (q.x * q.x + q.y * q.y)) * d,
    z: Math.atan2(2 * (q.w * q.z + q.x * q.y), 1 - 2 * (q.x * q.x + q.z * q.z)) * d,
  };
}
const uinspParts = (v) => { const k = ueditKind(v, ''); return k && k.kind === 'vector' ? k.parts : null; };
const uinspObj = (parts) => Object.fromEntries(parts.map(([k, v]) => [k, Number(v)]));

// Flattened keys (`a.b[2].c`) back into Unity's tree of foldouts.
function uinspTree(props, strip) {
  const root = { kids: new Map() };
  for (const [key, value] of props) {
    const rel = strip && key.startsWith(strip) ? key.slice(strip.length) : key;
    const segs = rel.match(/\[\d+\]|[^.[\]]+/g) || [rel];
    let n = root, path = '';
    for (const s of segs) {
      path += (path && s[0] !== '[' ? '.' : '') + s;
      if (!n.kids.has(s)) n.kids.set(s, { name: s, index: s[0] === '[' ? Number(s.slice(1, -1)) : null, path, kids: new Map(), leaf: null });
      n = n.kids.get(s);
    }
    n.leaf = [key, value];
  }
  return root;
}

// One property's field, the way Unity's inspector draws its type.
function uinspField(ctx, doc, key, v) {
  const data = `data-doc="${fpAttr(doc)}" data-prop="${fpAttr(key)}" data-value="${fpAttr(v)}"`;
  if (/^\{fileID:/.test(v)) {
    return `<span class="uinsp-objf" title="References are shown, not changed here — there is no asset picker">` +
      `<span class="uinsp-objico">◎</span><span class="uinsp-objname">${prettyUnityValue(v, ctx.refs)}</span><span class="uinsp-objdot">⊙</span></span>`;
  }
  const can = !!unityEditAttrs(ctx.edit, doc, key, v);
  const dis = can ? '' : ' disabled title="Unity\'s own bookkeeping — not edited here"';
  const k = ueditKind(v, key) || { kind: 'text' };
  if ((UEDIT_BOOL.test(key) || UINSP_BOOLISH.test(key)) && (v === '0' || v === '1')) {
    return `<input type="checkbox" class="uinsp-in uinsp-check" ${data} data-kind="bool"${v === '1' ? ' checked' : ''}${dis}>`;
  }
  if (k.kind === 'vector') {
    const nums = k.parts.map(p => Number(p[1]));
    if (isColorParts(k.parts) && nums.slice(0, 3).every(n => n >= 0 && n <= 1) && !fileProps.debug) {
      const hex = '#' + k.parts.slice(0, 3).map(p => to255(p[1]).toString(16).padStart(2, '0')).join('');
      const a = k.parts[3] ? Number(k.parts[3][1]) : null;
      return `<span class="uinsp-color" data-group="1">` +
        `<span class="uinsp-swatchbox"><input type="color" class="uinsp-in uinsp-swatch" ${data} data-kind="color" value="${hex}"${dis}>` +
        (a != null ? `<span class="uinsp-abar"><span style="width:${Math.max(0, Math.min(1, a)) * 100}%"></span></span>` : '') + `</span>` +
        (a != null ? `<label class="uinsp-vl" data-scrub="1">A</label><input class="uinsp-in uinsp-num uinsp-alpha" ${data} data-kind="vector" data-part="a" value="${fpAttr(k.parts[3][1])}"${dis}>` : '') +
        `</span>`;
    }
    return `<span class="uinsp-vec" data-group="1">` + k.parts.map(([pk, pv]) =>
      `<span class="uinsp-vpart"><label class="uinsp-vl"${can ? ' data-scrub="1"' : ''}>${escapeHtml(pk.length === 1 ? pk.toUpperCase() : uinspNice(pk))}</label>` +
      `<input class="uinsp-in uinsp-num" ${data} data-kind="vector" data-part="${fpAttr(pk)}" value="${fpAttr(pv)}" spellcheck="false"${dis}></span>`).join('') + `</span>`;
  }
  if (k.kind === 'number') return `<input class="uinsp-in uinsp-num" ${data} data-kind="number" value="${fpAttr(v)}" spellcheck="false"${dis}>`;
  if (/\n/.test(v) || v.length > 80) return `<textarea class="uinsp-in uinsp-area" ${data} data-kind="text" rows="3" spellcheck="false"${dis}>${escapeHtml(v)}</textarea>`;
  return `<input class="uinsp-in" ${data} data-kind="text" value="${fpAttr(v)}" spellcheck="false"${dis}>`;
}

const uinspScrubbable = (ctx, doc, key, v) => {
  const k = ueditKind(v, key);
  return !!(k && k.kind === 'number' && !UINSP_BOOLISH.test(key) && unityEditAttrs(ctx.edit, doc, key, v));
};

// The rows under one tree node: leaves as fields, maps and lists as Unity's foldouts.
function uinspRows(ctx, doc, node, depth) {
  let html = '';
  for (const child of node.kids.values()) {
    let label = child.index != null ? `Element ${child.index}` : uinspNice(child.name);
    let n = child;
    // A list of one-key maps (a material's m_Floats[3]._Metallic) is labelled by the key.
    if (child.index != null && !child.leaf && child.kids.size === 1) {
      const only = [...child.kids.values()][0];
      if (only.index == null) { n = only; label = uinspNice(only.name); }
    }
    const search = (label + ' ' + n.path).toLowerCase();
    if (n.leaf) {
      const [key, v] = n.leaf;
      // Several files (ctx.leaf): the leaf holds a row index, drawn by uinspMultiField.
      const field = ctx.leaf ? ctx.leaf(key, v) : uinspField(ctx, doc, key, v);
      const scrub = ctx.leaf ? ctx.leafScrub(key, v) : uinspScrubbable(ctx, doc, key, v);
      html += uinspRow(escapeHtml(label), field, { depth, title: key, search, scrub });
    }
    if (n.kids.size) {
      const isList = [...n.kids.values()].every(k => k.index != null);
      const fk = `${doc}|${n.path}`;
      const open = ctx.memo.folds.has(fk) ? ctx.memo.folds.get(fk) : (!isList && depth < 2);
      const size = isList ? `<input class="uinsp-in uinsp-num" value="${n.kids.size}" disabled title="Elements are added and removed in Unity">` : '';
      html += `<details class="uinsp-fold" data-fold="${fpAttr(fk)}"${open ? ' open' : ''}>` +
        `<summary class="uinsp-row uinsp-foldrow" style="--d:${depth}" data-search="${fpAttr(search)}"><span class="uinsp-label" title="${fpAttr(n.path)}">${escapeHtml(label)}</span>` +
        `<span class="uinsp-val">${size}</span></summary>` + uinspRows(ctx, doc, n, depth + 1) + `</details>`;
    }
  }
  return html;
}

// Transform's three rows, as Unity draws them: Rotation is Euler angles — the hint Unity keeps
// beside the quaternion when there is one, else worked out from the quaternion.
function uinspTransformRows(ctx, c, map) {
  const doc = c.id;
  let html = '';
  const vec = (label, key) => map.has(key)
    ? uinspRow(label, uinspField(ctx, doc, key, map.get(key)), { title: key, search: (label + ' ' + key).toLowerCase() }) : '';
  html += vec('Position', 'm_LocalPosition');
  const q = map.get('m_LocalRotation'), hint = map.get('m_LocalEulerAnglesHint');
  const qp = q && uinspParts(q);
  if (qp) {
    const hp = hint && uinspParts(hint);
    const e = hp ? uinspObj(hp) : uinspQuatToEuler(uinspObj(qp));
    const can = !!unityEditAttrs(ctx.edit, doc, 'm_LocalRotation', q);
    const data = `data-doc="${fpAttr(doc)}" data-prop="m_LocalRotation" data-value="${fpAttr(q)}" data-hint="${fpAttr(hint || '')}"`;
    html += uinspRow('Rotation', `<span class="uinsp-vec" data-group="1">` + ['x', 'y', 'z'].map(a =>
      `<span class="uinsp-vpart"><label class="uinsp-vl"${can ? ' data-scrub="1"' : ''}>${a.toUpperCase()}</label>` +
      `<input class="uinsp-in uinsp-num" ${data} data-kind="rotation" data-part="${a}" value="${uinspNum(e[a])}" spellcheck="false"${can ? '' : ' disabled'}></span>`).join('') + `</span>`,
    { title: 'Euler angles — written as m_LocalRotation (and the hint Unity keeps beside it)', search: 'rotation m_localrotation' });
  }
  html += vec('Scale', 'm_LocalScale');
  return html;
}

function uinspCompHtml(ctx, c) {
  const debug = fileProps.debug;
  const strip = c.strip || '';
  const map = new Map(c.props);
  const script = map.has('m_Script');
  const name = escapeHtml(c.type === 'File' ? 'File' : uinspNice(c.type)) + (script ? ' <span class="uinsp-cdim">(Script)</span>' : '');
  const en = !debug && map.has('m_Enabled') && /^[01]$/.test(map.get('m_Enabled'))
    ? `<input type="checkbox" class="uinsp-in uinsp-check uinsp-cen" data-doc="${fpAttr(c.id)}" data-prop="m_Enabled" data-value="${fpAttr(map.get('m_Enabled'))}" data-kind="bool"` +
      `${map.get('m_Enabled') === '1' ? ' checked' : ''}${unityEditAttrs(ctx.edit, c.id, 'm_Enabled', map.get('m_Enabled')) ? '' : ' disabled'} title="Enabled">`
    : '';
  let body = '';
  if (!debug && /Transform$/.test(c.type) && map.has('m_LocalPosition')) {
    body += uinspTransformRows(ctx, c, map);
    const rest = c.props.filter(([k]) => !/^m_Local(Position|Rotation|Scale)$/.test(k) && !UINSP_HIDDEN.test(k));
    body += uinspRows(ctx, c.id, uinspTree(rest, strip), 0);
  } else {
    if (!debug && script) body += uinspRow('Script', uinspField(ctx, c.id, 'm_Script', map.get('m_Script')), { title: 'm_Script', cls: 'uinsp-script' });
    const props = debug ? c.props : c.props.filter(([k]) => k !== 'm_Script' && !UINSP_HIDDEN.test(strip && k.startsWith(strip) ? k.slice(strip.length) : k));
    body += debug
      ? props.map(([k, v]) => uinspRow(escapeHtml(strip && k.startsWith(strip) ? k.slice(strip.length) : k), uinspField(ctx, c.id, k, v),
          { title: k, search: k.toLowerCase(), scrub: uinspScrubbable(ctx, c.id, k, v) })).join('')
      : uinspRows(ctx, c.id, uinspTree(props, strip), 0);
  }
  if (c.total > c.props.length) {
    body += `<div class="uinsp-btnrow">…and ${(c.total - c.props.length).toLocaleString()} more <button type="button" class="uinsp-btn" data-uall-more="${c.total}">Show all ${c.total.toLocaleString()}</button></div>`;
  }
  if (!body) body = `<div class="uinsp-empty">No properties.</div>`;
  const ckey = 'c|' + c.type;
  return uinspComp(ckey, uinspIcon(c.type, script), name, body, { closed: ctx.memo.closed.has(ckey), head: en });
}

// A GameObject's header: active, name, static; tag and layer under it.
function uinspGoHeadHtml(ctx, go) {
  const map = new Map(go.props);
  const f = (key, cls, extra = '') => {
    if (!map.has(key)) return '';
    const v = map.get(key);
    const can = !!unityEditAttrs(ctx.edit, go.id, key, v);
    return `<input class="uinsp-in ${cls}" data-doc="${fpAttr(go.id)}" data-prop="${key}" data-value="${fpAttr(v)}" data-kind="${/Layer$/.test(key) ? 'number' : 'text'}" value="${fpAttr(v)}" spellcheck="false"${can ? '' : ' disabled'}${extra}>`;
  };
  const tick = (key, kind, checked, title) => map.has(key)
    ? `<input type="checkbox" class="uinsp-in uinsp-check" data-doc="${fpAttr(go.id)}" data-prop="${key}" data-value="${fpAttr(map.get(key))}" data-kind="${kind}"${checked ? ' checked' : ''} title="${fpAttr(title)}">`
    : '';
  const stat = map.get('m_StaticEditorFlags');
  return `<div class="uinsp-gohead"><div class="uinsp-gorow">` +
      `<span class="uinsp-goico">${SDU_CUBE}</span>` +
      tick('m_IsActive', 'bool', map.get('m_IsActive') === '1', 'Active') +
      f('m_Name', 'uinsp-goname') +
      (stat != null ? `<label class="uinsp-static-tick">Static ${tick('m_StaticEditorFlags', 'static', stat !== '0', 'Static (every static flag on or off)')}</label>` : '') +
    `</div><div class="uinsp-gorow2">` +
      (map.has('m_TagString') ? `<span class="uinsp-golab">Tag</span>${f('m_TagString', 'uinsp-gotag')}` : '') +
      (map.has('m_Layer') ? `<span class="uinsp-golab">Layer</span>${f('m_Layer', 'uinsp-golayer')}` : '') +
    `</div></div>`;
}

// unityLoadAllProps (26-unity-edit.js) hands a data-look="inspector" host's answer here.
function uinspDraw(host, data) {
  host._data = data;
  const path = host.dataset.ueditPath;
  const memo = filePropsMemo(path);
  const ctx = { memo, refs: { assetPaths: data.assetPaths || {}, objectNames: data.objectNames || {} }, edit: { path } };
  const comps = data.components || [];
  const go = comps.find(c => c.self && c.type === 'GameObject');
  let html = '';
  if (go) html += uinspGoHeadHtml(ctx, go);
  for (const c of comps) {
    if (c === go && !fileProps.debug) continue;
    html += uinspCompHtml(ctx, c);
  }
  const total = comps.reduce((n, c) => n + c.total, 0);
  const scroller = host.closest('.uinsp-insp');
  const top = scroller ? scroller.scrollTop : 0;
  host.innerHTML = (total > 12 ? `<div class="uinsp-pfilter"><input type="search" class="uinsp-search uall-filter" placeholder="Search properties…" spellcheck="false" /></div>` : '') + html;
  if (scroller) scroller.scrollTop = top;
  const filter = host.querySelector('.uall-filter');
  if (filter) {
    filter.value = memo.propFilter;
    filter.oninput = () => { memo.propFilter = filter.value; uinspFilter(host, filter.value); };
    if (memo.propFilter) uinspFilter(host, memo.propFilter);
  }
  host.querySelectorAll('[data-uall-more]').forEach(b => {
    b.onclick = (e) => {
      e.preventDefault();
      host.dataset.max = String(Math.max(Number(host.dataset.max) || 0, Number(b.dataset.uallMore)));
      b.disabled = true;
      unityLoadAllProps(host);
    };
  });
  if (typeof unityWireImagePreviews === 'function' && !host._previews) { unityWireImagePreviews(host); host._previews = true; }
}

// Narrow to the rows that match; a foldout stays when anything under it does, and is opened
// for the search without that being remembered as the user's choice.
function uinspFilter(host, text) {
  const terms = text.trim().toLowerCase().split(/\s+/).filter(Boolean);
  host._filtering = true;
  const match = (el) => terms.every(t => (el.dataset.search || '').includes(t));
  host.querySelectorAll('.uinsp-row[data-search]:not(.uinsp-foldrow)').forEach(r => { r.style.display = !terms.length || match(r) ? '' : 'none'; });
  [...host.querySelectorAll('details.uinsp-fold')].reverse().forEach(d => {
    const any = !terms.length || match(d.querySelector(':scope > summary')) ||
      [...d.querySelectorAll('.uinsp-row[data-search]:not(.uinsp-foldrow)')].some(r => r.style.display !== 'none');
    d.style.display = any ? '' : 'none';
    if (terms.length && any && !d.open) { d.open = true; d.dataset.searchOpened = '1'; }
    if (!terms.length && d.dataset.searchOpened) { d.open = false; delete d.dataset.searchOpened; }
  });
  host.querySelectorAll('details.uinsp-comp').forEach(c => {
    const any = !terms.length || [...c.querySelectorAll('.uinsp-row[data-search]')].some(r => r.style.display !== 'none' && !r.closest('details[style*="none"]'));
    c.style.display = any ? '' : 'none';
  });
  setTimeout(() => { host._filtering = false; }, 0);
}

// ---------- Unity: editing a field ----------

// The new serialized value for `field`, or undefined when what is typed is not valid.
function uinspBuild(field) {
  const { kind, value } = field.dataset;
  if (kind === 'bool') return field.checked ? '1' : '0';
  if (kind === 'static') return field.checked ? '4294967295' : '0';
  if (kind === 'number') { const v = field.value.trim(); return UEDIT_NUM.test(v) ? v : undefined; }
  if (kind === 'text') {
    const v = field.value;
    if (/^\{/.test(value) && !/^\{.*\}$/.test(v.trim())) return undefined;   // a flow map stays one
    return v;
  }
  if (kind === 'vector' || kind === 'color') {
    const parts = uinspParts(value);
    if (!parts) return undefined;
    const group = field.closest('[data-group]');
    const out = new Map(parts);
    if (kind === 'color') {
      const hex = field.value.slice(1);
      ['r', 'g', 'b'].forEach((c, i) => out.set(c, from255(parseInt(hex.slice(i * 2, i * 2 + 2), 16))));
    }
    for (const inp of group.querySelectorAll('[data-part]')) {
      const v = inp.value.trim();
      if (!UEDIT_NUM.test(v)) { inp.classList.add('bad'); return undefined; }
      out.set(inp.dataset.part, v);
    }
    return `{${[...out].map(([k, v]) => `${k}: ${v}`).join(', ')}}`;
  }
  return undefined;
}

async function uinspCommitOne(field) {
  if (field._saving) return;
  const host = field.closest('.uall-host');
  if (!host) return;
  const path = host.dataset.ueditPath;
  const group = field.closest('[data-group]') || field;
  const inputs = group === field ? [field] : [...group.querySelectorAll('.uinsp-in[data-prop]')];
  inputs.forEach(i => i.classList.remove('bad'));
  const { doc, prop, kind } = field.dataset;
  const expect = field.dataset.value;
  let edits, value;
  if (kind === 'rotation') {
    const e = {};
    for (const inp of inputs) {
      const v = inp.value.trim();
      if (!UEDIT_NUM.test(v)) { inp.classList.add('bad'); inp.focus(); return; }
      e[inp.dataset.part] = Number(v);
    }
    const q = uinspEulerToQuat(e.x, e.y, e.z);
    // The stored quaternion keeps its own sign convention; flip ours to match it.
    const old = uinspParts(expect);
    const o = old ? uinspObj(old) : null;
    if (o && (o.x * q.x + o.y * q.y + o.z * q.z + o.w * q.w) < 0) Object.keys(q).forEach(k => { q[k] = -q[k]; });
    value = `{x: ${uinspNum(q.x)}, y: ${uinspNum(q.y)}, z: ${uinspNum(q.z)}, w: ${uinspNum(q.w)}}`;
    edits = [{ doc, prop, value, expect }];
    const hint = field.dataset.hint;
    if (hint) edits.push({ doc, prop: 'm_LocalEulerAnglesHint', value: `{x: ${uinspNum(e.x)}, y: ${uinspNum(e.y)}, z: ${uinspNum(e.z)}}`, expect: hint });
    if (inputs.every(i => i.value === i.defaultValue)) return;
  } else {
    value = uinspBuild(field);
    if (value === undefined) { field.classList.add('bad'); showToast(`"${field.value}" is not a valid value here`, 'error', 3000); return; }
    if (value === expect) return;
    edits = [{ doc, prop, value, expect }];
  }
  // What was sent: a sibling field typed into while this saves is not part of it, and must
  // stay dirty so that its own blur saves it.
  const sent = inputs.map(i => (i.type === 'checkbox' ? i.checked : i.value));
  const restore = () => inputs.forEach((i, n) => {
    if (i.type === 'checkbox') i.checked = i.defaultChecked;
    else if (i.value === sent[n]) i.value = i.defaultValue;
  });
  inputs.forEach(i => { i._saving = true; i.classList.add('uedit-saving'); });
  let ok = false;
  try {
    const [f] = await ueditWrite([{ path, edits }]);
    const bad = !f || f.error ? (f && f.error) || 'Not written' : (f.results || []).find(x => !x.ok);
    if (bad) throw new Error(typeof bad === 'string' ? bad : bad.error || 'Not written');
    ok = true;
    inputs.forEach((i, n) => {
      i.dataset.value = value;
      if (kind === 'rotation' && edits[1]) i.dataset.hint = edits[1].value;
      if (i.type === 'checkbox') i.defaultChecked = sent[n]; else i.defaultValue = sent[n];
    });
    const bar = group.querySelector && group.querySelector('.uinsp-abar > span');
    if (bar) { const a = uinspParts(value).find(p => p[0] === 'a'); if (a) bar.style.width = `${Math.max(0, Math.min(1, Number(a[1]))) * 100}%`; }
    const row = field.closest('.uinsp-row, .uinsp-gohead, .uinsp-chead');
    if (row) { row.classList.remove('uedit-saved'); void row.offsetWidth; row.classList.add('uedit-saved'); }
  } catch (err) {
    restore();
    showToast(err.message || String(err), 'error', 7000);
  } finally {
    inputs.forEach(i => { i._saving = false; i.classList.remove('uedit-saving'); });
  }
  // A sibling left while this one was saving (its blur found it busy): save it now.
  const pending = ok && inputs.find(i => i.isConnected && uinspDirty(i) && document.activeElement !== i);
  if (pending) uinspCommitOne(pending);
}

const uinspDirty = (i) => (i.type === 'checkbox' ? i.checked !== i.defaultChecked : i.value !== i.defaultValue);

// Delegated once per panel: every inspector host in it (objects, the .meta) is redrawn often.
function uinspWire(root) {
  const isField = (el) => el && el.matches &&
    ((el.matches('.uinsp-in[data-prop]') && el.closest('.uall-host')) || (el.matches('.uinsp-in[data-mrow]') && el.closest('.fp-multi-host')));
  const uinspCommit = (f) => (f.dataset.mrow != null ? uinspMultiCommit(f) : uinspCommitOne(f));
  root.addEventListener('toggle', (e) => {
    const det = e.target;
    const host = det.closest && det.closest('.uall-host[data-look], .fp-multi-host');
    if (!host || host._filtering || det.dataset.searchOpened) return;
    const memo = filePropsMemo(host.dataset.memo || host.dataset.ueditPath);
    if (det.classList.contains('uinsp-fold')) memo.folds.set(det.dataset.fold, det.open);
    else if (det.classList.contains('uinsp-comp')) { if (det.open) memo.closed.delete(det.dataset.ckey); else memo.closed.add(det.dataset.ckey); }
  }, true);
  // A field being typed in counts as an open editor: the watcher must not redraw under it.
  root.addEventListener('focusin', (e) => { if (isField(e.target)) e.target.classList.add('uedit-open'); });
  root.addEventListener('focusout', (e) => {
    const f = e.target;
    if (!isField(f)) return;
    // Leaving a field saves it, as in Unity — moving between X/Y/Z of one vector does too.
    if (f.type !== 'checkbox' && f.type !== 'color' && uinspDirty(f)) uinspCommit(f).finally(() => f.classList.remove('uedit-open'));
    else f.classList.remove('uedit-open');
  });
  root.addEventListener('change', (e) => {
    const f = e.target;
    if (!isField(f)) return;
    if (f.type === 'checkbox' || f.type === 'color') uinspCommit(f);
  });
  root.addEventListener('keydown', (e) => {
    const f = e.target;
    if (!isField(f) || f.type === 'checkbox') return;
    if (e.key === 'Enter' && !(f.tagName === 'TEXTAREA' && e.shiftKey)) { e.preventDefault(); f.blur(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); f.value = f.defaultValue; f.classList.remove('bad'); f.blur(); }
  });
  // Drag a number's label to change it, as Unity does; one write when the mouse is let go.
  root.addEventListener('mousedown', (e) => {
    const lab = e.target.closest('[data-scrub]');
    if (!lab || e.button !== 0) return;
    const field = lab.classList.contains('uinsp-vl') ? lab.nextElementSibling : lab.parentElement.querySelector('.uinsp-val .uinsp-num');
    if (!field || field.disabled || !isField(field) || field.value.trim() === '') return;   // a mixed value has no start
    const start = Number(field.value.trim());
    if (!isFinite(start)) return;
    e.preventDefault();
    const isInt = /^-?\d+$/.test(field.value.trim()) && field.dataset.kind !== 'rotation';
    // Unity's drag sensitivity: faster for larger values, Shift ×4, Alt ×¼.
    const base = isInt ? Math.max(1, Math.sqrt(Math.abs(start)) * 0.03) : Math.max(1, Math.sqrt(Math.abs(start))) * 0.03;
    const x0 = e.clientX;
    let moved = false;
    field.classList.add('uedit-open');
    document.body.classList.add('uinsp-scrubbing');
    const move = (ev) => {
      const dx = ev.clientX - x0;
      if (!moved && Math.abs(dx) < 2) return;
      moved = true;
      const k = ev.shiftKey ? 4 : ev.altKey ? 0.25 : 1;
      const v = start + dx * base * k;
      field.value = isInt ? String(Math.round(v)) : uinspNum(Math.round(v * 1000) / 1000);
    };
    const up = () => {
      window.removeEventListener('mousemove', move);
      document.body.classList.remove('uinsp-scrubbing');
      if (moved && uinspDirty(field)) uinspCommit(field).finally(() => field.classList.remove('uedit-open'));
      else field.classList.remove('uedit-open');
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up, { once: true });
  });
}

// ---------- Several files: Unity's multi-object editing ----------
// With ⚙ Properties on and several files selected, 26-unity-edit.js updateMultiInspector
// hands the pane here. Files of one type get their shared Unity properties (unity:multiProps →
// lib/unity-edit.js multiAllProps: only what every file has, a value that differs shown as —,
// an edit written to every file, a vector's untouched components kept per file); textures get
// the import form for all of them. Mixed types get Unity's "Narrow the Selection". The file's
// own switches (read-only, LFS, line endings…) work across any selection, mixed ones shown
// as an indeterminate tick.

const FP_MULTI_MAX = 200;
const _fpMulti = { seq: 0, last: null };

// What "the same type" means here: a texture (the image or its .meta), a .meta of one kind of
// asset (their importers match), or one file extension.
function fpKindOf(path) {
  if (isImagePath(path) || (/\.meta$/i.test(path) && isImagePath(path.slice(0, -5)))) return 'texture';
  const ext = fileExt(path);
  if (ext === 'meta') return 'meta:' + fileExt(path.slice(0, -5));
  return 'ext:' + ext;
}
function fpKindLabel(kind, sample) {
  if (kind === 'texture') return 'Texture';
  if (kind.startsWith('meta:')) return `${uinspAssetKind(sample.slice(0, -5))[1]} — .meta`;
  return uinspAssetKind(sample)[1];
}
const fpSideOf = (path) => (typeof multiSelectedPaths === 'function' ? multiSelectedPaths().get(path) === 'staged' : false);
const fpTally = (vals) => {
  const m = new Map();
  vals.forEach(v => m.set(v, (m.get(v) || 0) + 1));
  return [...m].map(([v, n]) => `${n} × ${escapeHtml(v)}`).join(' · ');
};
// A tick for several files: on, off, or indeterminate (fpMixedTicks) when they differ.
function fpTri(prop, vals, { disabled, why } = {}) {
  const on = vals.length > 0 && vals.every(Boolean), off = vals.every(v => !v);
  return `<input type="checkbox" class="uinsp-check" data-fprop="${prop}"${on ? ' checked' : ''}${!on && !off ? ' data-mixed="1"' : ''}` +
    `${disabled ? ' disabled' : ''}${why ? ` title="${fpAttr(why)}"` : ''}>`;
}
const fpMixedTicks = (root) => root.querySelectorAll('input[type=checkbox][data-mixed]').forEach(c => { c.indeterminate = true; });

function fpMultiFileSectionsHtml(ps, paths) {
  const memo = filePropsMemo('multi');
  const ro = (html) => `<span class="uinsp-static">${html}</span>`;
  const onDisk = ps.filter(p => p.exists && !p.isDir);
  const inIndex = ps.length > 0 && ps.every(p => p.index);
  const plainIndex = inIndex && ps.every(p => !p.index.symlink && !p.index.gitlink);
  const notTracked = 'Every selected file must be tracked — stage new files first';
  const file = uinspComp('fp|file', '▤', `File <span class="uinsp-cdim">${ps.length} files</span>`,
    uinspRow('Files', ro(`${ps.length}${paths.length > ps.length ? ` <span class="fp-warn">(${paths.length - ps.length} could not be read)</span>` : ''}`)) +
    uinspRow('Total size', ro(`${formatBytes(onDisk.reduce((n, p) => n + (p.size || 0), 0))}`)) +
    uinspRow('Read-only', fpTri('readOnly', ps.map(p => p.readOnly), { disabled: onDisk.length !== ps.length,
      why: onDisk.length !== ps.length ? 'Some selected paths are not files on disk' : 'The file system\'s read-only flag, for every selected file' })) +
    uinspRow('Executable', fpTri('executable', ps.map(p => !!(p.index && p.index.executable)), { disabled: !plainIndex,
      why: plainIndex ? 'The mode git records (100755) — changing it stages a mode change in every file' : notTracked })),
    { closed: memo.closed.has('fp|file') });

  let content = '';
  const texts = ps.filter(p => p.text);
  if (texts.length) {
    const enc = (t) => (t.binary ? 'Binary' : t.bom ? FP_BOM[t.bom] : 'UTF-8 / ASCII');
    const textOk = texts.length === ps.length && texts.every(p => !p.text.binary && !p.text.wide && p.text.editable && !p.lfsPointer);
    const why = textOk ? '' : 'Only when every selected file is UTF-8/ASCII text on disk (not binary, not an LFS pointer)';
    const eols = texts.filter(p => !p.text.binary && !p.text.wide).map(p => p.text.eol);
    const same = eols.length && new Set(eols).size === 1 ? eols[0] : null;
    const eolSel = textOk && eols.some(e => e !== 'none')
      ? `<select class="uinsp-pop" data-fprop="eol">` +
          (same === 'lf' || same === 'crlf' ? '' : `<option value="" selected disabled>${same ? FP_EOL[same] : '— (mixed)'}</option>`) +
          ['lf', 'crlf'].map(k => `<option value="${k}"${same === k ? ' selected' : ''}>${same === k ? FP_EOL[k] : 'Convert all to ' + FP_EOL[k]}</option>`).join('') +
        `</select>`
      : '';
    content = uinspComp('fp|content', '¶', 'Content',
      uinspRow('Encoding', ro(fpTally(texts.map(p => enc(p.text))))) +
      (eols.length ? uinspRow('Byte-order mark', fpTri('bom', ps.map(p => !!(p.text && p.text.bom === 'utf8')), { disabled: !textOk, why: why || 'A UTF-8 BOM (EF BB BF) at the start of every selected file' })) : '') +
      (eols.length ? uinspRow('Line endings', eolSel + (same && eolSel ? '' : ` <span class="fp-dim">${fpTally(eols.map(e => FP_EOL[e] || e))}</span>`), { title: why }) : ''),
      { closed: memo.closed.has('fp|content') });
  }

  const lfsOk = ps.every(p => p.lfsInstalled || p.lfs);
  const git = uinspComp('fp|git', '⎇', 'Git',
    uinspRow('Status', ro(fpTally(ps.map(p => fpStatusOf(p.path, fpSideOf(p.path)) || 'unchanged')))) +
    uinspRow('Stored in Git LFS', fpTri('lfs', ps.map(p => p.lfs), { disabled: !lfsOk,
      why: lfsOk ? 'Adds (or removes) a line per file in the root .gitattributes' : 'Git LFS is not installed (git lfs install)' })) +
    uinspRow('Assume unchanged', fpTri('assumeUnchanged', ps.map(p => p.assumeUnchanged), { disabled: !inIndex,
      why: inIndex ? 'git stops checking these files for changes — they leave the Changes list' : notTracked })) +
    uinspRow('Skip worktree', fpTri('skipWorktree', ps.map(p => p.skipWorktree), { disabled: !inIndex,
      why: inIndex ? 'git keeps its own copies and ignores yours, even on pull — they leave the Changes list' : notTracked })) +
    `<div class="uinsp-btnrow"><button type="button" class="uinsp-btn" data-fp-hidden="1">Files hidden from Changes…</button></div>`,
    { closed: memo.closed.has('fp|git') });
  return file + content + git;
}

const fpMultiHostHtml = (paths, memoKey) =>
  `<div class="fp-multi-host" data-memo="${fpAttr('multi:' + memoKey)}" data-paths="${fpAttr(JSON.stringify(paths))}">` +
  `<div class="uinsp-loading"><span class="loading"></span> Reading ${paths.length} files…</div></div>`;

// The .meta files of the selection, folded behind a header (loaded when opened).
function fpMultiMetaFold(metas, title, kind, defaultOpen) {
  const memo = filePropsMemo('multi');
  const open = memo.metaOpen == null ? defaultOpen : memo.metaOpen;
  return `<details class="uinsp-comp fp-mmeta"${open ? ' open' : ''}><summary class="uinsp-chead"><span class="uinsp-farrow"></span><span class="uinsp-cico">⚙</span>` +
    `<span class="uinsp-cname">${title} <span class="uinsp-cdim">${metas.length} .meta files</span></span></summary>` +
    fpMultiHostHtml(metas, 'meta-of:' + kind) + `</details>`;
}

function fpMultiUnityHtml(list, kinds, ps) {
  if (kinds.size > 1) {
    return uinspComp('fp|narrow', '☰', 'Narrow the Selection',
      uinspHelp('Properties are edited together for files of one type, as in Unity. Narrow the selection to one type:') +
      [...kinds].map(([k, paths]) => uinspRow(`${escapeHtml(uinspAssetKind(k === 'texture' ? 'x.png' : paths[0])[0])} ${escapeHtml(fpKindLabel(k, paths[0]))}`,
        `<button type="button" class="uinsp-btn" data-narrow="${fpAttr(k)}">${paths.length} file${paths.length === 1 ? '' : 's'}</button>`)).join(''),
      { cls: 'fp-narrow' });
  }
  const kind = [...kinds.keys()][0];
  const metaOf = (p) => (/\.meta$/i.test(p) ? p : null) || ((ps.find(x => x.path === p) || {}).unity || {}).metaPath || null;
  if (kind === 'texture') {
    const texs = [...new Set(list.map(p => (/\.meta$/i.test(p) ? p.slice(0, -5) : p)))];
    const memo = filePropsMemo('multi');
    const metas = list.map(metaOf).filter(Boolean);
    return uinspComp('fp|import', '▨', `Import Settings <span class="uinsp-cdim">${texs.length} textures</span>`,
      `<div class="fp-tex-host" data-texs="${fpAttr(JSON.stringify(texs))}"></div>`, { closed: memo.closed.has('fp|import'), cls: 'fp-import' }) +
      (metas.length === list.length ? fpMultiMetaFold([...new Set(metas)], 'All import properties', kind, false) : '');
  }
  if (kind.startsWith('meta:') || SMART_UNITY_EXT.has(kind.slice(4))) return fpMultiHostHtml(list, kind);
  // Scripts, models, audio…: what Unity shows for them is their importer — the .meta.
  const metas = list.map(metaOf);
  return metas.every(Boolean) ? fpMultiMetaFold(metas, 'Import Settings', kind, true) : '';
}

function fpMultiToolbarHtml(list) {
  return `<div class="uinsp-toolbar"><span class="uinsp-tab"><span class="uinsp-tab-ico">ⓘ</span>Properties</span>` +
    `<span class="uinsp-hint" title="Every edit here is written to every selected file's working-tree copy.">✎ ${list.length} files · working tree</span>` +
    `<span class="uinsp-tools">` +
      `<button type="button" class="uinsp-btn${fileProps.debug ? ' on' : ''}" data-fp-act="debug" title="Unity's Debug inspector: also show what the normal inspector hides, under serialized names">Debug</button>` +
      `<button type="button" class="uinsp-btn" data-fp-act="open">${escapeHtml(editorMenuLabel('Open in'))}</button>` +
      `<button type="button" class="uinsp-btn" data-fp-act="diff">◆ Diff</button>` +
    `</span></div>`;
}

function fpMultiHeadHtml(list, kinds, total) {
  const one = kinds.size === 1 ? [...kinds][0] : null;
  const ico = one ? uinspAssetKind(one[0] === 'texture' ? 'x.png' : one[1][0])[0] : '▤';
  const what = one ? fpKindLabel(one[0], one[1][0]) : 'mixed types';
  return `<div class="uinsp-assethead"><span class="uinsp-bigico uinsp-multiico">${ico}</span><span class="uinsp-atext">` +
    `<span class="uinsp-aname">${list.length} ${escapeHtml(what)}${one ? ' files' : ''}</span>` +
    `<span class="uinsp-asub">${escapeHtml(list.slice(0, 6).map(p => p.split('/').pop()).join(', '))}${list.length > 6 ? ` and ${list.length - 6} more` : ''}` +
    `${total > list.length ? ` · <span class="fp-warn">only the first ${list.length} of ${total} are shown</span>` : ''}</span></span></div>`;
}

// Draw (or, in place, refresh) the Properties of several files.
async function renderMultiFileProps(paths, inPlace) {
  const box = document.getElementById('diff-content');
  const seq = ++_fpMulti.seq;
  const list = paths.slice(0, FP_MULTI_MAX);
  // Ctrl/Shift-clicking through a list redraws per click: only the selection the clicks
  // settle on is read. (Every git call shares one queue with diff/status/discard.)
  if (!inPlace) {
    if (!box.querySelector('.fprops-multi')) box.innerHTML = `<div class="uinsp fprops"><div class="uinsp-loading"><span class="loading"></span> Reading ${list.length} files…</div></div>`;
    await new Promise(r => setTimeout(r, 150));
    if (seq !== _fpMulti.seq) return;
  }
  // One batched call for the lot (file:propertiesMany), never one file:properties per file.
  const r = await gs.filePropertiesMany(list);
  if (seq !== _fpMulti.seq || !fileProps.on || state.diffRenderedKey !== 'unity-multi') return;
  if (!r.ok) { box.innerHTML = `<div class="uinsp fprops">${uinspHelp(escapeHtml(r.error || 'Could not read the files'))}</div>`; return; }
  const rs = r.data.map(d => (d.error ? { ok: false } : { ok: true, data: d }));
  if (inPlace && typeof unityEditBusy === 'function' && unityEditBusy()) {
    if (typeof scheduleWatchRefresh === 'function') scheduleWatchRefresh({ worktree: true });
    return;
  }
  _fpMulti.last = list;
  const ps = rs.filter(r => r.ok).map(r => r.data);
  const kinds = new Map();
  for (const p of list) { const k = fpKindOf(p); if (!kinds.has(k)) kinds.set(k, []); kinds.get(k).push(p); }
  const sig = list.join('\n');
  const root = box.querySelector('.fprops-multi');
  if (inPlace && root && root.dataset.sig === sig) {
    root.querySelector('.fp-file').innerHTML = fpMultiFileSectionsHtml(ps, list);
    fpMixedTicks(root);
    root.querySelectorAll('.fp-multi-host').forEach(h => { if (h._data) fpLoadMulti(h); });
    const tex = root.querySelector('.fp-tex-host');
    if (tex && tex.firstChild) mountTextureEditor(tex, JSON.parse(tex.dataset.texs));
    return;
  }
  box.innerHTML = `<div class="uinsp fprops fprops-multi" data-sig="${fpAttr(sig)}">` +
    `<div class="fp-head-host">${fpMultiToolbarHtml(list)}</div>` +
    `<div class="uinsp-filewin">${fpMultiHeadHtml(list, kinds, paths.length)}${fpMultiUnityHtml(list, kinds, ps)}` +
    `<div class="fp-file">${fpMultiFileSectionsHtml(ps, list)}</div></div></div>`;
  fpMultiWire(box.querySelector('.fprops-multi'), list);
}

function fpMultiWire(root, list) {
  const memo = filePropsMemo('multi');
  fpMixedTicks(root);
  const fillTex = () => {
    const tex = root.querySelector('.fp-tex-host');
    if (tex && tex.closest('details').open && !tex.firstChild) mountTextureEditor(tex, JSON.parse(tex.dataset.texs));
  };
  root.addEventListener('change', (e) => {
    const el = e.target.closest('[data-fprop]');
    if (el) fpSetMany(list, el.dataset.fprop, el.type === 'checkbox' ? el.checked : el.value);
  });
  root.addEventListener('click', (e) => {
    if (e.target.closest('[data-fp-hidden]')) { e.preventDefault(); showHiddenFilesDialog(); return; }
    const nar = e.target.closest('[data-narrow]');
    if (nar) { e.preventDefault(); fpNarrow(nar.dataset.narrow); return; }
    const act = e.target.closest('[data-fp-act]');
    if (!act) return;
    e.preventDefault();
    const a = act.dataset.fpAct;
    if (a === 'diff') toggleFileProps(false);
    else if (a === 'open') openPathsInEditor(list);
    else if (a === 'debug') {
      fileProps.debug = !fileProps.debug;
      act.classList.toggle('on', fileProps.debug);
      root.querySelectorAll('.fp-multi-host').forEach(h => { if (h._data) uinspMultiDraw(h, h._data); });
    }
  });
  root.addEventListener('toggle', (e) => {
    const det = e.target;
    if (!det.classList) return;
    if (det.classList.contains('fp-mmeta')) {
      memo.metaOpen = det.open;
      const h = det.querySelector('.fp-multi-host');
      if (det.open && h && !h._data) fpLoadMulti(h);
      return;
    }
    if (!det.classList.contains('uinsp-comp') || !det.dataset.ckey || !det.dataset.ckey.startsWith('fp|')) return;
    if (det.open) memo.closed.delete(det.dataset.ckey); else memo.closed.add(det.dataset.ckey);
    if (det.classList.contains('fp-import')) fillTex();
  }, true);
  uinspWire(root);
  root.querySelectorAll('.fp-multi-host').forEach(h => { const d = h.closest('details'); if (!d || d.open) fpLoadMulti(h); });
  fillTex();
}

// Unity's "Narrow the Selection": keep only the files of one type.
function fpNarrow(kind) {
  const keep = new Set((_fpMulti.last || []).filter(p => fpKindOf(p) === kind));
  state.multiSelected = new Set([...state.multiSelected].filter(k => keep.has(k.slice(k.indexOf(':') + 1))));
  if (typeof renderChanges === 'function') renderChanges();
  if (typeof updateSelectionBar === 'function') updateSelectionBar();
}

const FP_LABEL_MANY = { readOnly: 'read-only flag', executable: 'executable bit', bom: 'byte-order mark', eol: 'line endings',
  lfs: 'LFS storage', assumeUnchanged: 'assume-unchanged', skipWorktree: 'skip-worktree' };

// One of the file's own switches, set in every selected file.
async function fpSetMany(paths, prop, value) {
  const n = paths.length;
  const redraw = () => renderMultiFileProps(_fpMulti.last || paths, true);
  if ((prop === 'assumeUnchanged' || prop === 'skipWorktree') && value) {
    const ok = await modal.confirm({
      title: prop === 'assumeUnchanged' ? 'Assume unchanged?' : 'Skip worktree?',
      message: `${n} files will disappear from Changes and git status, and ${prop === 'skipWorktree'
        ? 'git will keep its own copies even when you pull — your edits stay local'
        : 'git will stop looking at them, so changes you make will not be committed'}. ` +
        'To bring them back: Properties → "Files hidden from Changes…", or the command palette.',
      confirmText: `Hide ${n} files`,
    });
    if (!ok) { redraw(); return; }
  }
  if (prop === 'lfs') {
    const ok = await modal.confirm({
      title: value ? `Store ${n} files in Git LFS?` : `Take ${n} files out of Git LFS?`,
      message: value
        ? `A line per file is added to the root .gitattributes, so their content is stored in Git LFS from the next commit. Older commits are not changed.`
        : `A line per file is added to the root .gitattributes, so from the next commit they are stored as ordinary git files. Older commits keep their LFS objects.`,
      confirmText: value ? 'Store in LFS' : 'Store in plain git',
    });
    if (!ok) { redraw(); return; }
  }
  const fails = [];
  let note = null;
  try {
    await withLoading(`Changing the ${FP_LABEL_MANY[prop] || prop} of ${n} files`, async () => {
      for (const p of paths) {
        const r = await gs.fileSetProperty(p, prop, value);
        if (!r.ok) fails.push(`${p.split('/').pop()}: ${r.error}`);
        else if (r.data && r.data.note) note = r.data.note;
      }
    }, { local: true });
  } catch (e) { fails.push(e.message || String(e)); }
  if (fails.length) showToast(`${n - fails.length} changed; ${fails.length} not — ${fails[0]}`, 'error', 9000);
  else showToast(note && n === 1 ? note : `${FP_LABEL_MANY[prop] || prop} changed in ${n} files`, 'success', 2500);
  await redraw();
  if (typeof refreshStatus === 'function') refreshStatus();
}

async function fpLoadMulti(host) {
  if (host.dataset.loading) return;
  host.dataset.loading = '1';
  let r;
  try { r = await gs.unityMultiProps(JSON.parse(host.dataset.paths)); } finally { delete host.dataset.loading; }
  if (!host.isConnected) return;
  if (host.querySelector('.uedit-open, .uedit-saving')) return;   // a value being typed wins
  if (!r.ok) { host.innerHTML = uinspHelp(escapeHtml(r.error || 'Could not read the files')); return; }
  uinspMultiDraw(host, r.data);
}

const uinspEulerOf = (q, hint) => {
  const hp = hint && uinspParts(hint);
  if (hp) return uinspObj(hp);
  const qp = uinspParts(q);
  return qp ? uinspQuatToEuler(uinspObj(qp)) : null;
};

// One shared property's field across several files: the common value, or empty with "—"
// where they differ (per component, for a vector), as Unity's multi-object editing shows it.
function uinspMultiField(ctx, rows, i, cls = '') {
  const row = rows[i];
  const ents = row.entries;
  const vals = ents.map(e => e.value);
  const mixed = new Set(vals).size > 1;
  const v = vals[0];
  const data = `data-mrow="${i}"`;
  const canAll = ents.every(e => unityEditAttrs({ path: e.path }, e.doc, e.prop, e.value));
  const ro = ' disabled title="Not edited here (Unity\'s own bookkeeping, or the files disagree on its shape)"';
  const part = (key, label, value, kind, can) =>
    `<span class="uinsp-vpart"><label class="uinsp-vl"${can ? ' data-scrub="1"' : ''}>${escapeHtml(label)}</label>` +
    `<input class="uinsp-in uinsp-num" ${data} data-kind="${kind}" data-part="${fpAttr(key)}" value="${fpAttr(value)}"${value === '' ? ' placeholder="—"' : ''} spellcheck="false"${can ? '' : ro}></span>`;
  if (row.rot) {
    const eul = ents.map((e, k) => uinspEulerOf(e.value, row.hints && row.hints[k] ? row.hints[k].value : null));
    if (eul.some(x => !x)) return `<span class="uinsp-static">—</span>`;
    return `<span class="uinsp-vec" data-group="1">` + ['x', 'y', 'z'].map(a => {
      const s = new Set(eul.map(x => uinspNum(x[a])));
      return part(a, a.toUpperCase(), s.size === 1 ? [...s][0] : '', 'rotation', canAll);
    }).join('') + `</span>`;
  }
  if (vals.some(x => /^\{fileID:/.test(x))) {
    return `<span class="uinsp-objf" title="References are shown, not changed here — there is no asset picker">` +
      `<span class="uinsp-objico">◎</span><span class="uinsp-objname">${mixed ? '<span class="sdiff-absent">—</span>' : prettyUnityValue(v, ctx.refs)}</span><span class="uinsp-objdot">⊙</span></span>`;
  }
  const kinds = ents.map(e => ueditKind(e.value, e.prop));
  const k = kinds[0] || { kind: 'text' };
  const shape = (x) => (x ? (x.kind === 'vector' ? 'v:' + x.parts.map(p => p[0]).join(',') : x.kind) : 'none');
  const same = kinds.every(x => shape(x) === shape(k));
  const can = same && canAll;
  const dis = can ? '' : ro;
  if ((UEDIT_BOOL.test(row.prop) || UINSP_BOOLISH.test(row.prop)) && vals.every(x => x === '0' || x === '1')) {
    return `<input type="checkbox" class="uinsp-in uinsp-check${cls ? ' ' + cls : ''}" ${data} data-kind="bool"${!mixed && v === '1' ? ' checked' : ''}${mixed ? ' data-mixed="1"' : ''}${dis}>`;
  }
  if (k.kind === 'vector' && same) {
    const partVal = (pi) => { const s = new Set(kinds.map(x => x.parts[pi][1])); return s.size === 1 ? [...s][0] : ''; };
    const nums = k.parts.map(p => Number(p[1]));
    if (!mixed && isColorParts(k.parts) && nums.slice(0, 3).every(n => n >= 0 && n <= 1) && !fileProps.debug) {
      const hex = '#' + k.parts.slice(0, 3).map(p => to255(p[1]).toString(16).padStart(2, '0')).join('');
      const a = k.parts[3] ? Number(k.parts[3][1]) : null;
      return `<span class="uinsp-color" data-group="1"><span class="uinsp-swatchbox"><input type="color" class="uinsp-in uinsp-swatch" ${data} data-kind="color" value="${hex}"${dis}>` +
        (a != null ? `<span class="uinsp-abar"><span style="width:${Math.max(0, Math.min(1, a)) * 100}%"></span></span>` : '') + `</span>` +
        (a != null ? part('a', 'A', k.parts[3][1], 'vector', can).replace('uinsp-num', 'uinsp-num uinsp-alpha') : '') + `</span>`;
    }
    return `<span class="uinsp-vec" data-group="1">` +
      k.parts.map(([pk], pi) => part(pk, pk.length === 1 ? pk.toUpperCase() : uinspNice(pk), partVal(pi), 'vector', can)).join('') + `</span>`;
  }
  const shown = mixed ? '' : v;
  const ph = mixed ? ' placeholder="—"' : '';
  if (k.kind === 'number' && same) return `<input class="uinsp-in uinsp-num" ${data} data-kind="number" value="${fpAttr(shown)}"${ph} spellcheck="false"${dis}>`;
  if (vals.some(x => /\n/.test(x) || x.length > 80)) return `<textarea class="uinsp-in uinsp-area" ${data} data-kind="text" rows="3"${ph} spellcheck="false"${dis}>${escapeHtml(shown)}</textarea>`;
  return `<input class="uinsp-in" ${data} data-kind="text" value="${fpAttr(shown)}"${ph} spellcheck="false"${dis}>`;
}

// A number's label scrubs only when every file holds the same number (Unity does the same).
function uinspMultiScrub(row) {
  if (row.rot || new Set(row.entries.map(e => e.value)).size > 1) return false;
  const e = row.entries[0];
  const k = ueditKind(e.value, e.prop);
  return !!(k && k.kind === 'number' && !UINSP_BOOLISH.test(row.prop) && row.entries.every(x => unityEditAttrs({ path: x.path }, x.doc, x.prop, x.value)));
}

function uinspMultiDraw(host, data) {
  host._data = data;
  const memo = filePropsMemo(host.dataset.memo);
  const rows = [];
  const add = (r) => { rows.push(r); return rows.length - 1; };
  const ctx = { memo, refs: { assetPaths: data.assetPaths || {}, objectNames: {} } };
  ctx.leaf = (key, i) => uinspMultiField(ctx, rows, i);
  ctx.leafScrub = (key, i) => uinspMultiScrub(rows[i]);
  const debug = fileProps.debug;
  const objects = new Set(data.groups.map(g => g.object));
  let html = '', lastObj = null;
  for (const g of data.groups) {
    if (objects.size > 1 && g.object !== lastObj) {
      html += `<div class="uinsp-objhead">${SDU_CUBE}<span>${g.object === '(root)' ? 'Prefab root' : escapeHtml(g.object)}</span></div>`;
      lastObj = g.object;
    }
    const doc = g.object + '|' + g.component;
    const map = new Map(g.rows.map(r => [r.prop, r]));
    const strip = g.strip || '';
    const relOf = (p) => (strip && p.startsWith(strip) ? p.slice(strip.length) : p);
    const script = map.has('m_Script');
    const en = !debug && map.has('m_Enabled') ? uinspMultiField(ctx, rows, add(map.get('m_Enabled')), 'uinsp-cen') : '';
    let list = debug ? g.rows : g.rows.filter(r => r.prop !== 'm_Enabled' && !UINSP_HIDDEN.test(relOf(r.prop)));
    let body = '';
    if (!debug && /Transform$/.test(g.component) && map.has('m_LocalPosition')) {
      const vec = (label, p) => (map.has(p) ? uinspRow(label, uinspMultiField(ctx, rows, add(map.get(p))), { title: p, search: (label + ' ' + p).toLowerCase() }) : '');
      body += vec('Position', 'm_LocalPosition');
      if (map.has('m_LocalRotation')) {
        const hint = map.get('m_LocalEulerAnglesHint');
        body += uinspRow('Rotation', uinspMultiField(ctx, rows, add({ rot: true, prop: 'm_LocalRotation', entries: map.get('m_LocalRotation').entries, hints: hint ? hint.entries : null })),
          { title: 'Euler angles — written as m_LocalRotation (and the hint Unity keeps beside it)', search: 'rotation m_localrotation' });
      }
      body += vec('Scale', 'm_LocalScale');
      list = list.filter(r => !/^m_Local(Position|Rotation|Scale)$/.test(r.prop));
    } else if (!debug && script) {
      body += uinspRow('Script', uinspMultiField(ctx, rows, add(map.get('m_Script'))), { title: 'm_Script', cls: 'uinsp-script' });
      list = list.filter(r => r.prop !== 'm_Script');
    }
    body += debug
      ? list.map(r => { const i = add(r); return uinspRow(escapeHtml(relOf(r.prop)), uinspMultiField(ctx, rows, i), { title: r.prop, search: r.prop.toLowerCase(), scrub: uinspMultiScrub(r) }); }).join('')
      : uinspRows(ctx, doc, uinspTree(list.map(r => [r.prop, add(r)]), strip), 0);
    const name = escapeHtml(g.component === 'File' ? 'File' : uinspNice(g.component)) + (script ? ' <span class="uinsp-cdim">(Script)</span>' : '');
    const ckey = 'c|' + doc;
    html += uinspComp(ckey, uinspIcon(g.component, script), name, body || `<div class="uinsp-empty">No properties in common.</div>`,
      { closed: memo.closed.has(ckey), head: en });
  }
  const notes = [];
  const short = (p) => escapeHtml(p.split('/').pop());
  if ((data.errors || []).length) notes.push(`${data.errors.length} left out: ` + data.errors.slice(0, 4).map(e => `<span title="${fpAttr(e.error)}">${short(e.path)}</span>`).join(', ') + (data.errors.length > 4 ? '…' : ''));
  if (data.ambiguous) notes.push(`${data.ambiguous} object${data.ambiguous === 1 ? '' : 's'} left out where a name means more than one object in a file`);
  if (data.truncated) notes.push('the list stops at the first 4,000 properties');
  if (data.skipped) notes.push(`only the first ${(data.files || []).length + (data.errors || []).length} files are read`);
  if (!data.groups.length) html = uinspHelp('These files have no properties in common.');
  const top = host.scrollTop;
  host._mrows = rows;
  host.innerHTML = (rows.length > 12 ? `<div class="uinsp-pfilter"><input type="search" class="uinsp-search uall-filter" placeholder="Search properties…" spellcheck="false" /></div>` : '') +
    (notes.length ? uinspHelp(notes.join(' · ')) : '') + html;
  host.scrollTop = top;
  fpMixedTicks(host);
  const filter = host.querySelector('.uall-filter');
  if (filter) {
    filter.value = memo.propFilter;
    filter.oninput = () => { memo.propFilter = filter.value; uinspFilter(host, filter.value); };
    if (memo.propFilter) uinspFilter(host, memo.propFilter);
  }
  if (typeof unityWireImagePreviews === 'function' && !host._previews) { unityWireImagePreviews(host); host._previews = true; }
}

// An edit in the multi view: the new value for every file that holds the property. A vector
// or rotation changes only the components typed — each file keeps its own others.
async function uinspMultiCommit(field) {
  if (field._saving) return;
  const host = field.closest('.fp-multi-host');
  const row = host && host._mrows && host._mrows[Number(field.dataset.mrow)];
  if (!row) return;
  const group = field.closest('[data-group]') || field;
  const inputs = group === field ? [field] : [...group.querySelectorAll('.uinsp-in[data-mrow]')];
  inputs.forEach(i => i.classList.remove('bad'));
  const kind = field.dataset.kind;
  const changed = inputs.filter(i => i.dataset.part && i.value.trim() !== '' && i.value !== i.defaultValue);
  const badPart = changed.find(i => !UEDIT_NUM.test(i.value.trim()));
  if (badPart) { badPart.classList.add('bad'); showToast(`"${badPart.value}" is not a number`, 'error', 3000); return; }
  const parts = new Map(changed.map(i => [i.dataset.part, i.value.trim()]));
  const byPath = new Map();
  const add = (path, edit) => { if (!byPath.has(path)) byPath.set(path, []); byPath.get(path).push(edit); };
  let label = prettyUnityProp(row.prop);
  if (kind === 'rotation') {
    if (!parts.size) return;
    label = 'Rotation';
    row.entries.forEach((e, k) => {
      const h = row.hints && row.hints[k];
      const eul = uinspEulerOf(e.value, h && h.value);
      if (!eul) return;
      for (const [a, v] of parts) eul[a] = Number(v);
      const q = uinspEulerToQuat(eul.x, eul.y, eul.z);
      const old = uinspParts(e.value);
      const o = old ? uinspObj(old) : null;
      if (o && (o.x * q.x + o.y * q.y + o.z * q.z + o.w * q.w) < 0) Object.keys(q).forEach(c => { q[c] = -q[c]; });
      add(e.path, { doc: e.doc, prop: e.prop, value: `{x: ${uinspNum(q.x)}, y: ${uinspNum(q.y)}, z: ${uinspNum(q.z)}, w: ${uinspNum(q.w)}}`, expect: e.value });
      if (h) add(h.path, { doc: h.doc, prop: h.prop, value: `{x: ${uinspNum(eul.x)}, y: ${uinspNum(eul.y)}, z: ${uinspNum(eul.z)}}`, expect: h.value });
    });
  } else {
    let valueFor;
    if (kind === 'bool') { const v = field.checked ? '1' : '0'; valueFor = () => v; }
    else if (kind === 'number' || kind === 'text') {
      const v = kind === 'number' ? field.value.trim() : field.value;
      if (v === field.defaultValue) return;
      if (v === '' && field.placeholder) { field.value = field.defaultValue; return; }   // a mixed value left alone
      if (kind === 'number' && !UEDIT_NUM.test(v)) { field.classList.add('bad'); showToast(`"${v}" is not a number`, 'error', 3000); return; }
      if (row.entries.some(e => /^\{/.test(e.value)) && !/^\{.*\}$/.test(v.trim())) { field.classList.add('bad'); return; }
      valueFor = () => v;
    } else if (kind === 'vector' || kind === 'color') {
      if (kind === 'color') {
        const hex = field.value.slice(1);
        ['r', 'g', 'b'].forEach((c, n) => parts.set(c, from255(parseInt(hex.slice(n * 2, n * 2 + 2), 16))));
      }
      if (!parts.size) return;
      valueFor = (e) => {
        const own = new Map(uinspParts(e.value) || []);
        for (const [p, v] of parts) if (own.has(p)) own.set(p, v);
        return `{${[...own].map(([a, b]) => `${a}: ${b}`).join(', ')}}`;
      };
    } else return;
    for (const e of row.entries) {
      const nv = valueFor(e);
      if (nv != null && nv !== e.value) add(e.path, { doc: e.doc, prop: e.prop, value: nv, expect: e.value });
    }
  }
  const sent = inputs.map(i => (i.type === 'checkbox' ? i.checked : i.value));
  const settle = (ok) => inputs.forEach((i, n) => {
    if (i.type === 'checkbox') {
      if (ok) { i.defaultChecked = sent[n]; i.indeterminate = false; delete i.dataset.mixed; } else { i.checked = i.defaultChecked; if (i.dataset.mixed) i.indeterminate = true; }
    } else if (ok) { i.defaultValue = sent[n]; if (sent[n] !== '') i.removeAttribute('placeholder'); }
    else if (i.value === sent[n]) i.value = i.defaultValue;
  });
  if (!byPath.size) { settle(true); return; }   // every file already holds it
  const files = [...byPath].map(([path, edits]) => ({ path, edits }));
  inputs.forEach(i => { i._saving = true; i.classList.add('uedit-saving'); });
  let res = null;
  try {
    res = await withLoading(`Setting ${label} in ${files.length} file${files.length === 1 ? '' : 's'}`, () => ueditWrite(files), { local: true });
  } catch (err) { showToast(err.message || String(err), 'error', 7000); }
  let ok = 0;
  const fails = [];
  const all = row.entries.concat(row.hints || []);
  (res || []).forEach((f, fi) => (f.results || []).forEach((x, xi) => {
    const ed = files[fi].edits[xi];
    if (x.ok) {
      ok++;
      const ent = all.find(en => en.path === f.path && en.prop === ed.prop && en.doc === ed.doc);
      if (ent) ent.value = ed.value;
    } else fails.push(`${f.path.split('/').pop()}: ${x.error || f.error || 'not written'}`);
  }));
  inputs.forEach(i => { i._saving = false; i.classList.remove('uedit-saving'); });
  settle(ok > 0);
  if (ok) {
    const r = field.closest('.uinsp-row, .uinsp-chead');
    if (r) { r.classList.remove('uedit-saved'); void r.offsetWidth; r.classList.add('uedit-saved'); }
  }
  if (fails.length) showToast(`Set in ${files.length - new Set(fails.map(f => f.split(':')[0])).size} file(s); ${fails.length} not written — ${fails[0]}`, 'error', 9000);
  // A sibling component typed into while this saved: save it now.
  const pending = ok && inputs.find(i => i.isConnected && uinspDirty(i) && i.value.trim() !== '' && document.activeElement !== i);
  if (pending) uinspMultiCommit(pending);
}

// ---------- Files hidden from Changes ----------

async function showHiddenFilesDialog() {
  const r = await gs.fileHiddenList();
  if (!r.ok) { showToast(r.error || 'Could not list them', 'error', 5000); return; }
  const { files, total, sparse, sparseHidden } = r.data;
  const body = document.createElement('div');
  body.className = 'fp-hidden';
  body.innerHTML = (files.length
    ? `<p class="fp-dim">git is told not to look at these files, so they never appear in Changes. Tick the ones to show again.</p>` +
      `<input type="search" class="commit-search fp-hidden-filter" placeholder="Filter…" />` +
      `<div class="fp-hidden-list">${files.map((f, i) =>
        `<label class="fp-hidden-row" data-search="${fpAttr(f.path.toLowerCase())}"><input type="checkbox" data-i="${i}">` +
        `<code>${escapeHtml(f.path)}</code>` +
        (f.assumeUnchanged ? '<span class="sdu-chip">assume unchanged</span>' : '') +
        (f.skipWorktree ? '<span class="sdu-chip">skip worktree</span>' : '') + `</label>`).join('')}</div>` +
      (total > files.length ? `<p class="fp-dim">…and ${total - files.length} more not listed.</p>` : '')
    : `<p>No file is hidden from Changes.</p>`) +
    (sparse ? `<p class="fp-dim">This is a sparse checkout: ${sparseHidden.toLocaleString()} file${sparseHidden === 1 ? '' : 's'} outside it ${sparseHidden === 1 ? 'is' : 'are'} kept off disk with skip-worktree and ${sparseHidden === 1 ? 'is' : 'are'} not listed — change the sparse checkout for those.</p>` : '');
  const filter = body.querySelector('.fp-hidden-filter');
  if (filter) filter.oninput = () => {
    const q = filter.value.trim().toLowerCase();
    body.querySelectorAll('.fp-hidden-row').forEach(row => { row.style.display = !q || row.dataset.search.includes(q) ? '' : 'none'; });
  };
  const close = document.createElement('button');
  close.className = 'btn-medieval';
  close.textContent = 'Close';
  close.onclick = () => modal.hide();
  const footer = [close];
  if (files.length) {
    const go = document.createElement('button');
    go.className = 'btn-medieval primary';
    go.textContent = 'Show again in Changes';
    go.onclick = async () => {
      const picked = [...body.querySelectorAll('input[data-i]:checked')].map(c => files[Number(c.dataset.i)]);
      if (!picked.length) { showToast('Tick the files to show again', 'info', 2500); return; }
      modal.hide();
      const fails = [];
      await withLoading(`Showing ${picked.length} file${picked.length === 1 ? '' : 's'} again`, async () => {
        for (const f of picked) {
          for (const prop of ['assumeUnchanged', 'skipWorktree']) {
            if (!f[prop]) continue;
            const x = await gs.fileSetProperty(f.path, prop, false);
            if (!x.ok) fails.push(`${f.path}: ${x.error}`);
          }
        }
      }, { local: true });
      if (fails.length) showToast(`${fails.length} not changed — ${fails[0]}`, 'error', 8000);
      else showToast(`${picked.length} file${picked.length === 1 ? '' : 's'} back in Changes`, 'success', 3000);
      if (typeof refreshStatus === 'function') refreshStatus();
    };
    footer.unshift(go);
  }
  modal.show({ title: 'Files hidden from Changes', body, footer });
}

syncFilePropsButton();

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { uinspNice, uinspTree, uinspEulerToQuat, uinspQuatToEuler, uinspNum, fpVisibleObjects };
}

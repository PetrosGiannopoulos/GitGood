// ============================================
// FILE PROPERTIES (Changes → ⚙ Properties)
// ============================================
// The diff pane's second view of the selected file: what the file *is*, and every switch
// that changes it. Main half: file:* and unity:fileObjects in main.js; pure half
// lib/file-props.js.
//
//   - File: size, modified, read-only, the executable bit (an index mode, so it is staged);
//   - Content: encoding / byte-order mark and line endings, with what git will do to them;
//   - Git: LFS (a root .gitattributes line for this one path), assume-unchanged and
//     skip-worktree (both hide the file from Changes — the dialog behind "Hidden files…" is
//     the only way back), and every attribute check-attr reports;
//   - Unity: every object in a scene/prefab/asset, changed or not, each expandable into all
//     of its properties; and a .meta — the file's own, or the selected asset's — read whole.
//
// Every property is the *working-tree* file's, whichever section of Changes it was picked in.
// Unity values are written by 26-unity-edit.js (unityLoadAllProps + the delegated
// [data-uedit] editor), so they keep its rules: one line rewritten, refused if changed on disk.

const fileProps = { on: false, memo: new Map(), last: null };
const FP_ROWS = 200;

function filePropsWanted() { return fileProps.on; }

function filePropsMemo(path) {
  if (!fileProps.memo.has(path)) {
    if (fileProps.memo.size > 40) fileProps.memo.delete(fileProps.memo.keys().next().value);
    fileProps.memo.set(path, { open: new Set(), filter: '', limit: FP_ROWS, metaOpen: null });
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
  if (typeof multiInspectorWanted === 'function' && multiInspectorWanted()) {
    if (fileProps.on) showToast('Properties show one file — select a single file', 'info', 3000);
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

// ---------- Drawing ----------

const fpAttr = (s) => escapeHtml(String(s)).replace(/"/g, '&quot;');
const fpRow = (label, value, title) =>
  `<div class="fp-row"${title ? ` title="${fpAttr(title)}"` : ''}><span class="fp-label">${label}</span><span class="fp-val">${value}</span></div>`;
const fpCheck = (prop, checked, { disabled, why } = {}) =>
  `<label class="fp-check"${why ? ` title="${fpAttr(why)}"` : ''}><input type="checkbox" data-fprop="${prop}"${checked ? ' checked' : ''}${disabled ? ' disabled' : ''}>` +
  `<span>${checked ? 'Yes' : 'No'}</span></label>`;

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
  const status = fpStatusOf(p.path, staged);
  const t = p.text;
  const tracked = !!p.index;
  const notTracked = 'Not tracked yet — stage the file first; git keeps this in the index';
  const type = !p.exists ? '<span class="fp-warn">Not on disk</span>' : p.symlink ? 'Symbolic link' : p.isDir ? 'Folder' : 'File';

  const file = `<section class="fp-sec"><div class="umulti-sec-title">File</div><div class="fp-grid">` +
    fpRow('Location', `<code class="fp-path">${escapeHtml(p.path)}</code>`) +
    fpRow('Type', type) +
    (p.exists && !p.isDir ? fpRow('Size', `${formatBytes(p.size)} <span class="fp-dim">(${Number(p.size).toLocaleString()} bytes)</span>`) : '') +
    (p.exists ? fpRow('Modified', escapeHtml(new Date(p.mtime).toLocaleString())) : '') +
    (p.exists && !p.isDir ? fpRow('Read-only', fpCheck('readOnly', p.readOnly), 'The file system\'s read-only flag. Unity and editors cannot save over a read-only file.') : '') +
    fpRow('Executable', fpCheck('executable', !!(p.index && p.index.executable),
      { disabled: !tracked || (p.index && (p.index.symlink || p.index.gitlink)), why: !tracked ? notTracked : 'The mode git records (100755). Changing it stages a mode change.' }) +
      (p.head && p.index && p.head.executable !== p.index.executable ? ` <span class="fp-dim">(was ${p.head.executable ? 'executable' : 'not executable'} in HEAD)</span>` : '')) +
    `</div></section>`;

  let content = '';
  if (t) {
    const enc = t.binary ? 'Binary' : t.bom ? FP_BOM[t.bom] : 'UTF-8 / ASCII (no BOM)';
    const textOk = !t.binary && !t.wide && t.editable && !p.lfsPointer;
    const why = p.lfsPointer ? 'This is an LFS pointer, not the file\'s content'
      : !t.editable ? 'Too large to rewrite here' : t.wide ? 'Only UTF-8 and ASCII files are rewritten here' : '';
    const counts = [t.crlf && `${t.crlf.toLocaleString()} CRLF`, t.lf && `${t.lf.toLocaleString()} LF`, t.cr && `${t.cr.toLocaleString()} CR`].filter(Boolean).join(' · ');
    const eolSel = textOk && t.eol !== 'none'
      ? `<select class="fp-in" data-fprop="eol">` +
          (['lf', 'crlf'].includes(t.eol) ? '' : `<option value="" selected disabled>${FP_EOL[t.eol]}</option>`) +
          ['lf', 'crlf'].map(k => `<option value="${k}"${t.eol === k ? ' selected' : ''}>${t.eol === k ? FP_EOL[k] : 'Convert to ' + FP_EOL[k]}</option>`).join('') +
        `</select>`
      : escapeHtml(FP_EOL[t.eol] || t.eol);
    content = `<section class="fp-sec"><div class="umulti-sec-title">Content</div><div class="fp-grid">` +
      fpRow('Encoding', escapeHtml(enc) + (p.lfsPointer ? ` <span class="fp-warn">— an LFS pointer on disk (content never downloaded)</span>` : '')) +
      (!t.binary && !t.wide ? fpRow('Byte-order mark', fpCheck('bom', t.bom === 'utf8', { disabled: !textOk, why: why || 'A UTF-8 BOM (EF BB BF) at the start of the file. Visual Studio writes one; most tools do not need it.' })) : '') +
      (!t.binary && !t.wide ? fpRow('Line endings', eolSel + (counts ? ` <span class="fp-dim">${counts}${t.sampled ? ' (first 8 MB)' : ''}</span>` : ''), why) : '') +
      (!t.binary && !t.wide && t.eol !== 'none' ? fpRow('Final newline', t.finalNewline ? 'Yes' : 'No') : '') +
      (!t.binary && !t.wide ? `<div class="fp-story">${fpEolStory(p)}</div>` : '') +
      `</div></section>`;
  }

  const lfsWhy = !p.lfsInstalled && !p.lfs ? 'Git LFS is not installed (git lfs install)'
    : 'Adds (or removes) a line for exactly this path in the root .gitattributes';
  const attrs = (p.attrs || []).map(a =>
    `<span class="fp-attr">${escapeHtml(a.value === 'set' ? a.name : a.value === 'unset' ? '-' + a.name : `${a.name}=${a.value}`)}</span>`).join('');
  const git = `<section class="fp-sec"><div class="umulti-sec-title">Git</div><div class="fp-grid">` +
    fpRow('Status', status ? `<span class="sdu-chip">${escapeHtml(status)}</span> <span class="fp-dim">${staged ? 'staged' : 'not staged'}</span>` : '<span class="fp-dim">—</span>') +
    fpRow('Mode', p.index ? `<code>${p.index.mode}</code>${p.head && p.head.mode !== p.index.mode ? ` <span class="fp-dim">(HEAD <code>${p.head.mode}</code>)</span>` : ''}` : '<span class="fp-dim">not in the index</span>') +
    fpRow('Stored in Git LFS', fpCheck('lfs', p.lfs, { disabled: !p.lfsInstalled && !p.lfs, why: lfsWhy }) +
      (p.lfsLines && p.lfsLines.length ? ` <span class="fp-dim" title="${fpAttr(p.lfsLines.join('\n'))}">(own line in .gitattributes)</span>` : '')) +
    fpRow('Assume unchanged', fpCheck('assumeUnchanged', p.assumeUnchanged, { disabled: !tracked, why: tracked ? 'git stops checking this file for changes — it leaves the Changes list' : notTracked })) +
    fpRow('Skip worktree', fpCheck('skipWorktree', p.skipWorktree, { disabled: !tracked, why: tracked ? 'git keeps its own copy and ignores yours, even on pull — it leaves the Changes list' : notTracked })) +
    fpRow('Attributes', attrs || '<span class="fp-dim">none</span>', 'Everything .gitattributes says about this path (git check-attr -a)') +
    `<div class="fp-story"><button type="button" class="mini-btn" data-fp-hidden="1">⊘ Files hidden from Changes…</button></div>` +
    `</div></section>`;
  return file + content + git;
}

function fpUnityHtml(p) {
  const u = p.unity || {};
  if (!u.yaml && !u.metaPath) return '';
  let html = '';
  if (u.yaml && !u.meta) {
    html += `<section class="fp-sec fp-unity"><div class="umulti-sec-title">Unity — every object in this file</div>` +
      `<div class="fp-objs" data-path="${fpAttr(p.path)}"><div class="smartdiff-load"><span class="loading"></span> Reading the file…</div></div></section>`;
  }
  if (u.meta) {
    html += `<section class="fp-sec fp-unity"><div class="umulti-sec-title">Unity — import settings and identity</div>` +
      unityAllPropsPlaceholder(p.path, '') + `</section>`;
  }
  if (u.metaPath) {
    const memo = filePropsMemo(p.path);
    const open = memo.metaOpen == null ? !u.yaml : memo.metaOpen;
    html += `<details class="fp-sec fp-unity fp-meta"${open ? ' open' : ''}><summary class="umulti-sec-title">Unity — import settings (${escapeHtml(u.metaPath.split('/').pop())})</summary>` +
      `<div class="fp-meta-body" data-meta="${fpAttr(u.metaPath)}"></div></details>`;
  }
  return html;
}

function fpHeadHtml(p, staged) {
  const name = p.path.split('/').pop();
  return `<div class="umulti-head fp-head"><span class="imgu-title">⚙ Properties</span><span class="umulti-n">${escapeHtml(name)}</span>` +
    `<span class="uedit-hint" title="Every property here is the working-tree file's. Unity notices a changed file when it next has focus.">✎ editable · working tree</span>` +
    `<span class="fp-actions">` +
      (p.exists ? `<button type="button" class="mini-btn" data-fp-act="reveal">⛬ Show in folder</button>` : '') +
      (p.exists && !p.isDir ? `<button type="button" class="mini-btn" data-fp-act="open">${escapeHtml(editorMenuLabel('✎ Open in'))}</button>` : '') +
      `<button type="button" class="mini-btn" data-fp-act="diff">◆ Diff</button>` +
    `</span></div>`;
}

// selectFile hands over here while the Properties view is on. `inPlace`: the same file is
// already drawn (the watcher, after an edit) — update it without collapsing anything.
async function renderFileProps(path, staged, inPlace) {
  const box = document.getElementById('diff-content');
  const r = await gs.fileProperties(path);
  if (state.selectedFile !== path || !fileProps.on) return;
  if (inPlace && typeof unityEditBusy === 'function' && unityEditBusy()) {
    if (typeof scheduleWatchRefresh === 'function') scheduleWatchRefresh({ worktree: true });
    return;
  }
  if (!r.ok) { box.innerHTML = `<div class="empty-state"><p class="text-red">${escapeHtml(r.error)}</p></div>`; return; }
  const p = r.data;
  fileProps.last = { path, staged, props: p };
  const root = box.querySelector('.fprops');
  if (inPlace && root && root.dataset.path === path) {
    root.querySelector('.fp-head-host').innerHTML = fpHeadHtml(p, staged);
    root.querySelector('.fp-file').innerHTML = fpFileSectionsHtml(p, staged);
    // Re-read what is open, in place: an edit made in Unity meanwhile shows up.
    const objs = root.querySelector('.fp-objs');
    if (objs) fpLoadObjects(objs, path, true);
    root.querySelectorAll('.fp-unity > .uall-host, .fp-meta-body > .uall-host').forEach(h => unityLoadAllProps(h));
    return;
  }
  box.innerHTML = `<div class="umulti fprops" data-path="${fpAttr(path)}">` +
    `<div class="fp-head-host">${fpHeadHtml(p, staged)}</div>` +
    // For a Unity file its own properties are what was asked for; the file's come after.
    fpUnityHtml(p) + `<div class="fp-file">${fpFileSectionsHtml(p, staged)}</div>` + `</div>`;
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
    else if (a === 'reveal') {
      const r = await gs.revealPath(path);
      if (!r.ok) showToast(r.error || 'Could not open the folder', 'error', 5000);
    }
  });
  const objs = root.querySelector('.fp-objs');
  if (objs) fpLoadObjects(objs, path, false);
  const own = root.querySelector('.fp-unity > .uall-host');
  if (own) unityLoadAllProps(own);
  const meta = root.querySelector('.fp-meta');
  if (meta) {
    const fill = () => {
      const body = meta.querySelector('.fp-meta-body');
      if (meta.open && !body.firstChild) {
        body.innerHTML = unityAllPropsPlaceholder(body.dataset.meta, '');
        unityLoadAllProps(body.firstChild);
      }
    };
    meta.addEventListener('toggle', () => { memo.metaOpen = meta.open; fill(); });
    fill();
  }
}

// ---------- Changing one property ----------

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

// ---------- Unity: every object in the file ----------

async function fpLoadObjects(host, path, inPlace) {
  const memo = filePropsMemo(path);
  const r = await gs.unityFileObjects(path);
  if (!host.isConnected) return;
  if (!r.ok) { host.innerHTML = `<div class="imgdiff-error">${escapeHtml(r.error)}</div>`; return; }
  const objects = r.data.objects || [];
  if (!objects.length) { host.innerHTML = `<div class="sdiff-note">This file holds no objects.</div>`; return; }
  host._objects = objects;
  if (!host.querySelector('.fp-objs-rows')) {
    host.innerHTML = `<div class="fp-objs-bar"><input type="search" class="uall-filter commit-search fp-objs-filter" placeholder="Filter ${objects.length.toLocaleString()} objects by name, component or path…" />` +
      `<span class="fp-dim fp-objs-count"></span></div><div class="fp-objs-rows"></div>`;
    const filter = host.querySelector('.fp-objs-filter');
    filter.value = memo.filter;
    filter.oninput = () => { memo.filter = filter.value; memo.limit = FP_ROWS; fpDrawObjects(host, path); };
    host.addEventListener('toggle', (e) => {
      const det = e.target;
      if (!det.classList || !det.classList.contains('fp-obj')) return;
      const id = det.dataset.node;
      if (det.open) { memo.open.add(id); fpFillObject(det, path); }
      else memo.open.delete(id);
    }, true);
    host.addEventListener('click', (e) => {
      const more = e.target.closest('[data-fp-more]');
      if (!more) return;
      e.preventDefault();
      memo.limit += FP_ROWS;
      fpDrawObjects(host, path);
    });
  } else {
    host.querySelector('.fp-objs-filter').placeholder = `Filter ${objects.length.toLocaleString()} objects by name, component or path…`;
  }
  fpDrawObjects(host, path, inPlace);
}

function fpFillObject(det, path) {
  const body = det.querySelector('.fp-obj-body');
  if (body.querySelector('.uall-host')) return;
  body.innerHTML = unityAllPropsPlaceholder(path, det.dataset.node);
  unityLoadAllProps(body.firstChild);
}

function fpDrawObjects(host, path, reload) {
  const memo = filePropsMemo(path);
  const rows = host.querySelector('.fp-objs-rows');
  const objects = host._objects || [];
  const terms = memo.filter.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const hay = (o) => (o.name + ' ' + o.kind + ' ' + o.comps.join(' ') + ' ' + o.parent).toLowerCase();
  const list = terms.length ? objects.filter(o => { const h = hay(o); return terms.every(t => h.includes(t)); }) : objects;
  const shown = list.slice(0, memo.limit);
  // Open objects keep their filled property tables across a redraw; each is re-read after.
  const keep = new Map();
  rows.querySelectorAll('.fp-obj[open]').forEach(d => {
    const h = d.querySelector('.fp-obj-body > .uall-host');
    if (h) keep.set(d.dataset.node, h);
  });
  rows.innerHTML = shown.map(o => {
    const indent = terms.length ? 0 : Math.min(o.depth, 24);
    const where = terms.length && o.parent ? `<span class="fp-dim fp-obj-parent">${escapeHtml(o.parent)}/</span>` : '';
    const comps = o.comps.filter(c => c !== 'Transform' && c !== o.kind);
    return `<details class="sdu-comp fp-obj${o.inHierarchy ? '' : ' outside'}" data-node="${fpAttr(o.id)}"${memo.open.has(o.id) ? ' open' : ''} style="--fp-depth:${indent}">` +
      `<summary>${o.inHierarchy ? SDU_CUBE : ''}${where}<span class="sdu-name">${escapeHtml(o.name)}</span>` +
      (o.kind && o.kind !== 'GameObject' && o.kind !== o.name ? `<span class="sdu-kind">${escapeHtml(o.kind)}</span>` : '') +
      (comps.length ? `<span class="fp-dim fp-obj-comps">${escapeHtml(comps.slice(0, 6).join(', '))}${comps.length > 6 ? '…' : ''}</span>` : '') +
      `<span class="sdu-count">${o.props} propert${o.props === 1 ? 'y' : 'ies'}</span></summary><div class="fp-obj-body"></div></details>`;
  }).join('') +
    (list.length > shown.length ? `<div class="sdu-more"><button type="button" class="mini-btn" data-fp-more="1">Show ${Math.min(FP_ROWS, list.length - shown.length)} more</button> of ${(list.length - shown.length).toLocaleString()} left</div>` : '') +
    (!list.length ? `<div class="sdiff-note">No object matches the filter.</div>` : '');
  const count = host.querySelector('.fp-objs-count');
  if (count) count.textContent = terms.length ? `${list.length.toLocaleString()} of ${objects.length.toLocaleString()}` : `${objects.length.toLocaleString()} objects`;
  rows.querySelectorAll('.fp-obj[open]').forEach(d => {
    const old = keep.get(d.dataset.node);
    if (old) {
      d.querySelector('.fp-obj-body').appendChild(old);
      if (reload) unityLoadAllProps(old);
    } else fpFillObject(d, path);
  });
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

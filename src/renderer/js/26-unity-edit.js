// ============================================
// EDITING UNITY ASSETS FROM THE CHANGES TAB
// ============================================
// Three places where what the smart diff shows can be written back to the working tree:
//
//   - the Unity inspector (scenes, prefabs, materials…): a value cell marked by
//     unityEditAttrs in 04-diff.js is clicked, edited in place, and written through
//     unity:setValues; "All properties" lists every property of an object, not just the
//     changed ones (unity:objectProps);
//   - a texture's import settings (the image diff's Unity panel → ✎ Edit), applied to its
//     .meta through unity:setTextureSettings;
//   - several files selected in Changes: the diff pane becomes one inspector for all of them —
//     texture import settings with mixed values shown as —, and every property that changed
//     in any selected asset, set in all of them at once (unity:multiAssets).
//
// Main writes one value per line and nothing else (lib/unity-edit.js), and refuses an edit
// whose value changed on disk since it was shown. The watcher then redraws the diff, which
// keeps its selection (_unityViewMemo in 04-diff.js); refreshWouldDisturbUser holds that
// redraw off while a value is being typed or import settings wait to be applied.

// ---------- Values and the inline editor ----------

const UEDIT_NUM = /^-?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i;
// Properties whose numbers are really strings (a GameObject called "12").
const UEDIT_STRINGY = /(name|text|string|tag|path|label|title|url|guid)$/i;
// Unity serializes bools as 0/1, indistinguishable from an int or an enum — only these two
// are known to be bools everywhere (m_CastShadows, also 0/1, is an enum).
const UEDIT_BOOL = /(^|\.)(m_IsActive|m_Enabled)$/;

// How a value is edited: { kind: 'vector', parts: [[key, value]] } | number | bool | text,
// or null for what cannot be (references).
function ueditKind(v, prop) {
  if (v == null || /^\{fileID:/.test(v)) return null;
  const m = /^\{(.*)\}$/.exec(v);
  if (m) {
    const parts = m[1].split(',').map(s => s.trim()).filter(Boolean).map(p => {
      const i = p.indexOf(':');
      return i < 0 ? null : [p.slice(0, i).trim(), p.slice(i + 1).trim()];
    });
    if (parts.length && parts.every(p => p && UEDIT_NUM.test(p[1]))) return { kind: 'vector', parts };
    return { kind: 'text' };   // a flow map of something else: raw, and it must stay {…}
  }
  if (UEDIT_BOOL.test(prop || '') && (v === '0' || v === '1')) return { kind: 'bool' };
  if (UEDIT_NUM.test(v) && !UEDIT_STRINGY.test(String(prop || '').replace(/^override /, '').replace(/ @-?\d+$/, ''))) return { kind: 'number' };
  return { kind: 'text' };
}

const ueditAttr = (s) => escapeHtml(String(s)).replace(/"/g, '&quot;');
const isColorParts = (parts) => parts.length >= 3 && parts.length <= 4 && ['r', 'g', 'b', 'a'].slice(0, parts.length).every((k, i) => parts[i][0] === k);
const to255 = (x) => Math.max(0, Math.min(255, Math.round(Number(x) * 255)));
const from255 = (n) => String(Math.round(n / 255 * 1e6) / 1e6);

// Turn `cell` into an editor for `value`. `onCommit(newValue)` returns a promise; it is only
// called when the value really changed and is valid. `mixed`: several files disagree, so the
// fields start empty and only filled ones are written (a vector keeps each file's others).
function ueditOpen(cell, { value, prop, mixed, onCommit }) {
  const k = ueditKind(value, prop);
  if (!k) return;
  const prevHtml = cell.innerHTML;
  cell.classList.add('uedit-open');
  let html;
  if (k.kind === 'vector') {
    html = k.parts.map(([key, val]) =>
      `<label class="uedit-vec"><span>${escapeHtml(key)}</span><input class="uedit-field" data-k="${ueditAttr(key)}" value="${mixed ? '' : ueditAttr(val)}" placeholder="${mixed ? '—' : ''}" spellcheck="false"></label>`).join('');
    if (isColorParts(k.parts) && !mixed) {
      const hex = '#' + k.parts.slice(0, 3).map(p => to255(p[1]).toString(16).padStart(2, '0')).join('');
      html += `<input type="color" class="uedit-color" value="${hex}" title="Pick a colour (alpha stays as typed)">`;
    }
  } else if (k.kind === 'bool') {
    html = `<label class="uedit-bool"><input type="checkbox" class="uedit-field"${value === '1' && !mixed ? ' checked' : ''}> ${mixed ? 'mixed — tick to set' : ''}</label>`;
  } else if (k.kind === 'text' && (/\n/.test(value) || value.length > 80)) {
    html = `<textarea class="uedit-field uedit-area" rows="3" spellcheck="false">${mixed ? '' : escapeHtml(value)}</textarea>`;
  } else {
    html = `<input class="uedit-field${k.kind === 'number' ? ' uedit-num' : ''}" value="${mixed ? '' : ueditAttr(value)}" placeholder="${mixed ? '— (several values)' : ''}" spellcheck="false">`;
  }
  cell.innerHTML = `<span class="uedit-box">${html}<span class="uedit-keys">⏎ save · Esc cancel</span></span>`;
  // Listeners go on the box, which is replaced when the editor closes — on the cell they
  // would pile up, one set per edit, all still answering Escape.
  const boxEl = cell.querySelector('.uedit-box');
  const fields = [...cell.querySelectorAll('.uedit-field')];
  const first = fields[0];
  first.focus();
  if (first.select) first.select();
  let done = false;
  const close = (html) => { done = true; cell.classList.remove('uedit-open'); cell.innerHTML = html; };
  const cancel = () => close(prevHtml);

  const build = () => {
    if (k.kind === 'bool') return fields[0].checked ? '1' : '0';
    if (k.kind === 'vector') {
      const vals = fields.map(f => f.value.trim());
      if (mixed && vals.every(v => v === '')) return null;
      const bad = fields.find((f, i) => vals[i] !== '' && !UEDIT_NUM.test(vals[i]) || (!mixed && vals[i] === ''));
      if (bad) { bad.classList.add('bad'); bad.focus(); return undefined; }
      // Mixed: only the typed components are sent; the caller fills the rest per file.
      return mixed ? { partial: k.parts.map(([key], i) => [key, vals[i]]) } : `{${k.parts.map(([key], i) => `${key}: ${vals[i]}`).join(', ')}}`;
    }
    const v = k.kind === 'number' ? fields[0].value.trim() : fields[0].value;
    if (mixed && v === '') return null;
    if (k.kind === 'number' && !UEDIT_NUM.test(v)) { fields[0].classList.add('bad'); fields[0].focus(); return undefined; }
    if (/^\{/.test(value) && !/^\{.*\}$/.test(v.trim())) { fields[0].classList.add('bad'); fields[0].focus(); return undefined; }
    return v;
  };
  const commit = async () => {
    if (done) return;
    const v = build();
    if (v === undefined) return;   // invalid: stays open, marked
    if (v === null || (!mixed && v === value)) { cancel(); return; }
    done = true;
    cell.classList.remove('uedit-open');
    cell.classList.add('uedit-saving');
    cell.innerHTML = `<span class="loading"></span>`;
    try {
      const shown = await onCommit(v);
      cell.classList.remove('uedit-saving');
      cell.innerHTML = shown != null ? shown : prevHtml;
      cell.classList.add('uedit-saved');
      setTimeout(() => cell.classList.remove('uedit-saved'), 1400);
    } catch (err) {
      cell.classList.remove('uedit-saving');
      cell.innerHTML = prevHtml;
      showToast(err.message || String(err), 'error', 7000);
    }
  };
  const color = cell.querySelector('.uedit-color');
  if (color) color.addEventListener('input', () => {
    const hex = color.value.slice(1);
    [0, 1, 2].forEach(i => { fields[i].value = from255(parseInt(hex.slice(i * 2, i * 2 + 2), 16)); });
  });
  boxEl.addEventListener('keydown', (e) => {
    if (done) return;
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); cancel(); }
    else if (e.key === 'Enter' && !(e.shiftKey && e.target.tagName === 'TEXTAREA')) { e.preventDefault(); e.stopPropagation(); commit(); }
  });
  if (k.kind === 'bool') fields[0].addEventListener('change', commit);
  // Leaving the editor saves, as in Unity's inspector; clicking from one field to another
  // inside it (x → y) does not.
  boxEl.addEventListener('focusout', (e) => {
    if (done || (e.relatedTarget && boxEl.contains(e.relatedTarget))) return;
    setTimeout(() => { if (!done && !boxEl.contains(document.activeElement)) commit(); }, 0);
  });
}

async function ueditWrite(files) {
  const r = await gs.unitySetValues(files);
  if (!r.ok) throw new Error(r.error || 'Could not write the file');
  return r.data;
}

// One value in one file: the inspector's cells and the ↶ buttons.
async function ueditWriteOne(path, doc, prop, value, expect) {
  const [f] = await ueditWrite([{ path, edits: [{ doc, prop, value, expect }] }]);
  const res = f && f.results && f.results[0];
  if (!res || !res.ok) throw new Error((res && res.error) || (f && f.error) || 'Not written');
}

// Delegated: cells are drawn by 04-diff.js and redrawn on every refresh.
document.addEventListener('click', (e) => {
  const rv = e.target.closest('[data-urevert]');
  if (rv) {
    e.preventDefault();
    e.stopPropagation();
    if (rv.disabled) return;
    rv.disabled = true;
    const cell = rv.closest('tr') && rv.closest('tr').querySelector('[data-uedit]');
    ueditWriteOne(rv.dataset.ueditPath, rv.dataset.doc, rv.dataset.prop, rv.dataset.before, rv.dataset.value)
      .then(() => {
        if (cell) { cell.dataset.value = rv.dataset.before; cell.innerHTML = prettyUnityValue(rv.dataset.before, null); cell.classList.add('uedit-saved'); }
        showToast('Old value put back', 'success', 2000);
      })
      .catch(err => { rv.disabled = false; showToast(err.message || String(err), 'error', 7000); });
    return;
  }
  const cell = e.target.closest('[data-uedit]');
  if (!cell || cell.classList.contains('uedit-open') || cell.classList.contains('uedit-saving')) return;
  if (e.target.closest('a, button')) return;
  e.preventDefault();
  const { ueditPath: path, doc, prop } = cell.dataset;
  ueditOpen(cell, {
    value: cell.dataset.value, prop,
    onCommit: async (v) => {
      await ueditWriteOne(path, doc, prop, v, cell.dataset.value);
      cell.dataset.value = v;
      // The ↶ in the same row now has to expect the value just written.
      const rvb = cell.closest('tr') && cell.closest('tr').querySelector('[data-urevert]');
      if (rvb) rvb.dataset.value = v;
      return prettyUnityValue(v, null);
    },
  });
});

// ---------- "All properties" of one object ----------

// `host` carries data-uedit-path and data-node (empty for a .meta, which is read whole), and
// data-max once "Show all" was asked for. Calling it again on a filled host re-reads the file
// in place — the old rows stay up until the new arrive, and the filter keeps its text.
async function unityLoadAllProps(host) {
  if (!host || host.dataset.loading) return;
  host.dataset.loading = '1';
  const path = host.dataset.ueditPath, node = host.dataset.node;
  const max = Number(host.dataset.max) || undefined;
  let r;
  try { r = await gs.unityObjectProps({ path, node, maxProps: max }); } finally { delete host.dataset.loading; }
  if (!host.isConnected) return;
  // A value being typed in the old rows wins over a fresh read.
  if (host.querySelector('.uedit-open, .uedit-saving')) return;
  if (!r.ok) { host.innerHTML = `<div class="imgdiff-error">${escapeHtml(r.error || 'Could not read the file')}</div>`; return; }
  // The ⚙ Properties view draws the same answer as Unity's Inspector (27-file-props.js).
  if (host.dataset.look === 'inspector' && typeof uinspDraw === 'function' && (r.data.components || []).length) { uinspDraw(host, r.data); return; }
  const oldFilter = host.querySelector('.uall-filter');
  const keepFilter = oldFilter ? oldFilter.value : '';
  const refs = { assetPaths: r.data.assetPaths || {}, objectNames: r.data.objectNames || {} };
  const edit = { path };
  const comps = r.data.components || [];
  if (!comps.length) { host.innerHTML = `<div class="sdu-insp-empty">${r.data.meta ? 'This file holds no properties.' : 'This object is not in the working-tree file any more.'}</div>`; return; }
  const shown = (k, strip) => prettyUnityProp(strip && k.startsWith(strip) ? k.slice(strip.length) : k);
  const total = comps.reduce((n, c) => n + c.total, 0);
  host.innerHTML =
    (total > 8 ? `<input type="search" class="uall-filter commit-search" placeholder="Filter properties…" />` : '') +
    comps.map(c =>
      `<details class="sdu-comp uall-comp" open><summary><span class="sdu-ctype">${escapeHtml(c.type)}</span>` +
        `<span class="sdu-count">${c.total} propert${c.total === 1 ? 'y' : 'ies'}</span></summary>` +
        `<table class="sdu-props">${c.props.map(([k, v]) =>
          `<tr data-search="${ueditAttr((k + ' ' + shown(k, c.strip)).toLowerCase())}"><td class="sdu-prop" title="${ueditAttr(k)}">${escapeHtml(shown(k, c.strip))}</td>` +
          `<td class="sdu-after uall-val"${unityEditAttrs(edit, c.id, k, v)}>${v === '' ? '<span class="uall-empty">(empty)</span>' : prettyUnityValue(v, refs)}</td></tr>`).join('')}</table>` +
        (c.total > c.props.length ? `<div class="sdu-more">…and ${c.total - c.props.length} more ` +
          `<button type="button" class="mini-btn" data-uall-more="${c.total}">Show all ${c.total}</button></div>` : '') +
      `</details>`).join('');
  const filter = host.querySelector('.uall-filter');
  if (filter) {
    filter.oninput = () => {
      const terms = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      host.querySelectorAll('tr[data-search]').forEach(tr => { tr.style.display = terms.every(t => tr.dataset.search.includes(t)) ? '' : 'none'; });
    };
    if (keepFilter) { filter.value = keepFilter; filter.oninput(); }
  }
  host.querySelectorAll('[data-uall-more]').forEach(b => {
    b.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      host.dataset.max = String(Math.max(Number(host.dataset.max) || 0, Number(b.dataset.uallMore)));
      b.disabled = true;
      unityLoadAllProps(host);
    };
  });
}

// ---------- Texture import settings ----------

const TEX_TYPES = [[0, 'Default'], [1, 'Normal map'], [2, 'Editor GUI and Legacy GUI'], [8, 'Sprite (2D and UI)'], [7, 'Cursor'],
  [4, 'Cookie'], [6, 'Lightmap'], [12, 'Directional Lightmap'], [11, 'Shadowmask'], [10, 'Single Channel']];
const TEX_SPRITE_MODE = [[1, 'Single'], [2, 'Multiple'], [3, 'Polygon']];
const TEX_NPOT = [[0, 'None'], [1, 'To nearest'], [2, 'To larger'], [3, 'To smaller']];
const TEX_WRAP = [[0, 'Repeat'], [1, 'Clamp'], [2, 'Mirror'], [3, 'Mirror Once']];
const TEX_FILTER = [[0, 'Point (no filter)'], [1, 'Bilinear'], [2, 'Trilinear']];
const TEX_COMPRESSION = [[0, 'None'], [3, 'Low Quality'], [1, 'Normal Quality'], [2, 'High Quality']];
const TEX_MAX = [32, 64, 128, 256, 512, 1024, 2048, 4096, 8192, 16384].map(n => [n, String(n)]);
// TextureImporterFormat, grouped by which platforms offer them (Unity's inspector lists only a
// platform's own; the file's current format is always kept in the list whatever it is).
const TEX_FMT_PLAIN = [[4, 'RGBA 32 bit'], [3, 'RGB 24 bit'], [13, 'RGBA 16 bit'], [7, 'RGB 16 bit'], [62, 'RG 16 bit'], [63, 'R 8'], [9, 'R 16 bit'], [1, 'Alpha 8']];
const TEX_FMT_DESKTOP = [[25, 'RGB(A) Compressed BC7'], [12, 'RGBA Compressed DXT5|BC3'], [10, 'RGB Compressed DXT1|BC1'],
  [29, 'RGBA Crunched DXT5|BC3'], [28, 'RGB Crunched DXT1|BC1'], [26, 'R Compressed BC4'], [27, 'RG Compressed BC5'], [24, 'RGB HDR Compressed BC6H']];
const TEX_FMT_MOBILE = [[54, 'RGBA Compressed ASTC 4×4'], [55, 'RGBA Compressed ASTC 5×5'], [56, 'RGBA Compressed ASTC 6×6'], [57, 'RGBA Compressed ASTC 8×8'],
  [58, 'RGBA Compressed ASTC 10×10'], [59, 'RGBA Compressed ASTC 12×12'], [48, 'RGB(A) Compressed ASTC 4×4'], [49, 'RGB(A) Compressed ASTC 5×5'],
  [50, 'RGB(A) Compressed ASTC 6×6'], [51, 'RGB(A) Compressed ASTC 8×8'], [52, 'RGB(A) Compressed ASTC 10×10'], [53, 'RGB(A) Compressed ASTC 12×12'],
  [47, 'RGBA Compressed ETC2 8 bits'], [45, 'RGB Compressed ETC2 4 bits'], [46, 'RGB + 1-bit Alpha Compressed ETC2 4 bits'],
  [34, 'RGB Compressed ETC 4 bits'], [65, 'RGBA Crunched ETC2'], [64, 'RGB Crunched ETC']];
const TEX_FMT_PVRTC = [[33, 'RGBA Compressed PVRTC 4 bits'], [32, 'RGB Compressed PVRTC 4 bits'], [31, 'RGBA Compressed PVRTC 2 bits'], [30, 'RGB Compressed PVRTC 2 bits']];
const TEX_PLATFORM_NAMES = { Standalone: 'PC, Mac & Linux', Android: 'Android', iPhone: 'iOS', WebGL: 'WebGL', tvOS: 'tvOS',
  Server: 'Dedicated Server', WindowsStoreApps: 'Universal Windows', PS4: 'PS4', PS5: 'PS5', XboxOne: 'Xbox One',
  GameCoreXboxOne: 'Xbox One (GDK)', GameCoreXboxSeries: 'Xbox Series', Switch: 'Nintendo Switch', VisionOS: 'visionOS' };
const TEX_COMMON_PLATFORMS = ['Standalone', 'Android', 'iPhone', 'WebGL'];

function texFormatsFor(target) {
  const mobile = ['Android', 'iPhone', 'tvOS', 'VisionOS'].includes(target);
  const both = ['WebGL', 'Switch'].includes(target);
  return [[-1, 'Automatic'],
    ...(mobile ? [] : TEX_FMT_DESKTOP), ...(mobile || both ? TEX_FMT_MOBILE : []),
    ...(['iPhone', 'tvOS'].includes(target) ? TEX_FMT_PVRTC : []), ...TEX_FMT_PLAIN];
}

const texDefault = (s) => s.default || {};
const texPlat = (s, t) => (t === 'DefaultTexturePlatform' ? texDefault(s) : (s.platforms || []).find(p => p.target === t) || null);
// What a platform tab shows: its override when on, else the Default it inherits (greyed).
const texShown = (s, t) => { const p = texPlat(s, t); return t === 'DefaultTexturePlatform' || (p && p.overridden) ? p : texDefault(s); };
const TEX_FIELDS = {
  textureType: s => s.textureType, spriteMode: s => s.spriteMode, pixelsPerUnit: s => s.pixelsPerUnit,
  sRGB: s => s.sRGB, alphaIsTransparency: s => s.alphaIsTransparency, npotScale: s => s.npotScale,
  readable: s => s.readable, mipmaps: s => s.mipmaps, filterMode: s => s.filterMode, aniso: s => s.aniso,
  wrapMode: s => (s.wrapU === s.wrapV ? s.wrapU : `${s.wrapU}/${s.wrapV}`),
};
const TEX_PFIELDS = {
  overridden: (s, t) => { const p = texPlat(s, t); return p && p.overridden ? 1 : 0; },
  maxTextureSize: (s, t) => (texShown(s, t) || {}).maxTextureSize,
  format: (s, t) => { const p = texShown(s, t) || {}; return p.format == null ? -1 : p.format; },
  compression: (s, t) => (texShown(s, t) || {}).compression,
  crunched: (s, t) => ((texShown(s, t) || {}).crunched ? 1 : 0),
  quality: (s, t) => (texShown(s, t) || {}).quality,
};

// Paths whose editor is open, so a redraw of the image diff (the watcher, after Apply)
// brings it back open.
const _texEditOpen = new Set();
const _texTab = new Map();

function textureEditToggleHtml(path) {
  const open = _texEditOpen.has(path);
  return `<button class="mini-btn utex-toggle${open ? ' active' : ''}" type="button" data-tex-edit="1" title="Edit this texture's import settings (its .meta in the working tree)">${open ? '✕ Close editor' : '✎ Edit import settings'}</button>`;
}

function wireTextureEditor(node, path) {
  const host = node.querySelector('.imgdiff-unity-edit');
  if (!host) return;
  const sync = () => {
    const open = _texEditOpen.has(path);
    node.querySelectorAll('[data-tex-edit]').forEach(b => { b.outerHTML = textureEditToggleHtml(path); });
    if (open && !host.firstChild) mountTextureEditor(host, [path], { single: true });
    if (!open) host.innerHTML = '';
  };
  node.addEventListener('click', (e) => {
    if (!e.target.closest('[data-tex-edit]')) return;
    e.preventDefault();
    e.stopPropagation();
    if (_texEditOpen.has(path)) {
      const ed = host.querySelector('.utex.dirty');
      if (ed && !confirm('Discard the import settings you changed but did not apply?')) return;
      _texEditOpen.delete(path);
    } else _texEditOpen.add(path);
    sync();
  });
  if (_texEditOpen.has(path)) mountTextureEditor(host, [path], { single: true });
}

// The import settings editor, for one texture or many. Changes wait in `pending` until
// Apply, as in Unity — each one is a reimport, and several settings usually change together.
async function mountTextureEditor(host, paths, opts = {}) {
  if (!host.firstChild) host.innerHTML = `<div class="smartdiff-load"><span class="loading"></span> Reading import settings…</div>`;
  const r = await gs.unityTextureSettings(paths);
  if (!host.isConnected) return;
  if (!r.ok) { host.innerHTML = `<div class="imgdiff-error">${escapeHtml(r.error)}</div>`; return; }
  let list = r.data.filter(x => x.settings);
  const errors = r.data.filter(x => !x.settings);
  const pending = new Map();   // field|platform → { field, value, platform }
  // The platform tab survives a redraw of the same textures (the watcher, after Apply).
  const tabKey = paths.join('|');
  let tab = _texTab.get(tabKey) || 'DefaultTexturePlatform';

  const common = (get) => {
    const vals = new Set(list.map(x => { const v = get(x.settings); return v == null ? null : String(v); }));
    return vals.size === 1 ? { value: [...vals][0], mixed: false } : { value: null, mixed: vals.size > 1 };
  };
  const cur = (field, platform) => {
    const key = field + '|' + (platform || '');
    if (pending.has(key)) return { value: String(pending.get(key).value), mixed: false, dirty: true };
    const c = platform ? common(s => TEX_PFIELDS[field](s, platform)) : common(TEX_FIELDS[field]);
    return Object.assign(c, { dirty: false });
  };
  const select = (field, options, platform, disabled) => {
    const c = cur(field, platform);
    let opts2 = options;
    if (c.value != null && !options.some(o => String(o[0]) === c.value)) opts2 = options.concat([[c.value, field === 'wrapMode' && c.value.includes('/') ? 'Per-axis' : `#${c.value}`]]);
    return `<select class="utex-in${c.dirty ? ' dirty' : ''}" data-field="${field}" data-platform="${platform || ''}"${disabled ? ' disabled' : ''}>` +
      (c.value == null ? `<option value="" selected>${c.mixed ? '— (mixed)' : '—'}</option>` : '') +
      opts2.map(([v, label]) => `<option value="${ueditAttr(v)}"${String(v) === c.value ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('') + `</select>`;
  };
  const check = (field, platform, disabled) => {
    const c = cur(field, platform);
    return `<input type="checkbox" class="utex-in${c.dirty ? ' dirty' : ''}" data-field="${field}" data-platform="${platform || ''}"` +
      `${c.value === '1' ? ' checked' : ''}${c.mixed ? ' data-mixed="1"' : ''}${disabled ? ' disabled' : ''}>`;
  };
  const number = (field, platform, disabled) => {
    const c = cur(field, platform);
    return `<input class="utex-in utex-num${c.dirty ? ' dirty' : ''}" data-field="${field}" data-platform="${platform || ''}" value="${c.value == null ? '' : ueditAttr(c.value)}"` +
      ` placeholder="${c.mixed ? '—' : ''}" spellcheck="false"${disabled ? ' disabled' : ''}>`;
  };
  const row = (label, control, title) => `<label class="utex-row"${title ? ` title="${ueditAttr(title)}"` : ''}><span class="utex-label">${label}</span>${control}</label>`;

  const draw = () => {
    if (!list.length) {
      host.innerHTML = `<div class="imgdiff-error">${errors.map(e => `${escapeHtml(e.path)}: ${escapeHtml(e.error)}`).join('<br>') || 'No import settings to edit.'}</div>`;
      return;
    }
    const type = cur('textureType');
    const isSprite = type.value === '8';
    const targets = new Set(TEX_COMMON_PLATFORMS);
    for (const x of list) for (const p of x.settings.platforms || []) targets.add(p.target);
    const tabs = ['DefaultTexturePlatform', ...targets];
    if (!tabs.includes(tab)) tab = 'DefaultTexturePlatform';
    const isDef = tab === 'DefaultTexturePlatform';
    const ov = isDef ? { value: '1' } : cur('overridden', tab);
    const off = !isDef && ov.value !== '1';   // fields of an override that is off are greyed
    const fmt = cur('format', tab);
    const crunch = cur('crunched', tab);
    const n = pending.size;
    host.innerHTML = `<div class="utex${n ? ' dirty' : ''}">` +
      (opts.single ? '' : `<div class="utex-note">Settings that differ between the ${list.length} textures show <b>—</b>; leaving one alone keeps each texture's own value.</div>`) +
      `<div class="utex-grid">` +
        row('Texture Type', select('textureType', TEX_TYPES)) +
        (isSprite ? row('Sprite Mode', select('spriteMode', TEX_SPRITE_MODE)) + row('Pixels Per Unit', number('pixelsPerUnit')) : '') +
        row('sRGB (Color Texture)', check('sRGB')) +
        row('Alpha Is Transparency', check('alphaIsTransparency')) +
        row('Non-Power of 2', select('npotScale', TEX_NPOT), 'Rescaling of a source whose sides are not powers of two (never applied to sprites)') +
        row('Read/Write', check('readable'), 'Keeps a CPU copy of the pixels — doubles the texture\'s memory') +
        row('Generate Mipmaps', check('mipmaps')) +
        row('Wrap Mode', select('wrapMode', TEX_WRAP)) +
        row('Filter Mode', select('filterMode', TEX_FILTER)) +
        row('Aniso Level', number('aniso')) +
      `</div>` +
      `<div class="utex-tabs">${tabs.map(t => {
        const on = t !== 'DefaultTexturePlatform' && cur('overridden', t).value === '1';
        return `<button type="button" class="utex-tab${t === tab ? ' active' : ''}${on ? ' on' : ''}" data-tab="${ueditAttr(t)}">${escapeHtml(t === 'DefaultTexturePlatform' ? 'Default' : (TEX_PLATFORM_NAMES[t] || t))}</button>`;
      }).join('')}</div>` +
      `<div class="utex-grid">` +
        (isDef ? '' : row(`Override for ${escapeHtml(TEX_PLATFORM_NAMES[tab] || tab)}`, check('overridden', tab))) +
        row('Max Size', select('maxTextureSize', TEX_MAX, tab, off)) +
        (isDef ? '' : row('Format', select('format', texFormatsFor(tab), tab, off))) +
        (isDef || fmt.value === '-1' ? row('Compression', select('compression', TEX_COMPRESSION, tab, off)) : '') +
        row('Use Crunch Compression', check('crunched', tab, off)) +
        (crunch.value === '1' || crunch.mixed ? row('Compressor Quality', number('quality', tab, off)) : '') +
      `</div>` +
      (errors.length ? `<div class="utex-errors">${errors.length} file${errors.length === 1 ? '' : 's'} left out: ` +
        errors.slice(0, 5).map(e => `<span title="${ueditAttr(e.error)}">${escapeHtml(e.path.split('/').pop())}</span>`).join(', ') + (errors.length > 5 ? '…' : '') + `</div>` : '') +
      `<div class="utex-foot"><span class="utex-pending">${n ? `${n} unapplied change${n === 1 ? '' : 's'}` : 'Unity reimports a texture when its settings are applied'}</span>` +
        `<button type="button" class="mini-btn" data-utex="revert"${n ? '' : ' disabled'}>Revert</button>` +
        `<button type="button" class="btn-medieval primary utex-apply" data-utex="apply"${n ? '' : ' disabled'}>Apply${list.length > 1 ? ` to ${list.length} textures` : ''}</button></div>` +
    `</div>`;
    host.querySelectorAll('input[type=checkbox][data-mixed]').forEach(c => { c.indeterminate = true; });
  };

  const set = (field, platform, value) => {
    const key = field + '|' + (platform || '');
    const orig = platform ? common(s => TEX_PFIELDS[field](s, platform)) : common(TEX_FIELDS[field]);
    if (!orig.mixed && orig.value === String(value)) pending.delete(key);
    else pending.set(key, { field, value: Number(value), platform: platform || undefined });
    // A Sprite with sprite mode None draws nothing; Unity picks Single, and so does main.
    // Shown here as a pending change, so the form says what Apply will write.
    if (field === 'textureType') {
      const sm = common(TEX_FIELDS.spriteMode);
      // Only when every texture is on None: where it is mixed, a "Multiple" sheet must keep its
      // mode, and main already sets Single per file wherever it was None.
      if (Number(value) === 8 && sm.value === '0') pending.set('spriteMode|', { field: 'spriteMode', value: 1 });
      else if (Number(value) !== 8) pending.delete('spriteMode|');
    }
    // A platform's settings only count while its override is on, so touching one turns it on.
    if (platform && platform !== 'DefaultTexturePlatform' && field !== 'overridden' && cur('overridden', platform).value !== '1') {
      pending.set('overridden|' + platform, { field: 'overridden', value: 1, platform });
    }
  };
  host.onchange = (e) => {
    const el = e.target.closest('.utex-in');
    if (!el) return;
    const { field, platform } = el.dataset;
    let v = el.type === 'checkbox' ? (el.checked ? 1 : 0) : el.value.trim();
    if (v === '') { draw(); return; }
    if (!/^-?\d+(\.\d+)?$/.test(String(v))) { el.classList.add('bad'); showToast(`"${v}" is not a number`, 'error', 3000); return; }
    set(field, platform, v);
    draw();
  };
  host.onclick = async (e) => {
    const t = e.target.closest('[data-tab]');
    if (t) { tab = t.dataset.tab; _texTab.set(tabKey, tab); draw(); return; }
    const act = e.target.closest('[data-utex]');
    if (!act || act.disabled) return;
    if (act.dataset.utex === 'revert') { pending.clear(); draw(); return; }
    const changes = [...pending.values()];
    const targets = list.map(x => x.path);
    const res = await withLoading(`Applying import settings to ${targets.length} texture${targets.length === 1 ? '' : 's'}`,
      () => gs.unitySetTextureSettings(targets, changes), { local: true });
    if (!res.ok) { showToast(res.error || 'Could not apply the import settings', 'error', 7000); return; }
    const failed = res.data.filter(x => x.error);
    const done = res.data.filter(x => x.ok);
    for (const d of done) { const item = list.find(x => x.path === d.path); if (item && d.settings) item.settings = d.settings; }
    pending.clear();
    draw();
    if (failed.length) {
      showToast(`Applied to ${done.length}; ${failed.length} failed — ${failed[0].path.split('/').pop()}: ${failed[0].error}`, 'error', 9000);
    } else {
      showToast(`Import settings applied${targets.length > 1 ? ` to ${done.length} textures` : ''} — Unity reimports on focus`, 'success', 3500);
    }
  };
  draw();
}

// ---------- Several files selected ----------

const _multi = { shown: false, sig: null, seq: 0 };

function multiSelectedPaths() {
  const seen = new Map();
  for (const k of state.multiSelected) {
    const i = k.indexOf(':');
    const p = k.slice(i + 1);
    if (!seen.has(p)) seen.set(p, k.slice(0, i));
  }
  return seen;
}

// What in the selection is editable here: textures (a selected .meta counts as its texture)
// and Unity YAML assets. A file deleted from the working tree has nothing to edit.
function multiUnityTargets() {
  const deleted = new Set((state.unstagedFiles || []).filter(f => f.status === 'deleted').map(f => f.path));
  const textures = new Set(), assets = [];
  let other = 0;
  for (const p of multiSelectedPaths().keys()) {
    if (deleted.has(p)) { other++; continue; }
    if (/\.meta$/i.test(p) && isImagePath(p.slice(0, -5))) textures.add(p.slice(0, -5));
    else if (isImagePath(p)) textures.add(p);
    else if (SMART_UNITY_EXT.has(fileExt(p))) assets.push(p);
    else other++;
  }
  return { textures: [...textures], assets, other };
}

function multiInspectorWanted() {
  if (!state.multiSelected || state.multiSelected.size < 2) return false;
  // ⚙ Properties covers any files, Unity's or not (27-file-props.js renderMultiFileProps).
  if (typeof filePropsWanted === 'function' && filePropsWanted() && multiSelectedPaths().size >= 2) return true;
  const t = multiUnityTargets();
  return t.textures.length + t.assets.length > 0;
}

// selectFile is showing one file again.
function multiInspectorLeave() { _multi.shown = false; _multi.sig = null; }

async function updateMultiInspector(force) {
  const box = document.getElementById('diff-content');
  if (!box) return;
  if (!multiInspectorWanted()) {
    if (!_multi.shown) return;
    multiInspectorLeave();
    // Back to one file: show it (the one left selected, else the one shown before).
    const one = state.multiSelected.size === 1 || (state.multiSelected.size && !state.selectedFile) ? [...state.multiSelected][0] : null;
    state.diffRenderedKey = null;
    if (one) { const i = one.indexOf(':'); return selectFile(one.slice(i + 1), one.slice(0, i) === 'staged'); }
    if (state.selectedFile) return selectFile(state.selectedFile, state.selectedFileStaged);
    box.innerHTML = `<div class="empty-state"><div class="empty-icon">⚔</div><p>Select a file to behold its changes.</p></div>`;
    $('#diff-header-label').textContent = 'No file selected';
    return;
  }
  const propsMode = typeof filePropsWanted === 'function' && filePropsWanted();
  const sig = (propsMode ? 'props\n' : '') + [...state.multiSelected].sort().join('\n');
  if (_multi.shown && _multi.sig === sig && !force) return;
  if (_multi.shown && force && unityEditBusy()) return;   // never wipe a half-made edit
  // ⚙ Properties: every selected file's properties at once, as Unity's multi-object editing.
  if (propsMode) {
    const inPlace = _multi.shown && _multi.sig === sig && !!box.querySelector('.fprops-multi');
    _multi.shown = true;
    _multi.sig = sig;
    state.diffRenderedKey = 'unity-multi';
    $('#diff-header-label').textContent = `◈ ${multiSelectedPaths().size} files selected`;
    return renderMultiFileProps([...multiSelectedPaths().keys()], inPlace);
  }
  // The same selection again (the watcher, after an edit here): refresh the sections in
  // place, old content showing until the new arrives, rather than flashing a spinner.
  if (_multi.shown && _multi.sig === sig && box.querySelector('.umulti')) {
    const seq = ++_multi.seq;
    const t = multiUnityTargets();
    const texHost = box.querySelector('.umulti .utex-host');
    const assetHost = box.querySelector('.umulti .umulti-assets');
    if (texHost && t.textures.length) mountTextureEditor(texHost, t.textures);
    if (assetHost && t.assets.length) await loadMultiAssets(assetHost, t.assets, seq);
    return;
  }
  const prevScroll = _multi.shown ? box.scrollTop : 0;
  _multi.shown = true;
  _multi.sig = sig;
  state.diffRenderedKey = 'unity-multi';
  const seq = ++_multi.seq;
  const t = multiUnityTargets();
  const n = multiSelectedPaths().size;
  $('#diff-header-label').textContent = `◈ ${n} files selected`;
  const chip = (k, label) => (k ? `<span class="sdu-chip">${k} ${label}</span>` : '');
  box.innerHTML = `<div class="umulti">` +
    `<div class="umulti-head"><span class="imgu-title">Unity inspector</span><span class="umulti-n">${n} files selected</span>` +
      chip(t.textures.length, t.textures.length === 1 ? 'texture' : 'textures') + chip(t.assets.length, t.assets.length === 1 ? 'asset' : 'assets') +
      (t.other ? `<span class="sdu-chip quiet" title="Scripts, deleted files and anything else with no Unity properties">${t.other} other not shown</span>` : '') +
      `<span class="uedit-hint" title="Edits write the working-tree files; Unity picks them up when it next has focus.">✎ editable</span></div>` +
    (t.textures.length ? `<section class="umulti-sec"><div class="umulti-sec-title">Texture import settings</div><div class="utex-host"></div></section>` : '') +
    (t.assets.length ? `<section class="umulti-sec"><div class="umulti-sec-title">Changed properties — set them in every selected asset at once</div>` +
      `<div class="umulti-assets"><div class="smartdiff-load"><span class="loading"></span> Comparing ${t.assets.length} asset${t.assets.length === 1 ? '' : 's'}…</div></div></section>` : '') +
  `</div>`;
  box.scrollTop = prevScroll;
  const texHost = box.querySelector('.utex-host');
  if (texHost) mountTextureEditor(texHost, t.textures);
  const assetHost = box.querySelector('.umulti-assets');
  if (assetHost) await loadMultiAssets(assetHost, t.assets, seq);
  if (seq === _multi.seq) box.scrollTop = prevScroll;
}

async function loadMultiAssets(host, paths, seq) {
  const r = await gs.unityMultiAssets(paths);
  if (seq !== _multi.seq || !host.isConnected) return;
  // A value being typed in the old rows wins over a fresh comparison.
  if (host.querySelector('.uedit-open, .uedit-saving')) return;
  const oldFilter = host.querySelector('.uall-filter');
  const keepFilter = oldFilter ? oldFilter.value : '';
  if (!r.ok) { host.innerHTML = `<div class="imgdiff-error">${escapeHtml(r.error)}</div>`; return; }
  const { rows, truncated, ambiguous, errors, skipped } = r.data;
  const refs = { assetPaths: r.data.assetPaths || {}, objectNames: {} };
  const notes = [];
  if (errors.length) notes.push(`${errors.length} left out: ` + errors.slice(0, 4).map(e => `<span title="${ueditAttr(e.error)}">${escapeHtml(e.path.split('/').pop())}</span>`).join(', ') + (errors.length > 4 ? '…' : ''));
  if (skipped) notes.push(`only the first ${paths.length - skipped} assets are compared`);
  if (ambiguous) notes.push(`${ambiguous} match${ambiguous === 1 ? '' : 'es'} skipped where a name meant more than one object in a file`);
  if (truncated) notes.push('the list stops at the first 400 properties');
  if (!rows.length) {
    host.innerHTML = `<div class="sdiff-note">No property changed in the selected assets${errors.length === paths.length ? '' : ' (compared with HEAD)'}.</div>` +
      (notes.length ? `<div class="sdiff-note">${notes.join(' · ')}</div>` : '');
    return;
  }
  const short = (p) => p.split('/').pop();
  // One block per object and component, as the single-file inspector draws them.
  const blocks = new Map();
  rows.forEach((row, i) => {
    const k = row.object + '\u0000' + row.component;
    if (!blocks.has(k)) blocks.set(k, { object: row.object, component: row.component, rows: [] });
    blocks.get(k).rows.push([row, i]);
  });
  const cellHtml = (row) => {
    const vals = new Set(row.entries.map(e => e.value));
    if (vals.size === 1) return prettyUnityValue(row.entries[0].value, refs);
    return `<span class="umulti-mixed">— ${vals.size} values</span>`;
  };
  const tip = (row) => row.entries.map(e => `${short(e.path)}: ${e.value}${e.changed ? '  (changed)' : ''}`).join('\n');
  host.innerHTML =
    `<input type="search" class="uall-filter commit-search" placeholder="Filter objects, components, properties…" />` +
    [...blocks.values()].map(b =>
      `<details class="sdu-comp umulti-block" open data-search="${ueditAttr((b.object + ' ' + b.component).toLowerCase())}"><summary>` +
        `<span class="sdu-path">${escapeHtml(b.object)}</span><span class="sdu-ctype">${escapeHtml(b.component)}</span></summary>` +
        `<table class="sdu-props">${b.rows.map(([row, i]) => {
          const editable = row.entries.every(e => ueditKind(e.value, row.prop));
          const changed = row.entries.filter(e => e.changed).length;
          return `<tr data-search="${ueditAttr((row.prop + ' ' + prettyUnityProp(row.prop)).toLowerCase())}">` +
            `<td class="sdu-prop" title="${ueditAttr(row.prop)}">${escapeHtml(prettyUnityProp(row.prop))}</td>` +
            `<td class="sdu-after umulti-val"${editable ? ` data-umulti="${i}" title="Click to set in all ${row.entries.length}"` : ''}>${cellHtml(row)}</td>` +
            `<td class="umulti-files" title="${ueditAttr(tip(row))}">${row.entries.length} of ${paths.length}${changed < row.entries.length ? ` · ${changed} changed` : ''}</td></tr>`;
        }).join('')}</table></details>`).join('') +
    (notes.length ? `<div class="sdiff-note">${notes.join(' · ')}</div>` : '');

  const filter = host.querySelector('.uall-filter');
  filter.oninput = () => {
    const terms = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    host.querySelectorAll('.umulti-block').forEach(b => {
      let any = false;
      b.querySelectorAll('tr[data-search]').forEach(tr => {
        const ok = terms.every(t => (b.dataset.search + ' ' + tr.dataset.search).includes(t));
        tr.style.display = ok ? '' : 'none';
        any = any || ok;
      });
      b.style.display = any ? '' : 'none';
    });
  };
  if (keepFilter) { filter.value = keepFilter; filter.oninput(); }

  host.onclick = (e) => {
    const cell = e.target.closest('[data-umulti]');
    if (!cell || cell.classList.contains('uedit-open') || cell.classList.contains('uedit-saving')) return;
    const row = rows[Number(cell.dataset.umulti)];
    const vals = new Set(row.entries.map(x => x.value));
    const mixed = vals.size > 1;
    ueditOpen(cell, {
      value: row.entries[0].value, prop: row.prop, mixed,
      onCommit: async (v) => {
        // A vector typed only in part (mixed) keeps each file's other components.
        const valueFor = (entry) => {
          if (typeof v === 'string') return v;
          const k = ueditKind(entry.value, row.prop);
          const own = new Map(k && k.parts ? k.parts : []);
          for (const [key, typed] of v.partial) if (typed !== '') own.set(key, typed);
          return `{${[...own].map(([key, x]) => `${key}: ${x}`).join(', ')}}`;
        };
        const byPath = new Map();
        for (const entry of row.entries) {
          if (!byPath.has(entry.path)) byPath.set(entry.path, []);
          byPath.get(entry.path).push({ doc: entry.doc, prop: entry.prop, value: valueFor(entry), expect: entry.value });
        }
        const files = [...byPath].map(([path, edits]) => ({ path, edits }));
        const res = await withLoading(`Setting ${prettyUnityProp(row.prop)} in ${files.length} file${files.length === 1 ? '' : 's'}`,
          () => ueditWrite(files), { local: true });
        let ok = 0;
        const fails = [];
        res.forEach((f, fi) => f.results.forEach((x, xi) => {
          const entry = row.entries.find(en => en.path === f.path && en.prop === files[fi].edits[xi].prop);
          if (x.ok) { ok++; if (entry) entry.value = files[fi].edits[xi].value; } else fails.push(`${short(f.path)}: ${x.error}`);
        }));
        if (fails.length) showToast(`Set in ${ok}; ${fails.length} not written — ${fails[0]}`, 'error', 9000);
        else showToast(`Set in ${ok} file${ok === 1 ? '' : 's'}`, 'success', 2500);
        return cellHtml(row);
      },
    });
  };
}

// The watcher must not redraw over a value being typed, an editor mid-save, or import
// settings changed but not applied (14-watch.js refreshWouldDisturbUser).
// An open editor counts whether or not it has focus: the window loses focus when the user
// switches to Unity mid-edit, and the value they were typing must still be there on return.
function unityEditBusy() {
  const a = document.activeElement;
  if (a && a.closest && a.closest('.utex') && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return true;
  return !!document.querySelector('.uedit-open, .uedit-saving, .utex.dirty');
}

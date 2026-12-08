// Editing Unity YAML in place: scenes, prefabs, materials and .meta files.
//
// The smart diff names every value by a flattened key (`m_LocalPosition`,
// `m_SavedProperties.m_Floats[3]._Metallic`, `override m_Name @123`). Editing one means finding
// the line that key came from and replacing *only its value* — nothing is re-serialized, so
// the rest of the file stays byte-for-byte what Unity wrote (line endings included) and the
// resulting git diff is exactly the edit. Keys are located by the same flattenDocument the diff
// used, so the two can never disagree about which line `m_Floats[3]` is.
//
// Also here: the multi-file view's rows — one property found across several assets — which
// is what lets a selection of materials or prefabs be edited together.
'use strict';

const { DOC_HEADER, flattenDocument, diffUnity, hierarchyNodeOf, hierarchyOf, fileIdOf, baseName } = require('./smart-diff');

// ---------- Values ----------

// A string → how Unity would write it. Plain when that reads back as the same string; else a
// double-quoted scalar with escapes. Non-ASCII is escaped (\uXXXX, a surrogate pair as two)
// because that is how Unity itself writes it — so an edit does not reformat the line.
function encodeYamlScalar(v) {
  const s = String(v);
  if (s === '') return '';
  const plain = /^[\x20-\x7e]+$/.test(s) && !/^[\s\-?:,[\]{}#&*!|>'"%@`]/.test(s) &&
    !/\s$/.test(s) && !s.includes(': ') && !s.includes(' #') && !/:$/.test(s);
  if (plain) return s;
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else if (c < 0x20 || c === 0x7f) out += '\\x' + c.toString(16).padStart(2, '0');
    else if (c > 0x7e) {
      for (let i = 0; i < ch.length; i++) out += '\\u' + ch.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
    } else out += ch;
  }
  return out + '"';
}

const isFlow = (v) => typeof v === 'string' && /^[{[]/.test(v);
// A flow value the user may write back raw: one line, brackets matched, nothing after.
function validFlow(v) {
  if (!/^\{.*\}$|^\[.*\]$/.test(v) || /[\r\n]/.test(v)) return false;
  let depth = 0;
  for (const c of v) {
    if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') { depth--; if (depth < 0) return false; }
  }
  return depth === 0;
}

// ---------- Locating ----------

function splitText(text) {
  const s = String(text);
  return { lines: s.split('\n').map(l => l.replace(/\r$/, '')), eol: /\r\n/.test(s) ? '\r\n' : '\n' };
}

// The line range of one `--- !u!<class> &<id>` document: [start, end) with `start` the header.
// `doc` null means the whole file is one document (a .meta).
function docRange(lines, doc) {
  if (doc == null) return { start: -1, end: lines.length };
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const h = DOC_HEADER.exec(lines[i]);
    if (!h) continue;
    if (start >= 0) return { start, end: i };
    if (h[2] === String(doc)) start = i;
  }
  return start >= 0 ? { start, end: lines.length } : null;
}

// One document's keys as the diff names them (the class line stripped, `Transform.` gone),
// with their decoded values and absolute locations.
function locateDoc(lines, range, isDoc) {
  const body = lines.slice(range.start + 1, range.end);
  const raw = new Map();
  const values = flattenDocument(body, raw);
  const type = isDoc && body.length ? body[0].replace(/:\s*$/, '').trim() : null;
  const strip = (k) => (type && k.startsWith(type + '.') ? k.slice(type.length + 1) : k);
  const locs = new Map(), props = new Map();
  for (const [k, l] of raw) locs.set(strip(k), Object.assign({}, l, { line: l.line + range.start + 1, end: l.end + range.start + 1 }));
  for (const [k, v] of values) props.set(strip(k), v);
  return { type, locs, props };
}

// `override <propertyPath> @<target>` (lib/smart-diff.js's re-keying) → the real key of that
// override's value in m_Modification.m_Modifications.
function overrideKey(prop, props) {
  const m = /^override (\S+)(?: @(-?\d+))?$/.exec(prop);
  if (!m) return null;
  for (let i = 0; ; i++) {
    const pre = `m_Modification.m_Modifications[${i}].`;
    if (!props.has(pre + 'propertyPath') && !props.has(pre + 'target')) return null;
    if (props.get(pre + 'propertyPath') !== m[1]) continue;
    if (m[2] && fileIdOf(props.get(pre + 'target')) !== m[2]) continue;
    return pre + 'value';
  }
}

// Apply edits to a file's text. `edits`: [{ doc, prop, value, expect }] — `doc` the fileID of
// the document (null for a .meta), `prop` the key as the diff showed it, `value` the new value
// as the user typed it (decoded), `expect` the value they were looking at: when the file no
// longer holds it (Unity saved meanwhile), that edit is refused rather than applied blind.
// Returns { text, results: [{ ok, error? }] } — one result per edit, in order; the text holds
// every edit that succeeded.
function setUnityValues(text, edits) {
  const { lines, eol } = splitText(text);
  const results = edits.map(() => ({ ok: false, error: 'Not applied' }));
  const byDoc = new Map();
  edits.forEach((e, i) => {
    const k = e.doc == null ? '' : String(e.doc);
    if (!byDoc.has(k)) byDoc.set(k, []);
    byDoc.get(k).push(i);
  });
  const writes = new Map();   // line → { loc, value, idx[] } — the last edit of a key wins
  for (const [k, idxs] of byDoc) {
    const range = docRange(lines, k === '' ? null : k);
    if (!range) { for (const i of idxs) results[i] = { ok: false, error: 'That object is no longer in the file' }; continue; }
    const { locs, props } = locateDoc(lines, range, k !== '');
    for (const i of idxs) {
      const e = edits[i];
      const key = String(e.prop).startsWith('override ') ? overrideKey(e.prop, props) : e.prop;
      const loc = key && locs.get(key);
      if (!loc) { results[i] = { ok: false, error: `Property not found: ${e.prop}` }; continue; }
      if (loc.empty) {
        const parent = [...locs.keys()].some(o => o.startsWith(key + '.') || o.startsWith(key + '['));
        if (parent) { results[i] = { ok: false, error: `${e.prop} holds other properties, not a value` }; continue; }
      }
      const current = loc.empty ? '' : props.get(key);
      if (e.expect != null && !sameValue(current, e.expect)) {
        results[i] = { ok: false, error: `${e.prop} changed on disk since it was shown (now ${current}) — not overwritten` };
        continue;
      }
      const value = e.value == null ? '' : String(e.value);
      let encoded;
      if (isFlow(current)) {
        if (!validFlow(value)) { results[i] = { ok: false, error: `${e.prop} must stay a ${current[0]}…${current[0] === '{' ? '}' : ']'} value` }; continue; }
        encoded = value;
      } else encoded = encodeYamlScalar(value);
      const prev = writes.get(loc.line);
      writes.set(loc.line, { loc, encoded, idx: (prev ? prev.idx : []).concat(i) });
    }
  }
  // Bottom-up, so removing a value's continuation lines never moves a line still to write.
  for (const w of [...writes.values()].sort((a, b) => b.loc.line - a.loc.line)) {
    const { loc, encoded } = w;
    const line = lines[loc.line];
    const head = loc.empty ? line.slice(0, loc.col) + ' ' : line.slice(0, loc.col);
    lines.splice(loc.line, loc.end - loc.line + 1, head + encoded);
    for (const i of w.idx) results[i] = { ok: true };
  }
  return { text: lines.join(eol), results };
}

// "", '' and "" all mean empty, as the diff shows them.
const emptyish = (v) => v == null || v === '' || v === "''" || v === '""';
const sameValue = (a, b) => (emptyish(a) && emptyish(b)) || String(a) === String(b);

// ---------- One file, read for the inspector ----------

// What the inspector calls a component: the script's name for a MonoBehaviour, else the type.
function docLabel(d, guidPaths) {
  if (d.type === 'MonoBehaviour' && d.scriptGuid) {
    const p = guidPaths[d.scriptGuid];
    return p ? baseName(p) : `MonoBehaviour (script ${d.scriptGuid.slice(0, 8)}…)`;
  }
  if (d.type === 'PrefabInstance') {
    const p = d.prefabGuid && guidPaths[d.prefabGuid];
    return p ? `Prefab instance of ${baseName(p)}` : 'Prefab instance';
  }
  return d.type;
}

// Every document that makes up one hierarchy node (a GameObject and its components, or a
// prefab instance) — or the one document `node` names, for objects outside the hierarchy.
// Props are capped per component; `total` says how many there were.
function objectDocs(docs, node, guidPaths = {}, maxProps = 600) {
  const out = [];
  for (const d of docs.values()) {
    const owner = hierarchyNodeOf(docs, d.id) || d.id;
    if (d.id !== String(node) && owner !== String(node)) continue;
    if (d.stripped) continue;   // a stripped document holds no properties of its own
    const props = [...d.props].filter(([k]) => !/^(m_Component|m_Children)(\[|\.|$)|^serializedVersion$/.test(k));
    out.push({ id: d.id, type: docLabel(d, guidPaths), self: d.id === String(node), total: props.length, props: props.slice(0, maxProps) });
  }
  // Components in the order Unity's inspector lists them: the GameObject's own m_Component
  // list (Transform first, as Unity keeps it); anything it does not name after, by type.
  const self = docs.get(String(node));
  const order = new Map();
  if (self && self.props) {
    for (const [k, v] of self.props) {
      const m = /^m_Component\[(\d+)\]/.exec(k);
      const id = m && /\{fileID: (-?\d+)/.exec(v);
      if (id && !order.has(id[1])) order.set(id[1], Number(m[1]));
    }
  }
  const rank = (c) => (order.has(c.id) ? order.get(c.id) : Infinity);
  out.sort((a, b) => (b.self - a.self) || (rank(a) - rank(b)) || a.type.localeCompare(b.type));
  return out;
}

// ---------- Several files: one property across all of them ----------

// Material properties are lists of one-key maps (`m_Floats[3]._Metallic`), so the index is
// positional and differs between two materials holding the same property. Matching across
// files drops it.
const normProp = (p) => String(p).replace(/^(m_SavedProperties\.m_(?:TexEnvs|Floats|Colors|Ints))\[\d+\]\./, '$1.');

// Where each document of one file sits, as a key that means the same thing in another file:
// the object's path in the hierarchy (a prefab's root dropped — it is named after the file),
// or the document's type for an object with no place in it (a material). Plus the component.
function assetIndex(docs, guidPaths, isPrefab) {
  const h = hierarchyOf(docs);
  const name = (id) => {
    const d = docs.get(id);
    if (!d) return '?';
    if (d.name) return d.name;
    if (d.stripped && d.prefabInstance && docs.get(d.prefabInstance) && docs.get(d.prefabInstance).name) return docs.get(d.prefabInstance).name;
    if (d.type === 'PrefabInstance' && d.prefabGuid && guidPaths[d.prefabGuid]) return baseName(guidPaths[d.prefabGuid]);
    return d.type;
  };
  const pathOf = (id) => {
    const parts = [name(id)];
    let n = h.nodes.get(id), guard = 0;
    while (n && n.parent && guard++ < 256) { parts.unshift(name(n.parent)); n = h.nodes.get(n.parent); }
    return parts;
  };
  const info = new Map();     // doc id → { obj, comp }
  const byKey = new Map();    // obj|comp → [doc id]
  for (const d of docs.values()) {
    if (d.stripped) continue;
    const owner = hierarchyNodeOf(docs, d.id) || d.id;
    let obj;
    if (h.nodes.has(owner)) {
      const parts = pathOf(owner);
      obj = isPrefab ? (parts.slice(1).join('/') || '(root)') : parts.join('/');
    } else obj = d.type;
    const comp = docLabel(d, guidPaths);
    info.set(d.id, { obj, comp });
    const k = obj + '|' + comp;
    if (!byKey.has(k)) byKey.set(k, []);
    byKey.get(k).push(d.id);
  }
  return { info, byKey };
}

// files: [{ path, before: Map|null, after: Map, guidPaths }] (parsed by parseUnityYaml).
// → { rows: [{ key, object, component, prop, entries: [{ path, doc, prop, value, changed }] }],
//     truncated, ambiguous }
// A row is a property that changed in at least one file; its entries are every selected file
// holding that same property — changed there or not — so one edit can set it everywhere.
// A file where the object|component pair names more than one document (two BoxColliders, two
// siblings of one name) is left out of that row and counted in `ambiguous`: guessing which one
// was meant would edit the wrong object.
function multiAssetRows(files, { maxRows = 400 } = {}) {
  const idx = files.map(f => assetIndex(f.after, f.guidPaths || {}, /\.prefab$/i.test(f.path)));
  const rows = new Map();
  files.forEach((f, fi) => {
    const d = diffUnity(f.before, f.after, { guidPaths: f.guidPaths || {}, maxGroups: 2000, maxChanges: 400, maxTreeNodes: 0 });
    for (const g of d.groups) for (const c of g.components) {
      if (c.status === 'removed') continue;
      const where = idx[fi].info.get(c.id);
      if (!where) continue;
      for (const ch of c.changes) {
        if (ch.after == null) continue;
        const prop = normProp(ch.prop);
        const key = where.obj + '|' + where.comp + '|' + prop;
        if (!rows.has(key)) rows.set(key, { key, object: where.obj, component: where.comp, prop, changedIn: new Set() });
        rows.get(key).changedIn.add(fi);
      }
    }
  });
  let ambiguous = 0;
  const normCache = new Map();
  const normKeys = (doc) => {
    if (!normCache.has(doc)) {
      const m = new Map();
      for (const k of doc.props.keys()) { const n = normProp(k); if (!m.has(n)) m.set(n, k); }
      normCache.set(doc, m);
    }
    return normCache.get(doc);
  };
  const out = [];
  const sorted = [...rows.values()].sort((a, b) => a.object.localeCompare(b.object) || a.component.localeCompare(b.component) || a.prop.localeCompare(b.prop));
  for (const r of sorted.slice(0, maxRows)) {
    const entries = [];
    files.forEach((f, fi) => {
      const ids = idx[fi].byKey.get(r.object + '|' + r.component) || [];
      if (ids.length > 1) { ambiguous++; return; }
      if (!ids.length) return;
      const doc = f.after.get(ids[0]);
      const real = normKeys(doc).get(r.prop);
      if (!real) return;
      entries.push({ path: f.path, doc: doc.id, prop: real, value: doc.props.get(real), changed: r.changedIn.has(fi) });
    });
    if (entries.length) out.push({ key: r.key, object: r.object, component: r.component, prop: r.prop, entries });
  }
  return { rows: out, truncated: rows.size > maxRows, ambiguous };
}

// Every property several files have in common, as Unity's multi-object editing shows them:
// only objects and components present (once) in every file, and only properties every one of
// them holds — whether or not anything changed. Each row carries every file's own key, doc and
// value, so one edit can be written to all of them and a value that differs reads as mixed.
//
// files: [{ path, docs: Map }] (scenes, prefabs, assets — parseUnityYaml) or
//        [{ path, meta: components }] (.meta files — metaComponents, keys whole, doc '').
// → { groups: [{ object, component, strip, rows: [{ prop, entries: [{ path, doc, prop, value }] }] }],
//     truncated, ambiguous }
// Order follows the first file: its hierarchy, each object's components in Unity's order.
const MULTI_SKIP = /^(m_Component|m_Children)(\[|\.|$)|^serializedVersion$/;
function multiAllProps(files, { guidPaths = {}, maxRows = 4000 } = {}) {
  if (!files.length) return { groups: [], truncated: false, ambiguous: 0 };
  let ambiguous = 0;
  // One "unit" per object|component: { key, object, component, strip, props: Map(norm → [real, value]), doc }.
  const unitsOf = (f) => {
    const out = new Map();
    if (f.meta) {
      for (const c of f.meta) {
        const props = new Map();
        for (const [k, v] of c.props) props.set(k, [k, v]);
        out.set(c.type, { key: c.type, object: 'Import Settings', component: c.type, strip: c.strip || '', props, doc: '' });
      }
      return out;
    }
    const idx = assetIndex(f.docs, guidPaths, /\.prefab$/i.test(f.path));
    for (const [key, ids] of idx.byKey) {
      if (ids.length > 1) { out.set(key, null); continue; }
      const d = f.docs.get(ids[0]);
      const props = new Map();
      for (const [k, v] of d.props) {
        if (MULTI_SKIP.test(k)) continue;
        const n = normProp(k);
        if (!props.has(n)) props.set(n, [k, v]);
      }
      const { obj, comp } = idx.info.get(d.id);
      out.set(key, { key, object: obj, component: comp, strip: '', props, doc: d.id });
    }
    return out;
  };
  const all = files.map(unitsOf);
  // The first file's order: objects as its hierarchy lists them, components as Unity does.
  let order = [...all[0].keys()];
  if (files[0].docs) {
    const idx0 = assetIndex(files[0].docs, guidPaths, /\.prefab$/i.test(files[0].path));
    const seen = new Set();
    order = [];
    for (const o of fileObjectList(files[0].docs, guidPaths)) {
      for (const c of objectDocs(files[0].docs, o.id, guidPaths, 0)) {
        const w = idx0.info.get(c.id);
        const k = w && w.obj + '|' + w.comp;
        if (k && !seen.has(k)) { seen.add(k); order.push(k); }
      }
    }
    for (const k of all[0].keys()) if (!seen.has(k)) order.push(k);
  }
  const groups = [];
  let rows = 0, truncated = false;
  for (const key of order) {
    const units = all.map(u => u.get(key));
    if (units.some(u => u === null)) { ambiguous++; continue; }
    if (units.some(u => !u)) continue;
    const g = { object: units[0].object, component: units[0].component, strip: units[0].strip, rows: [] };
    for (const [n] of units[0].props) {
      if (!units.every(u => u.props.has(n))) continue;
      if (rows >= maxRows) { truncated = true; break; }
      g.rows.push({ prop: n, entries: units.map((u, i) => { const [real, value] = u.props.get(n); return { path: files[i].path, doc: u.doc, prop: real, value }; }) });
      rows++;
    }
    if (g.rows.length) groups.push(g);
    if (truncated) break;
  }
  return { groups, truncated, ambiguous };
}

// ---------- One file, whole (the ⚙ Properties view) ----------

// Does the text hold `--- !u!` documents? A .meta (and a few settings files) is one plain
// YAML map instead, read by metaComponents.
const hasDocs = (text) => /^--- !u!/m.test(String(text || ''));

// Every object in a parsed asset, as the Properties view lists them: the hierarchy depth-first
// in Unity's order, then everything outside it (a material, RenderSettings, a clip) in file
// order. Each is an owner as objectDocs understands `node`, so expanding one asks
// objectDocs for exactly its documents. → [{ id, name, kind, depth, parent, comps, props }]
function fileObjectList(docs, guidPaths = {}) {
  const owners = new Map();
  for (const d of docs.values()) {
    if (d.stripped) continue;
    const owner = hierarchyNodeOf(docs, d.id) || d.id;
    if (!owners.has(owner)) owners.set(owner, { id: owner, comps: [], props: 0 });
    const o = owners.get(owner);
    o.props += d.props.size;
    if (d.id !== owner || d.type !== 'GameObject') o.comps.push(docLabel(d, guidPaths));
  }
  const nameOf = (id) => {
    const d = docs.get(id);
    if (!d) return '?';
    if (d.name) return d.name;
    return docLabel(d, guidPaths);
  };
  const kindOf = (id) => {
    const d = docs.get(id);
    if (!d) return '';
    return d.type === 'PrefabInstance' ? 'Prefab instance' : d.type;
  };
  const h = hierarchyOf(docs);
  const children = new Map();
  const roots = [];
  for (const [id, n] of h.nodes) {
    if (!owners.has(id)) continue;
    const p = n.parent && h.nodes.has(n.parent) && owners.has(n.parent) ? n.parent : null;
    if (!p) roots.push(id);
    else { if (!children.has(p)) children.set(p, []); children.get(p).push(id); }
  }
  const order = (ids) => ids.sort((a, b) => (h.index.has(a) ? h.index.get(a) : 1e9) - (h.index.has(b) ? h.index.get(b) : 1e9));
  const out = [];
  const seen = new Set();
  const walk = (id, depth, parent) => {
    if (seen.has(id)) return;   // a broken file whose parents loop must still end
    seen.add(id);
    const o = owners.get(id);
    out.push({ id, name: nameOf(id), kind: kindOf(id), depth, parent, comps: o.comps.slice(0, 16), props: o.props, inHierarchy: true });
    const path = parent ? parent + '/' + nameOf(id) : nameOf(id);
    for (const c of order(children.get(id) || [])) walk(c, depth + 1, path);
  };
  for (const r of order(roots)) walk(r, 0, '');
  for (const [id, o] of owners) {
    if (seen.has(id)) continue;
    out.push({ id, name: nameOf(id), kind: kindOf(id), depth: 0, parent: '', comps: o.comps.slice(0, 16), props: o.props, inHierarchy: false });
  }
  return out;
}

// A .meta (or any document-less Unity YAML) as inspector components: the importer's map
// (`TextureImporter`, `ModelImporter`, …) is one, the file's own scalars (fileFormatVersion,
// guid, timeCreated) another. Keys stay whole — `doc` is null for these files, so the writer
// needs `ModelImporter.materials.materialImportMode` — and `strip` is what the view drops.
// Empty values (`assetBundleName:`) are included as '' — they are properties too, and the
// ones people most often set — but a key that only holds other keys is not.
function metaComponents(text, maxProps = 2000) {
  const { lines } = splitText(text);
  const locs = new Map();
  const values = flattenDocument(lines, locs);
  const keys = [...locs.keys()];
  const all = [];
  const listed = new Set();
  keys.forEach((k, i) => {
    if (values.has(k)) { all.push([k, values.get(k)]); listed.add(k); return; }
    if (!locs.get(k).empty) return;
    const next = keys[i + 1];
    if (next && (next.startsWith(k + '.') || next.startsWith(k + '['))) return;
    all.push([k, '']);
    listed.add(k);
  });
  for (const [k, v] of values) if (!listed.has(k)) all.push([k, v]);
  const groups = new Map();
  for (const [k, v] of all) {
    const seg = /^[^.[]+/.exec(k)[0];
    const g = seg === k ? 'File' : seg;
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push([k, v]);
  }
  const out = [];
  for (const [type, props] of groups) {
    out.push({ id: '', type, strip: type === 'File' ? '' : type + '.', self: type !== 'File', total: props.length, props: props.slice(0, maxProps) });
  }
  out.sort((a, b) => (b.self - a.self));
  return out;
}

module.exports = { encodeYamlScalar, setUnityValues, docRange, locateDoc, objectDocs, docLabel, normProp, multiAssetRows, multiAllProps, hasDocs, fileObjectList, metaComponents };

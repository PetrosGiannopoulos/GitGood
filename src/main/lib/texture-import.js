// Unity texture import settings, read from a texture's .meta file.
//
// A texture's pixels in git are only the source. What a build actually ships is decided by
// the TextureImporter block of `<texture>.meta`: a max size per platform, a compression
// format, power-of-two rescaling. A 4096² PNG capped at 1024 is a 1024² texture in the
// game, and a commit that only lowers the cap changes nothing but the .meta. This module
// reads that block into plain values, with display names, and lists what changed between
// two versions of it. main.js does the reading; the renderer computes imported sizes,
// because only it knows the source dimensions (it decoded the images).
'use strict';

const { flattenDocument } = require('./smart-diff');

// TextureImporterType. 0 doubles as the old "Image", 1 as "Bump"; 3 and 5 are obsolete.
const TEXTURE_TYPE = {
  0: 'Default', 1: 'Normal map', 2: 'Editor GUI and Legacy GUI', 3: 'Cubemap', 4: 'Cookie', 5: 'Advanced',
  6: 'Lightmap', 7: 'Cursor', 8: 'Sprite (2D and UI)', 10: 'Single Channel', 11: 'Shadowmask', 12: 'Directional Lightmap',
};
const NPOT = { 0: 'None', 1: 'To nearest', 2: 'To larger', 3: 'To smaller' };
const COMPRESSION = { 0: 'None', 1: 'Normal Quality', 2: 'High Quality', 3: 'Low Quality' };
const FILTER = { 0: 'Point', 1: 'Bilinear', 2: 'Trilinear' };
const SPRITE_MODE = { 0: 'None', 1: 'Single', 2: 'Multiple', 3: 'Polygon' };
// TextureImporterFormat: the explicit formats a platform override can pick.
const FORMAT = {
  '-1': 'Automatic', 1: 'Alpha 8', 2: 'ARGB 16', 3: 'RGB 24', 4: 'RGBA 32', 5: 'ARGB 32', 7: 'RGB 16', 9: 'R 16',
  10: 'RGB Compressed DXT1', 12: 'RGBA Compressed DXT5', 13: 'RGBA 16', 24: 'RGB HDR Compressed BC6H',
  25: 'RGB(A) Compressed BC7', 26: 'R Compressed BC4', 27: 'RG Compressed BC5', 28: 'RGB Crunched DXT1',
  29: 'RGBA Crunched DXT5', 30: 'RGB Compressed PVRTC 2 bits', 31: 'RGBA Compressed PVRTC 2 bits',
  32: 'RGB Compressed PVRTC 4 bits', 33: 'RGBA Compressed PVRTC 4 bits', 34: 'RGB Compressed ETC 4 bits',
  45: 'RGB Compressed ETC2 4 bits', 46: 'RGB + 1-bit Alpha Compressed ETC2 4 bits', 47: 'RGBA Compressed ETC2 8 bits',
  48: 'RGB(A) Compressed ASTC 4×4', 49: 'RGB(A) Compressed ASTC 5×5', 50: 'RGB(A) Compressed ASTC 6×6',
  51: 'RGB(A) Compressed ASTC 8×8', 52: 'RGB(A) Compressed ASTC 10×10', 53: 'RGB(A) Compressed ASTC 12×12',
  54: 'RGBA Compressed ASTC 4×4', 55: 'RGBA Compressed ASTC 5×5', 56: 'RGBA Compressed ASTC 6×6',
  57: 'RGBA Compressed ASTC 8×8', 58: 'RGBA Compressed ASTC 10×10', 59: 'RGBA Compressed ASTC 12×12',
  62: 'RG 16', 63: 'R 8', 64: 'RGB Crunched ETC', 65: 'RGBA Crunched ETC2',
};
// buildTarget → the tab name Unity's inspector uses.
const PLATFORM = {
  DefaultTexturePlatform: 'Default', Standalone: 'PC, Mac & Linux', Android: 'Android', iPhone: 'iOS',
  WebGL: 'WebGL', tvOS: 'tvOS', Server: 'Dedicated Server', WindowsStoreApps: 'Universal Windows',
  PS4: 'PS4', PS5: 'PS5', XboxOne: 'Xbox One', GameCoreXboxOne: 'Xbox One (GDK)',
  GameCoreXboxSeries: 'Xbox Series', Switch: 'Nintendo Switch', VisionOS: 'visionOS', LinuxHeadlessSimulation: 'Linux Headless',
};

const named = (table, v) => (v == null ? null : (table[v] || `#${v}`));

// The format a platform ends up with, as the inspector words it: an explicit format when one
// is set, else the compression level Unity chooses a format from automatically.
function formatLabel(p) {
  const base = p.format != null && p.format !== -1 ? named(FORMAT, p.format) : `Automatic · ${named(COMPRESSION, p.compression) || 'Normal Quality'}`;
  return p.crunched ? base + ' · Crunch' : base;
}

// `.meta` text → settings, or null when it holds no TextureImporter (a script's .meta, a
// folder's, a model's). `platforms` lists only the non-default build targets.
function parseTextureImport(text) {
  const lines = String(text || '').split('\n').map(l => l.replace(/\r$/, ''));
  const start = lines.findIndex(l => /^TextureImporter:\s*$/.test(l));
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i++) if (/^\S/.test(lines[i])) { end = i; break; }
  const props = flattenDocument(lines.slice(start, end));
  const get = (k) => props.get('TextureImporter.' + k);
  const num = (k) => { const v = get(k); return v == null || v === '' || isNaN(Number(v)) ? null : Number(v); };

  const all = [];
  for (let i = 0; get(`platformSettings[${i}].buildTarget`) != null; i++) {
    const pre = `platformSettings[${i}].`;
    const p = {
      target: get(pre + 'buildTarget'),
      maxTextureSize: num(pre + 'maxTextureSize'),
      format: num(pre + 'textureFormat'),
      compression: num(pre + 'textureCompression'),
      quality: num(pre + 'compressionQuality'),
      crunched: num(pre + 'crunchedCompression') === 1,
      overridden: num(pre + 'overridden') === 1,
    };
    p.name = PLATFORM[p.target] || p.target;
    p.formatLabel = formatLabel(p);
    all.push(p);
  }
  // The Default tab is a platform entry since Unity 5.5; older files only have the
  // top-level fields, which newer ones still keep in step.
  const def = all.find(p => p.target === 'DefaultTexturePlatform') || {
    target: 'DefaultTexturePlatform', name: 'Default', maxTextureSize: num('maxTextureSize'),
    format: null, compression: num('textureCompression'), crunched: false, overridden: false,
  };
  if (!def.formatLabel) def.formatLabel = formatLabel(def);
  if (def.maxTextureSize == null) def.maxTextureSize = num('maxTextureSize');

  const s = {
    textureType: num('textureType'), spriteMode: num('spriteMode'), npotScale: num('nPOTScale'),
    mipmaps: num('mipmaps.enableMipMap'), sRGB: num('mipmaps.sRGBTexture'), readable: num('isReadable'),
    filterMode: num('textureSettings.filterMode'), alphaIsTransparency: num('alphaIsTransparency'),
    // Only the editor reads these; the diff panel never compared them.
    wrapU: num('textureSettings.wrapU'), wrapV: num('textureSettings.wrapV'), aniso: num('textureSettings.aniso'),
    pixelsPerUnit: num('spritePixelsToUnits'),
    default: def,
    platforms: all.filter(p => p.target !== 'DefaultTexturePlatform'),
  };
  s.typeName = named(TEXTURE_TYPE, s.textureType);
  return s;
}

// What changed between two versions of the settings, worded for a reader:
// [{ label, before, after }]. Either side may be null (the .meta was added or removed).
// Platform overrides are compared only while switched on — an override that is off keeps
// its old values in the file, and Unity ignores them.
function diffTextureImport(a, b) {
  if (!a || !b) return [];
  const out = [];
  const cmp = (label, x, y) => { if (x !== y) out.push({ label, before: x, after: y }); };
  const onOff = (v) => (v == null ? null : v ? 'On' : 'Off');
  cmp('Texture Type', a.typeName, b.typeName);
  if (a.textureType === 8 || b.textureType === 8) cmp('Sprite Mode', named(SPRITE_MODE, a.spriteMode), named(SPRITE_MODE, b.spriteMode));
  cmp('Non-Power of 2', named(NPOT, a.npotScale), named(NPOT, b.npotScale));
  cmp('sRGB (Color Texture)', onOff(a.sRGB), onOff(b.sRGB));
  cmp('Read/Write', onOff(a.readable), onOff(b.readable));
  cmp('Generate Mipmaps', onOff(a.mipmaps), onOff(b.mipmaps));
  cmp('Filter Mode', named(FILTER, a.filterMode), named(FILTER, b.filterMode));
  cmp('Alpha Is Transparency', onOff(a.alphaIsTransparency), onOff(b.alphaIsTransparency));
  cmp('Max Size', a.default.maxTextureSize, b.default.maxTextureSize);
  cmp('Format', a.default.formatLabel, b.default.formatLabel);
  const targets = new Set([...a.platforms, ...b.platforms].map(p => p.target));
  for (const t of targets) {
    const pa = a.platforms.find(p => p.target === t), pb = b.platforms.find(p => p.target === t);
    const on = (p) => !!(p && p.overridden);
    const name = (pb || pa).name;
    if (on(pa) !== on(pb)) {
      out.push({ label: `${name} override`, before: on(pa) ? `${pa.maxTextureSize} · ${pa.formatLabel}` : 'Off',
        after: on(pb) ? `${pb.maxTextureSize} · ${pb.formatLabel}` : 'Off' });
    } else if (on(pa)) {
      cmp(`${name} Max Size`, pa.maxTextureSize, pb.maxTextureSize);
      cmp(`${name} Format`, pa.formatLabel, pb.formatLabel);
    }
  }
  return out;
}

// ---------- Editing ----------
// The editor speaks in fields, not YAML paths, so one change means the same thing in every
// selected texture whatever its .meta's version: `{ field, value, platform? }`.
const FIELD_PATH = {
  textureType: ['textureType'], spriteMode: ['spriteMode'], pixelsPerUnit: ['spritePixelsToUnits'],
  npotScale: ['nPOTScale'], sRGB: ['mipmaps.sRGBTexture'], alphaIsTransparency: ['alphaIsTransparency'],
  readable: ['isReadable'], mipmaps: ['mipmaps.enableMipMap'], filterMode: ['textureSettings.filterMode'],
  aniso: ['textureSettings.aniso'],
  // Unity's Wrap Mode sets U and V; W only matters for 3D textures and is left alone.
  wrapMode: ['textureSettings.wrapU', 'textureSettings.wrapV'],
};
const PLATFORM_FIELD = {
  maxTextureSize: 'maxTextureSize', format: 'textureFormat', compression: 'textureCompression',
  crunched: 'crunchedCompression', quality: 'compressionQuality', overridden: 'overridden',
};
// The Default entry's values that older Unity reads from the top level, kept in step as Unity
// itself does (a pre-5.5 .meta has only those).
const DEFAULT_MIRROR = { maxTextureSize: 'maxTextureSize', quality: 'compressionQuality' };

const lineIndent = (l) => l.length - l.trimStart().length;

// `.meta` text + changes → { text, error } with every change applied, or the first reason it
// could not be. Turning a platform override on where the file has no entry for that platform
// adds one, copied from the Default entry (as Unity does when the tab is first ticked).
function applyTextureChanges(text, changes) {
  const { setUnityValues, locateDoc } = require('./unity-edit');
  let src = String(text);
  const eol = /\r\n/.test(src) ? '\r\n' : '\n';
  const read = () => {
    const lines = src.split('\n').map(l => l.replace(/\r$/, ''));
    return { lines, ...locateDoc(lines, { start: -1, end: lines.length }, false) };
  };
  let doc = read();
  if (!doc.props.has('TextureImporter.textureType') && !doc.locs.has('TextureImporter')) return { error: 'This .meta holds no texture import settings' };
  const platformIndex = (target) => {
    for (let i = 0; doc.props.has(`TextureImporter.platformSettings[${i}].buildTarget`); i++) {
      if (doc.props.get(`TextureImporter.platformSettings[${i}].buildTarget`) === target) return i;
    }
    return -1;
  };
  // Copy the Default entry for `target`, inserted after the last platform entry.
  const addPlatform = (target) => {
    const def = platformIndex('DefaultTexturePlatform');
    if (def < 0) return false;
    const { lines } = doc;
    const itemStart = (i) => {
      let l = doc.locs.get(`TextureImporter.platformSettings[${i}].buildTarget`).line;
      while (l > 0 && !/^\s*- /.test(lines[l])) l--;
      return l;
    };
    // An item's fields are indented past its `- `; the next item or key is not.
    const itemEnd = (start) => {
      const ind = lineIndent(lines[start]);
      let l = start + 1;
      while (l < lines.length && (!lines[l].trim() || lineIndent(lines[l]) > ind)) l++;
      while (l > start + 1 && !lines[l - 1].trim()) l--;   // trailing blank lines are not the item's
      return l;   // exclusive
    };
    let last = 0;
    while (doc.props.has(`TextureImporter.platformSettings[${last + 1}].buildTarget`)) last++;
    const ds = itemStart(def), de = itemEnd(ds);
    const copy = lines.slice(ds, de).map(l => l
      .replace(/^(\s*(?:- )?buildTarget: )DefaultTexturePlatform\s*$/, `$1${target}`)
      .replace(/^(\s*(?:- )?overridden: )\d+\s*$/, '$11'));
    lines.splice(itemEnd(itemStart(last)), 0, ...copy);
    src = lines.join(eol);
    doc = read();
    return true;
  };

  const edits = [];
  const isNum = (v) => v !== '' && v != null && /^-?\d+(\.\d+)?$/.test(String(v));
  for (const c of changes) {
    if (!isNum(c.value)) return { error: `${c.field}: "${c.value}" is not a number` };
    if (FIELD_PATH[c.field]) {
      for (const p of FIELD_PATH[c.field]) {
        if (doc.locs.has('TextureImporter.' + p)) edits.push({ doc: null, prop: 'TextureImporter.' + p, value: String(c.value) });
      }
      // A Sprite with sprite mode None draws nothing; Unity's inspector picks Single.
      if (c.field === 'textureType' && Number(c.value) === 8 && doc.props.get('TextureImporter.spriteMode') === '0' &&
          !changes.some(x => x.field === 'spriteMode')) {
        edits.push({ doc: null, prop: 'TextureImporter.spriteMode', value: '1' });
      }
      continue;
    }
    const pf = PLATFORM_FIELD[c.field];
    if (!pf) return { error: `Unknown setting: ${c.field}` };
    const target = c.platform || 'DefaultTexturePlatform';
    let i = platformIndex(target);
    if (i < 0 && target !== 'DefaultTexturePlatform') {
      if (!(c.field === 'overridden' && Number(c.value) === 1) && !changes.some(x => x.platform === target && x.field === 'overridden' && Number(x.value) === 1)) {
        continue;   // a setting of an override that does not exist and is not being switched on
      }
      if (!addPlatform(target)) return { error: 'This .meta has no Default platform entry to copy an override from' };
      // Positions moved: anything already planned is re-located by key, which is unchanged.
      i = platformIndex(target);
    }
    if (i >= 0) edits.push({ doc: null, prop: `TextureImporter.platformSettings[${i}].${pf}`, value: String(c.value) });
    if (target === 'DefaultTexturePlatform' && DEFAULT_MIRROR[c.field] && doc.locs.has('TextureImporter.' + DEFAULT_MIRROR[c.field])) {
      edits.push({ doc: null, prop: 'TextureImporter.' + DEFAULT_MIRROR[c.field], value: String(c.value) });
    }
    if (i < 0 && !(target === 'DefaultTexturePlatform' && DEFAULT_MIRROR[c.field])) {
      return { error: `This .meta is too old to hold "${c.field}" — open it in Unity once to upgrade it` };
    }
  }
  // Only keys that exist are written: a field this Unity version does not serialize is skipped.
  const usable = edits.filter(e => doc.locs.has(e.prop));
  const r = setUnityValues(src, usable);
  const bad = r.results.find(x => !x.ok);
  if (bad) return { error: bad.error };
  return { text: r.text, written: usable.length };
}

module.exports = { parseTextureImport, diffTextureImport, applyTextureChanges, FORMAT, PLATFORM, TEXTURE_TYPE };

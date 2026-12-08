'use strict';

// A file's properties as the Changes tab's ⚙ Properties view shows them, and the byte-level
// edits behind its switches: line endings, the UTF-8 byte-order mark, and the root
// .gitattributes lines that put one path into Git LFS or take it out. No Electron and no git
// here — main.js runs the commands and hands the output to these.

const { lfsOptOutPattern, OPT_OUT_ATTRS, OPT_OUT_HEADER } = require('./lfs-optout');

const LFS_ATTRS = 'filter=lfs diff=lfs merge=lfs -text';
const LFS_TRACK_HEADER = '# Stored in Git LFS (GitGood: file properties)';

// ---------- Content ----------

const BOMS = [
  ['utf32le', [0xff, 0xfe, 0x00, 0x00]],
  ['utf32be', [0x00, 0x00, 0xfe, 0xff]],
  ['utf8', [0xef, 0xbb, 0xbf]],
  ['utf16le', [0xff, 0xfe]],
  ['utf16be', [0xfe, 0xff]],
];

function bomOf(buf) {
  for (const [name, bytes] of BOMS) {
    if (buf.length >= bytes.length && bytes.every((b, i) => buf[i] === b)) return name;
  }
  return null;
}

// What the bytes say about themselves. `binary` is git's own rule (a NUL in the first 8000
// bytes), except that a UTF-16/32 file — all NULs, but text — is reported by its BOM instead.
// Line endings are counted only for a file whose newline is the single byte 0x0A: in UTF-16
// it is two bytes, and rewriting it here would corrupt the file.
function textFacts(buf) {
  const bom = bomOf(buf);
  const wide = bom && bom !== 'utf8';
  const binary = !wide && buf.subarray(0, 8000).includes(0);
  const out = { bom, wide: !!wide, binary, crlf: 0, lf: 0, cr: 0, eol: 'none', finalNewline: false };
  if (binary || wide) return out;
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    if (c === 0x0d) {
      if (buf[i + 1] === 0x0a) { out.crlf++; i++; } else out.cr++;
    } else if (c === 0x0a) out.lf++;
  }
  const kinds = (out.crlf ? 1 : 0) + (out.lf ? 1 : 0) + (out.cr ? 1 : 0);
  out.eol = kinds === 0 ? 'none' : kinds > 1 ? 'mixed' : out.crlf ? 'crlf' : out.lf ? 'lf' : 'cr';
  out.finalNewline = buf.length > 0 && buf[buf.length - 1] === 0x0a;
  return out;
}

// Every line break made one kind. CRLF and lone LF are converted; a lone CR (classic Mac) is
// left exactly where it is, since it is as likely to be content as a line break.
function convertEol(buf, to) {
  if (to !== 'lf' && to !== 'crlf') throw new Error(`Unknown line ending: ${to}`);
  const out = Buffer.allocUnsafe(to === 'crlf' ? buf.length * 2 : buf.length);
  let n = 0;
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    if (c === 0x0d && buf[i + 1] === 0x0a) {
      if (to === 'crlf') out[n++] = 0x0d;
      out[n++] = 0x0a;
      i++;
    } else if (c === 0x0a) {
      if (to === 'crlf') out[n++] = 0x0d;
      out[n++] = 0x0a;
    } else out[n++] = c;
  }
  return Buffer.from(out.subarray(0, n));
}

const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
function setUtf8Bom(buf, on) {
  const has = bomOf(buf) === 'utf8';
  if (on === has) return buf;
  return on ? Buffer.concat([UTF8_BOM, buf]) : Buffer.from(buf.subarray(3));
}

// ---------- git output ----------

// `git ls-files -s -z -- <path>` → { mode, executable, symlink, gitlink } of stage 0, else null.
function parseIndexEntry(out) {
  const first = String(out || '').split('\0').find(Boolean);
  const m = /^(\d{6}) [0-9a-f]+ (\d)\t/.exec(first || '');
  if (!m) return null;
  return { mode: m[1], stage: Number(m[2]), executable: m[1] === '100755', symlink: m[1] === '120000', gitlink: m[1] === '160000' };
}

// `git ls-files -v -z` entries → [{ path, assumeUnchanged, skipWorktree }]. The tag is one
// letter and a space; a lowercase letter means assume-unchanged, `S` skip-worktree (and a
// lowercase `s` both).
function parseLsFilesTags(out) {
  return String(out || '').split('\0').filter(Boolean).map(e => {
    const tag = e[0];
    return { path: e.slice(2), tag, assumeUnchanged: tag >= 'a' && tag <= 'z', skipWorktree: tag === 'S' || tag === 's' };
  });
}

// `git check-attr -z -a -- <path>` → [{ name, value }]. Output is path NUL attr NUL value NUL.
function parseCheckAttr(out) {
  const parts = String(out || '').split('\0');
  const list = [];
  for (let i = 0; i + 2 < parts.length; i += 3) list.push({ name: parts[i + 1], value: parts[i + 2] });
  return list;
}

// The same three outputs for many paths at once (⚙ Properties with several files selected —
// one git call for the lot instead of one per file). → Map(path → value).
// `ls-files -s -z`: "mode sha stage<TAB>path"; a conflicted path has several stages, the first wins.
function parseIndexEntries(out) {
  const map = new Map();
  for (const e of String(out || '').split('\0')) {
    const tab = e.indexOf('\t');
    if (tab < 0) continue;
    const p = e.slice(tab + 1);
    if (!map.has(p)) map.set(p, parseIndexEntry(e));
  }
  return map;
}
// `check-attr -z -a -- <paths>`: path NUL attr NUL value NUL, repeated across every path.
function parseCheckAttrMany(out) {
  const map = new Map();
  const parts = String(out || '').split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    if (!map.has(parts[i])) map.set(parts[i], []);
    map.get(parts[i]).push({ name: parts[i + 1], value: parts[i + 2] });
  }
  return map;
}

// ---------- .gitattributes: one path in or out of LFS ----------

// Lines GitGood (or anyone) wrote for exactly this path, whatever attributes they carry.
// A pattern is the first whitespace-separated token; ours is always lfsOptOutPattern's.
function linesForPath(text, relPath) {
  const pat = lfsOptOutPattern(relPath);
  return String(text || '').split(/\r?\n/).filter(l => l.trim().split(/\s+/)[0] === pat);
}

// Drop the lines naming exactly this path (`/<path> …`), keep everything else byte-for-byte —
// except a GitGood header left with nothing under it, which goes too (with the blank line
// written before it), so putting a file back leaves .gitattributes as it was.
const GITGOOD_HEADERS = new Set([LFS_TRACK_HEADER, OPT_OUT_HEADER]);
function removePathLines(text, relPath) {
  const src = String(text || '');
  const pat = lfsOptOutPattern(relPath);
  const eol = /\r\n/.test(src) ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  const kept = lines.filter(l => l.trim().split(/\s+/)[0] !== pat);
  if (kept.length === lines.length) return src;
  for (let i = kept.length - 1; i >= 0; i--) {
    if (!GITGOOD_HEADERS.has(kept[i].trim())) continue;
    let j = i + 1;
    while (j < kept.length && kept[j].trim() === '') j++;
    if (j < kept.length && !kept[j].trim().startsWith('#')) continue;   // still heads a line
    const from = i > 0 && kept[i - 1].trim() === '' ? i - 1 : i;
    kept.splice(from, i - from + 1);
    i = from;
  }
  const out = kept.join(eol);
  return out.trim() === '' ? '' : out;
}

// Append `/<path> <attrs>` under a header, keeping the file's own line ending.
function appendPathLine(text, relPath, attrs, header) {
  const src = String(text || '');
  const eol = /\r\n/.test(src) ? '\r\n' : '\n';
  const line = `${lfsOptOutPattern(relPath)} ${attrs}`;
  const existing = src.split(/\r?\n/).map(l => l.trim());
  if (existing.includes(line)) return src;
  let out = src;
  if (out && !/\r?\n$/.test(out)) out += eol;
  if (header && !existing.includes(header)) out += (out ? eol : '') + header + eol;
  return out + line + eol;
}

// The two-step plan main follows to make one path's LFS state `on`: first remove any line
// that names exactly this path (an earlier opt-out or track), and only if the patterns that
// remain still say the wrong thing, add an explicit line. So taking out a file that was put
// in by this view (or putting back one taken out) leaves .gitattributes as it was before.
const lfsLineFor = (relPath, on) => `${lfsOptOutPattern(relPath)} ${on ? LFS_ATTRS : OPT_OUT_ATTRS}`;
function withLfsLine(text, relPath, on) {
  return appendPathLine(removePathLines(text, relPath), relPath, on ? LFS_ATTRS : OPT_OUT_ATTRS,
    on ? LFS_TRACK_HEADER : OPT_OUT_HEADER);
}

module.exports = {
  textFacts, convertEol, setUtf8Bom, bomOf,
  parseIndexEntry, parseLsFilesTags, parseCheckAttr, parseIndexEntries, parseCheckAttrMany,
  linesForPath, removePathLines, appendPathLine, withLfsLine, lfsLineFor, LFS_ATTRS, LFS_TRACK_HEADER,
};

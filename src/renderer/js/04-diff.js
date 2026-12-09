// DIFF RENDERING
// ============================================
// Maximum diff lines to render at once. Beyond this the diff ends with "Load more" buttons
// (see diffTruncationTail) that raise the cap for that diff.
const DIFF_LINE_CAP = 20000;

// ---- Load more on a cut diff ----------------------------------------------------------
// A diff can be cut twice: by DIFF_LINE_CAP here (what is drawn), and by a byte budget in
// main (what was fetched — the commit preview's 2 MB per file, an untracked file's first
// 2 MB). Either way the tail offers to go further instead of ending in a dead notice.
//
// The output of a cut render is wrapped in a `display: contents` element carrying an id;
// the registry maps that id to the text and options that drew it, so the click handler
// can redraw *that* diff with a higher cap wherever it lives (Changes, commit preview,
// pop-out, file history, forge) without each caller wiring a callback. An uncut diff is
// not wrapped and not registered — the normal path is unchanged.
//
// A raised cap is remembered per file (path + side, or commit), so the redraws that
// happen anyway — the watcher after every save, the unified/split toggle — keep it.
const DIFF_SHOW_ALL_MAX = 100000;        // "Show all" past this many lines would risk the renderer
const DIFF_MORE_MAX_BYTES = 64 * 1024 * 1024;
const _diffMoreRegistry = new Map();
let _diffMoreSeq = 0;
const _diffCapMemory = new Map();

function diffCapKey(diffText, opts) {
  if (opts.filePath || opts.hash) return `${opts.hash || ''}\u0000${opts.staged ? 1 : 0}\u0000${opts.filePath || ''}`;
  return 'len:' + diffText.length;
}

function diffLineCapFor(diffText, opts) {
  return opts.lineCap || _diffCapMemory.get(diffCapKey(diffText, opts)) || DIFF_LINE_CAP;
}

// The footer of a cut diff, and the wrapper that lets its buttons redraw it.
function diffTruncationTail(html, diffText, opts, cap, totalLines, truncatedByCap) {
  const id = String(++_diffMoreSeq);
  _diffMoreRegistry.set(id, { text: diffText, opts });
  while (_diffMoreRegistry.size > 24) _diffMoreRegistry.delete(_diffMoreRegistry.keys().next().value);

  let note;
  const buttons = [];
  if (truncatedByCap) {
    const rest = totalLines - cap;
    const step = Math.min(DIFF_LINE_CAP, rest);
    note = `Showing the first ${cap.toLocaleString()} of ${totalLines.toLocaleString()} lines.`;
    buttons.push(`<button type="button" class="mini-btn" data-diff-more="${id}" data-diff-cap="${cap + step}">Show ${step.toLocaleString()} more lines</button>`);
    if (rest > step && totalLines <= DIFF_SHOW_ALL_MAX) {
      buttons.push(`<button type="button" class="mini-btn" data-diff-more="${id}" data-diff-cap="${totalLines}">Show all ${totalLines.toLocaleString()} lines</button>`);
    }
  } else {
    // diffBytes is the whole diff's size (main measures it before cutting); what was loaded
    // is the text in hand. Characters ≈ bytes is close enough for a figure in MB.
    const mb = (n) => (Math.round(n / 1024 / 1024 * 10) / 10).toLocaleString();
    const loaded = diffText.length;
    note = opts.diffBytes
      ? `Showing the first ${mb(loaded)} MB of this ${mb(opts.diffBytes)} MB diff.`
      : `Only the first ${mb(loaded)} MB of this diff was loaded.`;
    if (opts.loadMoreBytes && loaded < DIFF_MORE_MAX_BYTES) {
      buttons.push(`<button type="button" class="mini-btn" data-diff-more="${id}" data-diff-bytes="1">Load more of the diff</button>`);
    } else if (opts.loadMoreBytes) {
      note += ` That is as much as GitGood will load into one view.`;
    }
  }
  return `<div class="diff-render" data-diff-render="${id}" style="display:contents">${html}` +
    `<div class="diff-notice diff-more">⚔ ${escapeHtml(note)}` +
    (buttons.length ? `<span class="diff-more-buttons">${buttons.join('')}</span>` : '') +
    `</div></div>`;
}

if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('click', async (e) => {
    const btn = e.target.closest && e.target.closest('[data-diff-more]');
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const entry = _diffMoreRegistry.get(btn.dataset.diffMore);
    const wrap = btn.closest('[data-diff-render]');
    if (!entry || !wrap) return;
    let text = entry.text;
    let opts = Object.assign({}, entry.opts);
    delete opts.lineCap;
    if (btn.dataset.diffBytes) {
      // Fetch further. The caller's loader knows where the text came from (a commit's file,
      // an untracked file on disk) and returns the longer version.
      btn.disabled = true;
      btn.textContent = 'Loading…';
      try {
        const d = await opts.loadMoreBytes();
        text = d.diff;
        opts.diffTruncated = !!d.truncated;
        opts.diffBytes = d.bytes || 0;
      } catch (err) {
        showToast(err.message || String(err), 'error', 6000);
        btn.disabled = false;
        btn.textContent = 'Load more of the diff';
        return;
      }
    } else {
      _diffCapMemory.set(diffCapKey(text, opts), parseInt(btn.dataset.diffCap, 10) || DIFF_LINE_CAP);
      while (_diffCapMemory.size > 50) _diffCapMemory.delete(_diffCapMemory.keys().next().value);
    }
    if (!wrap.isConnected) return;               // the pane moved on while loading
    const host = wrap.parentElement;
    wrap.outerHTML = renderDiff(text, opts);
    hydrateImageDiffs(host);
    if (opts.stageable && typeof updatePartialBar === 'function') updatePartialBar();
  });
}

function renderDiff(diffText, opts) {
  opts = opts || {};
  if (!diffText || !diffText.trim()) {
    return '<div class="empty-state"><p>No differences.</p></div>';
  }
  // Persist the last diff so the view-mode toggle can re-render without refetching.
  _lastDiff = { text: diffText, opts };
  return state.diffMode === 'split'
    ? renderDiffSplit(diffText, opts)
    : renderDiffUnified(diffText, opts);
}

// Remember the most recently rendered diff so toggling unified/split re-renders instantly.
let _lastDiff = null;
// Last commit-detail diff data for the History tab, so the toggle can re-render it.
let _historyDetailDiff = null;

// Returns HTML for a unified/split toggle reflecting the current mode. Used in the
// Changes pane header and the Graph/History commit-detail "Changes" headers. Clicks
// are handled by a single delegated listener (see below).
function diffModeToggleHtml() {
  const u = state.diffMode === 'split' ? '' : ' active';
  const s = state.diffMode === 'split' ? ' active' : '';
  const w = state.diffIgnoreWhitespace ? ' active' : '';
  return `<span class="diff-view-toggle">` +
    `<button class="diff-view-btn${u}" data-diffmode="unified" title="Unified view">☰ Unified</button>` +
    `<button class="diff-view-btn${s}" data-diffmode="split" title="Side-by-side view">◫ Split</button>` +
    `<button class="diff-view-btn${w}" data-diffws="1" title="Ignore whitespace-only changes (partial staging is unavailable while this is on)">⇥ Whitespace</button>` +
    `<button class="diff-view-btn diff-popout-btn" data-diffpopout="1" title="Pop the diff out into a large window">⤢ Pop Out</button>` +
  `</span>`;
}

// ============================================
// UNIFIED-DIFF PARSER
// ============================================
// Both renderers and the partial-staging patch builder work from this structure rather
// than re-scanning raw text, so what you see selected is exactly what gets patched.

// Git plumbing lines that carry no content for a human reader. They are hidden from the
// rendered output but kept in the file's headerLines, because a synthesized patch needs
// them verbatim to be applicable.
function isDiffPlumbingLine(raw) {
  return raw.startsWith('index ') || raw.startsWith('--- ') || raw.startsWith('+++ ') ||
    raw.startsWith('old mode ') || raw.startsWith('new mode ') ||
    raw.startsWith('deleted file mode ') || raw.startsWith('new file mode ') ||
    raw.startsWith('similarity index ') || raw.startsWith('dissimilarity index ') ||
    raw.startsWith('rename from ') || raw.startsWith('rename to ') ||
    raw.startsWith('copy from ') || raw.startsWith('copy to ');
}

// Parse a (possibly multi-file) unified diff.
// Returns { preamble, files: [{ path, headerLines, hunks, binary, isNew, isDeleted }] }
// where each hunk is { heading, oldStart, oldCount, newStart, newCount, lines } and each
// line is { type: ' '|'+'|'-', text, raw, noNewline }.
function parseUnifiedDiff(diffText) {
  const src = String(diffText || '').split('\n');
  const preamble = [];
  const files = [];
  let file = null;
  let hunk = null;

  const startFile = (raw) => {
    // Best-effort path from "diff --git a/X b/Y"; refined below from the +++/--- lines,
    // which each carry a single unambiguous path.
    const m = raw ? raw.match(/ b\/(.+)$/) : null;
    file = {
      path: raw ? (m ? m[1] : raw.replace('diff --git ', '')) : '',
      pathLocked: false,
      headerLines: raw ? [raw] : [],
      hunks: [],
      binary: false,
      isNew: false,
      isDeleted: false,
      // True when the chunk arrived without its "diff --git" line. splitDiffByFile strips
      // that line from each per-file chunk, so commit previews feed us headerless diffs —
      // they still have to render, they just have no filename row of their own.
      headerless: !raw
    };
    files.push(file);
    hunk = null;
  };

  // Does this line mark the start of a file's diff even though no "diff --git" preceded
  // it? Used to recover from headerless chunks instead of swallowing them as preamble.
  const startsHeaderlessFile = (raw) =>
    raw.startsWith('@@') || raw.startsWith('--- ') || raw.startsWith('+++ ') ||
    raw.startsWith('index ') || raw.startsWith('new file mode') ||
    raw.startsWith('deleted file mode') || raw.startsWith('old mode ') ||
    raw.startsWith('similarity index ') || raw.startsWith('rename from ') ||
    raw.startsWith('Binary files') || raw.startsWith('GIT binary patch');

  for (let i = 0; i < src.length; i++) {
    const raw = src[i];

    if (raw.startsWith('diff --git')) { startFile(raw); continue; }

    if (!file && startsHeaderlessFile(raw)) startFile(null);

    if (!file) {
      // Content before any file diff — for `git show` this is the commit metadata. Keep
      // it so callers can display it if they want to.
      preamble.push(raw);
      continue;
    }

    if (raw.startsWith('@@')) {
      const m = raw.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/);
      hunk = {
        raw,
        heading: m ? (m[5] || '') : '',
        oldStart: m ? parseInt(m[1], 10) : 0,
        oldCount: m ? (m[2] === undefined ? 1 : parseInt(m[2], 10)) : 0,
        newStart: m ? parseInt(m[3], 10) : 0,
        newCount: m ? (m[4] === undefined ? 1 : parseInt(m[4], 10)) : 0,
        lines: []
      };
      file.hunks.push(hunk);
      continue;
    }

    if (!hunk) {
      // Still in the file header block.
      if (raw.startsWith('new file mode')) file.isNew = true;
      else if (raw.startsWith('deleted file mode')) file.isDeleted = true;
      else if (raw.startsWith('Binary files') || raw.startsWith('GIT binary patch')) {
        file.binary = true;
        file.binaryNotice = raw;
        continue;
      }
      // Lock the path from the unambiguous +++ / --- lines.
      if (!file.pathLocked && raw.startsWith('+++ ')) {
        const p = raw.slice(4).replace(/^b\//, '').trim();
        if (p && p !== '/dev/null') { file.path = p; file.pathLocked = true; }
      } else if (!file.pathLocked && raw.startsWith('--- ')) {
        const p = raw.slice(4).replace(/^a\//, '').trim();
        if (p && p !== '/dev/null') file.path = p;
      }
      if (isDiffPlumbingLine(raw) || raw.startsWith('diff ')) file.headerLines.push(raw);
      continue;
    }

    // Inside a hunk body.
    if (raw.startsWith('\\')) {
      // "\ No newline at end of file" belongs to the line just before it.
      const last = hunk.lines[hunk.lines.length - 1];
      if (last) last.noNewline = true;
      continue;
    }
    if (raw.startsWith('+')) { hunk.lines.push({ type: '+', text: raw.slice(1), raw }); continue; }
    if (raw.startsWith('-')) { hunk.lines.push({ type: '-', text: raw.slice(1), raw }); continue; }
    if (raw.startsWith(' ')) { hunk.lines.push({ type: ' ', text: raw.slice(1), raw }); continue; }
    if (raw === '') {
      // A trailing empty string from the final split — only meaningful mid-hunk, where
      // git emits a bare empty line for an empty context line.
      if (i < src.length - 1) hunk.lines.push({ type: ' ', text: '', raw: ' ' });
      continue;
    }
    // Anything else (e.g. "Binary files ... differ" after a hunk) ends the hunk body.
    if (raw.startsWith('Binary files')) { file.binary = true; file.binaryNotice = raw; }
    hunk = null;
  }

  return { preamble, files };
}

// Total rendered line count for a parsed diff — used for the truncation cap.
function parsedDiffLineCount(parsed) {
  let n = parsed.preamble.length;
  for (const f of parsed.files) {
    n += 1;
    for (const h of f.hunks) n += 1 + h.lines.length;
  }
  return n;
}

// ============================================
// WORD-LEVEL (INTRA-LINE) DIFF
// ============================================
// When a removed line is paired with an added line, highlighting only the tokens that
// actually changed makes the edit readable at a glance instead of forcing a character
// hunt across two near-identical lines.
//
// This produces CHARACTER RANGES rather than HTML, because syntax highlighting needs to
// mark the same text at the same time. Both range sets are merged in renderCodeLine, so a
// changed keyword can be both "keyword" and "changed" without either wrapper losing out.

// Split into word-ish tokens, keeping each token's offset. Whitespace is its own token so
// indentation changes show up instead of being folded into the neighbouring word.
function tokenizeForWordDiff(s) {
  const re = /[A-Za-z0-9_$]+|\s+|[^\sA-Za-z0-9_$]/g;
  const out = [];
  let m;
  while ((m = re.exec(s)) !== null) {
    out.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return out;
}

// Above this many tokens on either side we skip the pairwise LCS and fall back to marking
// the whole changed span — the cost isn't worth it on machine-generated lines.
const WORD_DIFF_MAX_TOKENS = 200;
const WORD_DIFF_LCS_MAX = 60;
// Lines sharing less than this fraction of their tokens are treated as unrelated rewrites;
// marking every token would be pure noise, so we mark nothing.
const WORD_DIFF_MIN_SIMILARITY = 0.25;

// Merge touching/overlapping ranges so the renderer emits one span per run.
function mergeRanges(ranges) {
  if (!ranges.length) return ranges;
  ranges.sort((a, b) => a[0] - b[0]);
  const out = [ranges[0].slice()];
  for (let i = 1; i < ranges.length; i++) {
    const last = out[out.length - 1];
    if (ranges[i][0] <= last[1]) last[1] = Math.max(last[1], ranges[i][1]);
    else out.push(ranges[i].slice());
  }
  return out;
}

// A carriage return (the CR of a CRLF line, which git leaves on the line's text) and a
// byte-order mark are both zero-width in the diff, so a change made of nothing else looks
// like no change at all. Where the word diff marks one, it is drawn as a named chip instead
// (CSS ::before, so copying the line does not copy the label).
const INVISIBLE_RE = /[\r﻿]/g;
const INVISIBLE_MARK = {
  '\r': '<span class="ws-mark" data-mark="CR" title="Carriage return: this line ends in CRLF (Windows) on this side, LF on the other"></span>',
  '﻿': '<span class="ws-mark" data-mark="BOM" title="Byte-order mark: the invisible bytes EF BB BF that Visual Studio writes at the start of a file"></span>',
};
function invisibleRanges(text) {
  const out = [];
  for (let i = 0; i < text.length; i++) if (text[i] === '\r' || text[i] === '﻿') out.push([i, i + 1]);
  return out;
}
// git's "\ No newline at end of file", on the changed line it belongs to: otherwise adding a
// final newline shows a line removed and the very same line added.
function noNewlineMark(line) {
  return line && line.noNewline
    ? '<span class="ws-mark eof" data-mark="no newline at end of file" title="This side of the file ends without a final newline"></span>' : '';
}

// Compare two lines and return { oldRanges, newRanges } of changed character spans, or
// null when intra-line highlighting shouldn't apply at all.
function wordDiffRanges(oldText, newText) {
  if (oldText === newText) return null;
  // Lines that differ only in bytes nobody can see — a byte-order mark gained or lost, a
  // CRLF/LF change — would otherwise read as two identical lines (an empty line gaining a CR
  // even skips the token diff below). Marking exactly those characters lets renderCodeLine
  // name them.
  if (oldText.replace(INVISIBLE_RE, '') === newText.replace(INVISIBLE_RE, '')) {
    return { oldRanges: invisibleRanges(oldText), newRanges: invisibleRanges(newText) };
  }
  const a = tokenizeForWordDiff(oldText);
  const b = tokenizeForWordDiff(newText);
  if (!a.length || !b.length) return null;
  if (a.length > WORD_DIFF_MAX_TOKENS || b.length > WORD_DIFF_MAX_TOKENS) return null;

  // Trim the common head and tail first. For a typical edit this leaves a tiny middle,
  // which is what keeps the LCS below affordable.
  let head = 0;
  while (head < a.length && head < b.length && a[head].text === b[head].text) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head &&
         a[a.length - 1 - tail].text === b[b.length - 1 - tail].text) tail++;

  const aMid = a.slice(head, a.length - tail);
  const bMid = b.slice(head, b.length - tail);

  const commonTokens = head + tail;
  const maxLen = Math.max(a.length, b.length);
  if (commonTokens / maxLen < WORD_DIFF_MIN_SIMILARITY) return null;

  let aMarks, bMarks;
  if (!aMid.length && !bMid.length) {
    return null;
  } else if (!aMid.length || !bMid.length ||
             aMid.length > WORD_DIFF_LCS_MAX || bMid.length > WORD_DIFF_LCS_MAX) {
    // Pure insertion/deletion in the middle, or a middle too large to align cheaply —
    // mark the whole middle on each side.
    aMarks = aMid.map(() => true);
    bMarks = bMid.map(() => true);
  } else {
    const aligned = lcsMarks(aMid.map(t => t.text), bMid.map(t => t.text));
    aMarks = aligned.aMarks;
    bMarks = aligned.bMarks;
  }

  const toRanges = (mid, marks) => {
    const r = [];
    for (let i = 0; i < mid.length; i++) if (marks[i]) r.push([mid[i].start, mid[i].end]);
    return mergeRanges(r);
  };

  return { oldRanges: toRanges(aMid, aMarks), newRanges: toRanges(bMid, bMarks) };
}

// Classic LCS table over two short token arrays. Returns a boolean per token saying
// "this token is NOT part of the common subsequence", i.e. it changed.
function lcsMarks(a, b) {
  const n = a.length, m = b.length;
  const dp = new Uint16Array((n + 1) * (m + 1));
  const at = (i, j) => dp[i * (m + 1) + j];
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * (m + 1) + j] = a[i] === b[j]
        ? at(i + 1, j + 1) + 1
        : Math.max(at(i + 1, j), at(i, j + 1));
    }
  }
  const aMarks = new Array(n).fill(true);
  const bMarks = new Array(m).fill(true);
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) { aMarks[i] = false; bMarks[j] = false; i++; j++; }
    else if (at(i + 1, j) >= at(i, j + 1)) i++;
    else j++;
  }
  return { aMarks, bMarks };
}

// Pair a run of removed lines with a run of added lines inside one hunk. Pairing is
// positional (the k-th removal with the k-th addition), which is what a reader expects for
// an edited block and what the split view already does structurally.
function computeWordDiffs(delLines, addLines) {
  const n = Math.min(delLines.length, addLines.length);
  const pairs = new Array(n);
  for (let k = 0; k < n; k++) {
    pairs[k] = wordDiffRanges(delLines[k].text, addLines[k].text);
  }
  return pairs;
}

// ============================================
// SYNTAX HIGHLIGHTING
// ============================================
// Self-contained on purpose: the renderer has no bundler and no network, so pulling in a
// highlighting library isn't an option. This is a single-pass, per-line lexer — good enough
// to make code readable, and deliberately not a parser. Being line-local means a block
// comment's interior lines aren't dimmed (a diff shows discontiguous lines, so carrying
// state across them would be wrong as often as it was right).

// Longest extension match wins, so ".d.ts" style suffixes resolve sensibly.
const SYNTAX_LANG_BY_EXT = {
  js: 'clike', mjs: 'clike', cjs: 'clike', jsx: 'clike', ts: 'clike', tsx: 'clike',
  c: 'clike', h: 'clike', cpp: 'clike', cc: 'clike', cxx: 'clike', hpp: 'clike',
  cs: 'clike', java: 'clike', go: 'clike', rs: 'clike', swift: 'clike', kt: 'clike',
  kts: 'clike', scala: 'clike', php: 'clike', m: 'clike', mm: 'clike', dart: 'clike',
  glsl: 'clike', hlsl: 'clike', shader: 'clike', cginc: 'clike', compute: 'clike',
  py: 'python', pyw: 'python',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ps1: 'shell',
  css: 'css', scss: 'css', sass: 'css', less: 'css',
  html: 'markup', htm: 'markup', xml: 'markup', svg: 'markup', vue: 'markup', xaml: 'markup',
  json: 'json', jsonc: 'json',
  yml: 'yaml', yaml: 'yaml', toml: 'yaml', ini: 'yaml', cfg: 'yaml',
  md: 'markdown', markdown: 'markdown',
  sql: 'sql'
};

function detectLanguage(filePath) {
  if (!filePath) return null;
  const base = String(filePath).split('/').pop().toLowerCase();
  const ext = base.includes('.') ? base.split('.').pop() : '';
  return SYNTAX_LANG_BY_EXT[ext] || null;
}

const CLIKE_KEYWORDS = 'abstract|as|async|await|base|break|case|catch|class|const|constexpr|continue|def|default|defer|delegate|delete|do|dynamic|elif|else|enum|event|explicit|export|extends|extern|final|finally|fn|for|foreach|friend|from|func|function|get|go|goto|if|impl|implements|import|in|inline|instanceof|interface|internal|is|lateinit|let|lock|loop|match|mod|module|mut|mutable|namespace|new|noexcept|object|operator|out|override|package|params|private|protected|pub|public|range|readonly|record|ref|register|return|sealed|select|set|sizeof|stackalloc|static|struct|super|switch|synchronized|template|throw|throws|trait|transient|try|type|typedef|typename|typeof|union|unsafe|use|using|var|virtual|void|volatile|when|where|while|with|yield';
const CLIKE_TYPES = 'bool|boolean|byte|char|decimal|double|float|int|int8|int16|int32|int64|long|sbyte|short|signed|size_t|string|uint|uint8|uint16|uint32|uint64|ulong|unsigned|ushort|usize|isize|str|String|Vec|Option|Result|List|Dictionary|Map|Set|Array|Task|Promise|number|any|unknown|never|object|symbol|bigint|Vector2|Vector3|Vector4|Quaternion|GameObject|Transform|MonoBehaviour';
const CLIKE_LITERALS = 'true|false|null|nullptr|undefined|NaN|Infinity|this|self|nil|None|True|False|base';

const PY_KEYWORDS = 'and|as|assert|async|await|break|class|continue|def|del|elif|else|except|finally|for|from|global|if|import|in|is|lambda|nonlocal|not|or|pass|raise|return|try|while|with|yield|match|case';
const SHELL_KEYWORDS = 'if|then|elif|else|fi|for|while|until|do|done|case|esac|function|return|in|select|time|coproc|local|export|readonly|declare|typeset|unset|shift|source|alias|trap|set|echo|exit|cd';
const SQL_KEYWORDS = 'add|all|alter|and|as|asc|begin|between|by|case|cast|check|column|commit|constraint|create|cross|database|default|delete|desc|distinct|drop|else|end|exists|foreign|from|full|group|having|if|in|index|inner|insert|into|is|join|key|left|like|limit|not|null|offset|on|or|order|outer|primary|references|right|rollback|select|set|table|then|transaction|truncate|union|unique|update|values|view|when|where|with';

// Each language is one ordered alternation. Order matters: comments and strings come first
// so a keyword inside a string is never highlighted as a keyword.
const SYNTAX_PATTERNS = {
  clike: [
    ['com', /\/\/[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/],
    ['str', /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|`(?:\\[\s\S]|[^`\\])*`/],
    ['ann', /@[A-Za-z_]\w*|#\s*(?:include|define|ifdef|ifndef|endif|pragma|if|else|elif|undef|region|endregion)\b/],
    ['num', /\b0[xXbBoO][0-9a-fA-F_]+\b|\b\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?[fFdDlLuUmM]?\b/],
    ['lit', new RegExp('\\b(?:' + CLIKE_LITERALS + ')\\b')],
    ['kw', new RegExp('\\b(?:' + CLIKE_KEYWORDS + ')\\b')],
    ['typ', new RegExp('\\b(?:' + CLIKE_TYPES + ')\\b')],
    ['fn', /\b[A-Za-z_$][\w$]*(?=\s*\()/],
    ['typ', /\b[A-Z][A-Za-z0-9_]*\b/]
  ],
  python: [
    ['com', /#[^\n]*/],
    ['str', /[fFrRbBuU]{0,2}(?:"""[\s\S]*?(?:"""|$)|'''[\s\S]*?(?:'''|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*')/],
    ['ann', /@[A-Za-z_][\w.]*/],
    ['num', /\b0[xXbBoO][0-9a-fA-F_]+\b|\b\d[\d_]*(?:\.\d[\d_]*)?(?:[eE][+-]?\d+)?j?\b/],
    ['lit', /\b(?:True|False|None|self|cls)\b/],
    ['kw', new RegExp('\\b(?:' + PY_KEYWORDS + ')\\b')],
    ['fn', /\b[A-Za-z_]\w*(?=\s*\()/],
    ['typ', /\b(?:int|float|str|bool|bytes|list|dict|tuple|set|frozenset|object|type)\b|\b[A-Z][A-Za-z0-9_]*\b/]
  ],
  shell: [
    ['com', /#[^\n]*/],
    ['str', /"(?:\\[\s\S]|[^"\\])*"|'[^']*'/],
    ['var', /\$\{[^}]*\}|\$[A-Za-z_]\w*|\$[0-9@*#?$!-]/],
    ['num', /\b\d+\b/],
    ['kw', new RegExp('\\b(?:' + SHELL_KEYWORDS + ')\\b')],
    ['ann', /(?:^|\s)-{1,2}[A-Za-z][\w-]*/]
  ],
  css: [
    ['com', /\/\*[\s\S]*?(?:\*\/|$)/],
    ['str', /"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'/],
    ['ann', /@[\w-]+/],
    ['lit', /#[0-9a-fA-F]{3,8}\b/],
    ['num', /\b\d*\.?\d+(?:px|em|rem|%|vh|vw|vmin|vmax|s|ms|deg|fr|pt|ch|ex)?\b/],
    ['prop', /[-a-zA-Z]+(?=\s*:)/],
    ['fn', /\b[a-zA-Z-]+(?=\()/],
    ['typ', /[.#][-\w]+|::?[-\w]+/]
  ],
  markup: [
    ['com', /<!--[\s\S]*?(?:-->|$)/],
    ['str', /"(?:[^"]*)"|'(?:[^']*)'/],
    ['kw', /<\/?[A-Za-z][\w:.-]*|\/?>/],
    ['prop', /\b[A-Za-z_:][\w:.-]*(?==)/],
    ['ann', /&[a-zA-Z#]\w*;/]
  ],
  json: [
    ['prop', /"(?:\\[\s\S]|[^"\\])*"(?=\s*:)/],
    ['str', /"(?:\\[\s\S]|[^"\\])*"/],
    ['num', /-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/],
    ['lit', /\b(?:true|false|null)\b/]
  ],
  yaml: [
    ['com', /#[^\n]*/],
    ['str', /"(?:\\[\s\S]|[^"\\])*"|'[^']*'/],
    ['prop', /^\s*-?\s*[\w.$-]+(?=\s*:)|^\s*\[[\w.$-]+\]/],
    ['num', /\b-?\d+(?:\.\d+)?\b/],
    ['lit', /\b(?:true|false|null|yes|no|on|off|~)\b/],
    ['ann', /^\s*-\s/]
  ],
  markdown: [
    ['kw', /^#{1,6}\s.*$/],
    ['str', /`[^`]*`|```.*$/],
    ['ann', /^\s*(?:[-*+]|\d+\.)\s|^\s*>\s?/],
    ['fn', /\[[^\]]*\]\([^)]*\)/],
    ['lit', /\*\*[^*]+\*\*|__[^_]+__|\*[^*]+\*|_[^_]+_/]
  ],
  sql: [
    ['com', /--[^\n]*|\/\*[\s\S]*?(?:\*\/|$)/],
    ['str', /'(?:''|[^'])*'|"(?:[^"])*"/],
    ['num', /\b\d+(?:\.\d+)?\b/],
    ['kw', new RegExp('\\b(?:' + SQL_KEYWORDS + ')\\b', 'i')],
    ['fn', /\b[A-Za-z_]\w*(?=\s*\()/]
  ]
};

// One combined regex per language, built lazily and cached. Group N+1 corresponds to
// pattern N, so the matching class is found by asking which group is defined.
const _syntaxRegexCache = new Map();
function syntaxRegexFor(lang) {
  if (_syntaxRegexCache.has(lang)) return _syntaxRegexCache.get(lang);
  const patterns = SYNTAX_PATTERNS[lang];
  if (!patterns) { _syntaxRegexCache.set(lang, null); return null; }
  // `i` is only wanted where the language declares it (SQL); combining is simpler if we
  // apply it uniformly to languages whose patterns are all case-insensitive-safe.
  const anyInsensitive = patterns.some(([, re]) => re.flags.includes('i'));
  const source = patterns.map(([, re]) => '(' + re.source + ')').join('|');
  const combined = { re: new RegExp(source, 'gm' + (anyInsensitive ? 'i' : '')), classes: patterns.map(p => p[0]) };
  _syntaxRegexCache.set(lang, combined);
  return combined;
}

// Lines longer than this skip highlighting: minified bundles and data blobs are where the
// regex cost blows up, and they're unreadable either way.
const SYNTAX_MAX_LINE = 400;

// Token ranges for one line: [[start, end, className], ...], non-overlapping, in order.
function syntaxRanges(text, lang) {
  const combined = syntaxRegexFor(lang);
  if (!combined || !text || text.length > SYNTAX_MAX_LINE) return [];
  const out = [];
  const re = combined.re;
  re.lastIndex = 0;
  let m;
  let guard = 0;
  while ((m = re.exec(text)) !== null) {
    if (guard++ > 500) break;                 // pathological line; stop tokenizing
    if (m[0] === '') { re.lastIndex++; continue; }
    // Which alternative matched?
    let cls = null;
    for (let i = 1; i < m.length; i++) {
      if (m[i] !== undefined) { cls = combined.classes[i - 1]; break; }
    }
    if (cls) out.push([m.index, m.index + m[0].length, 'tk-' + cls]);
  }
  return out;
}

// ============================================
// CODE LINE RENDERING
// ============================================
// The one place where syntax tokens and word-diff ranges are combined. Both are expressed
// as character ranges over the same text, so we walk the line once and emit a span per run
// of characters that share the same (syntax class, changed) pair. That's what lets a
// changed keyword be styled as both, instead of one wrapper clobbering the other.
function renderCodeLine(text, changedRanges, lang) {
  const n = text.length;
  if (!n) return '';
  const useSyntax = lang && state.diffSyntax !== false;
  const syn = useSyntax ? syntaxRanges(text, lang) : [];
  const hasChanged = changedRanges && changedRanges.length;

  // Fast path: nothing to mark at all.
  if (!syn.length && !hasChanged) return escapeHtml(text);

  const cls = new Array(n).fill('');
  for (const [s, e, c] of syn) {
    for (let i = Math.max(0, s); i < Math.min(e, n); i++) cls[i] = c;
  }
  const chg = new Array(n).fill(false);
  if (hasChanged) {
    for (const [s, e] of changedRanges) {
      for (let i = Math.max(0, s); i < Math.min(e, n); i++) chg[i] = true;
    }
  }

  let out = '';
  let i = 0;
  while (i < n) {
    const c = cls[i], k = chg[i];
    let j = i + 1;
    while (j < n && cls[j] === c && chg[j] === k) j++;
    let seg = escapeHtml(text.slice(i, j));
    if (k && /[\r﻿]/.test(seg)) seg = seg.replace(INVISIBLE_RE, (ch) => INVISIBLE_MARK[ch]);
    if (c && k) out += `<span class="${c} wd">${seg}</span>`;
    else if (c) out += `<span class="${c}">${seg}</span>`;
    else if (k) out += `<span class="wd">${seg}</span>`;
    else out += seg;
    i = j;
  }
  return out;
}

// ============================================
// PARTIAL STAGING — selection state
// ============================================
// Only one diff at a time is ever stageable (the Changes tab's selected file), so a
// single module-level record is enough. `selected` holds "<hunkIndex>:<lineIndex>" keys
// pointing into `parsedFile.hunks`, which is the same structure buildPartialPatch walks.
const partialStaging = {
  fileKey: null,      // "staged:path" / "unstaged:path"
  path: null,
  staged: false,
  parsedFile: null,
  // Fingerprint of the diff the selection was made against. Selections are hunk/line
  // indices, so a changed diff invalidates them (see partialStagingBind).
  diffHash: null,
  selected: new Set(),
  // Flat list of "<h>:<l>" keys in visual order, for shift-click range selection.
  order: [],
  lastClicked: null
};

function partialStagingReset() {
  partialStaging.selected.clear();
  partialStaging.lastClicked = null;
}

// A cheap, order-sensitive string hash. Only used to notice that a diff's *content*
// changed between renders — not for anything security-related.
function cheapHash(s) {
  let h = 5381;
  const str = String(s || '');
  for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
  return h.toString(36) + ':' + str.length;
}

// Prepare the selection state for a newly rendered stageable diff. Clears the selection
// when the file (or its staged/unstaged side) changed, and keeps it otherwise so a
// re-render — e.g. flipping unified/split — doesn't lose what you had ticked.
//
// It also clears when the diff TEXT changed for the same file. Selections are stored as
// hunk/line indices, so if the file was edited underneath us those indices now address
// different lines and acting on them would stage something the user never picked. The
// working-tree watcher makes that a routine occurrence rather than a rare one.
function partialStagingBind(parsedFile, opts, diffText) {
  const fileKey = (opts.staged ? 'staged:' : 'unstaged:') + opts.filePath;
  const diffHash = cheapHash(diffText);
  if (partialStaging.fileKey !== fileKey) {
    partialStaging.fileKey = fileKey;
    partialStagingReset();
  } else if (partialStaging.diffHash && partialStaging.diffHash !== diffHash) {
    const had = partialStaging.selected.size;
    partialStagingReset();
    if (had) showToast('The file changed on disk — line selection cleared', 'info', 4000);
  }
  partialStaging.diffHash = diffHash;
  partialStaging.path = opts.filePath;
  partialStaging.staged = !!opts.staged;
  partialStaging.parsedFile = parsedFile;
  partialStaging.order = [];
  parsedFile.hunks.forEach((h, hi) => {
    h.lines.forEach((l, li) => { if (l.type !== ' ') partialStaging.order.push(hi + ':' + li); });
  });
  // Drop selections that no longer exist (the diff shrank since they were made).
  const valid = new Set(partialStaging.order);
  for (const k of [...partialStaging.selected]) if (!valid.has(k)) partialStaging.selected.delete(k);
}

// The action bar shown above a stageable diff.
function partialBarHtml(staged) {
  const primary = staged
    ? `<button class="dpartial-btn" data-partial-action="unstage">⇣ Unstage lines</button>`
    : `<button class="dpartial-btn" data-partial-action="stage">⇡ Stage lines</button>` +
      `<button class="dpartial-btn danger" data-partial-action="discard">✕ Discard lines</button>`;
  return `<div class="dpartial-bar" id="dpartial-bar">` +
    `<span class="dpartial-count" id="dpartial-count">0 lines selected</span>` +
    `<span class="dpartial-actions">${primary}` +
    `<button class="dpartial-btn" data-partial-action="clear">Clear</button></span>` +
  `</div>`;
}

// Reflect the current selection size in the bar without re-rendering the whole diff.
function updatePartialBar() {
  const bar = document.getElementById('dpartial-bar');
  if (!bar) return;
  const n = partialStaging.selected.size;
  bar.classList.toggle('active', n > 0);
  const count = document.getElementById('dpartial-count');
  if (count) count.textContent = n === 0
    ? 'Click lines to stage part of a change'
    : `${n} line${n === 1 ? '' : 's'} selected`;
}

// ============================================
// PARTIAL STAGING — patch synthesis
// ============================================
// Build a unified patch containing only the selected lines, suitable for `git apply`.
//
// `reverse` says the patch will be applied with -R, which flips which side of the diff
// git reads as the source and therefore how unselected lines must be treated:
//
//   forward (stage)              reverse (unstage / discard)
//   ------------------------     -----------------------------
//   source is the OLD side       source is the NEW side
//   unselected '+' → drop        unselected '+' → keep as context
//   unselected '-' → context     unselected '-' → drop
//
// Getting this backwards produces a patch whose context doesn't match the file, which is
// the classic "patch does not apply" failure in hand-rolled partial staging.
function buildPartialPatch(parsedFile, selectedKeys, options) {
  const reverse = !!(options && options.reverse);
  const out = [];
  const hunkTexts = [];
  let runningDelta = 0;

  parsedFile.hunks.forEach((hunk, hi) => {
    const body = [];
    let oldCount = 0, newCount = 0, changed = 0;

    hunk.lines.forEach((line, li) => {
      const selected = selectedKeys.has(hi + ':' + li);
      let emitType = null;

      if (line.type === ' ') emitType = ' ';
      else if (line.type === '+') {
        if (selected) { emitType = '+'; changed++; }
        else emitType = reverse ? ' ' : null;
      } else if (line.type === '-') {
        if (selected) { emitType = '-'; changed++; }
        else emitType = reverse ? null : ' ';
      }

      if (emitType === null) return;
      body.push(emitType + line.text);
      if (line.noNewline) body.push('\\ No newline at end of file');
      if (emitType === ' ') { oldCount++; newCount++; }
      else if (emitType === '+') newCount++;
      else if (emitType === '-') oldCount++;
    });

    // A hunk with nothing selected contributes nothing — skip it entirely so the patch
    // stays as small as possible (fewer chances for context to drift).
    if (!changed) return;

    // Anchor the side git reads as the source to its original position, and derive the
    // other side from the drift accumulated by the hunks emitted before this one.
    const oldStart = reverse ? Math.max(1, hunk.newStart - runningDelta) : hunk.oldStart;
    const newStart = reverse ? hunk.newStart : hunk.oldStart + runningDelta;
    runningDelta += (newCount - oldCount);

    hunkTexts.push(
      `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@${hunk.heading}\n` + body.join('\n')
    );
  });

  if (!hunkTexts.length) return '';

  // Header. For a deleted file whose deletion is only partially selected, the patch is no
  // longer a deletion — strip the marker and point +++ back at the real path, otherwise
  // git rejects a "deleted" patch that still leaves content behind.
  let header = parsedFile.headerLines.slice();
  const totalRemovals = parsedFile.hunks.reduce(
    (n, h) => n + h.lines.filter(l => l.type === '-').length, 0);
  const selectedRemovals = parsedFile.hunks.reduce(
    (n, h, hi) => n + h.lines.filter((l, li) => l.type === '-' && selectedKeys.has(hi + ':' + li)).length, 0);
  if (parsedFile.isDeleted && selectedRemovals < totalRemovals) {
    header = header
      .filter(l => !l.startsWith('deleted file mode '))
      .map(l => l.startsWith('+++ ') ? `+++ b/${parsedFile.path}` : l);
  }

  out.push(header.join('\n'));
  out.push(hunkTexts.join('\n'));
  return out.join('\n') + '\n';
}

// Every line of a hunk, as selection keys — used by the whole-hunk buttons.
function hunkLineKeys(parsedFile, hunkIndex) {
  const hunk = parsedFile.hunks[hunkIndex];
  if (!hunk) return [];
  const keys = [];
  hunk.lines.forEach((l, li) => { if (l.type !== ' ') keys.push(hunkIndex + ':' + li); });
  return keys;
}

// ============================================
// UNIFIED VIEW
// ============================================
function renderDiffUnified(diffText, opts) {
  opts = opts || {};
  if (!diffText || !diffText.trim()) {
    return '<div class="empty-state"><p>No differences.</p></div>';
  }
  const parsed = parseUnifiedDiff(diffText);
  const cap = diffLineCapFor(diffText, opts);
  const totalLines = parsedDiffLineCount(parsed);
  const truncatedByCap = totalLines > cap;

  // Partial staging only makes sense for a single working-tree file.
  const stageable = !!(opts.stageable && parsed.files.length === 1 && !parsed.files[0].binary);
  if (stageable) partialStagingBind(parsed.files[0], opts, diffText);

  const out = [];
  if (stageable) out.push(partialBarHtml(!!opts.staged));

  let emitted = 0;
  let stop = false;

  for (const file of parsed.files) {
    if (stop) break;
    // A headerless chunk is a single file already named by the surrounding file list
    // (the commit browser), so repeating the name here would only eat vertical space.
    if (!file.headerless) {
      out.push(`<div class="diff-file-header">⚔ ${escapeHtml(file.path)}</div>`);
      emitted++;
    }
    // Images, media, Unity assets and other binaries get a smart view. When git also
    // produced text (a Unity YAML diff, an LFS pointer) the ordinary rows are still emitted,
    // inside the wrapper's Raw pane, so the toggle loses nothing — partial staging included.
    const smart = smartDiffKind(file, opts);
    if (smart) {
      const hasRaw = !file.binary && file.hunks.length > 0;
      out.push(smartDiffOpenHtml(file, smart, opts.imageRevs, hasRaw, opts.fullFile));
      if (!hasRaw) { out.push(SMART_DIFF_CLOSE); continue; }
    }
    if (file.binary) {
      // Images get a real comparison instead of a "binary files differ" dead end.
      out.push(isImagePath(file.path)
        ? imageDiffPlaceholderHtml(file.path, opts.imageRevs)
        : `<div class="diff-notice">${escapeHtml(file.binaryNotice || 'Binary file differs')}</div>`);
      continue;
    }

    const lang = detectLanguage(file.path);

    // Full-file mode (the pop-out's toggle): the new side's lines that no hunk shows are
    // drawn ghosted in the gaps. A zero-count side's start names the line *before* the
    // change, hence the +1. Old-side numbers follow from each hunk's offset.
    const ghost = (opts.fullFileLines && parsed.files.length === 1) ? opts.fullFileLines : null;
    let ghostNext = 1, ghostOldNext = 1;
    const emitGhosts = (from, to, oldFrom) => {
      for (let n = from; n <= to && n <= ghost.length; n++) {
        if (emitted >= cap) { stop = true; return; }
        out.push(
          `<div class="diff-line ghost">` +
            `<div class="diff-gutter">${oldFrom + (n - from)}</div><div class="diff-gutter">${n}</div>` +
            `<div class="diff-text"> ${renderCodeLine(ghost[n - 1], null, lang)}</div>` +
          `</div>`);
        emitted++;
      }
    };

    file.hunks.forEach((hunk, hi) => {
      if (stop) return;
      if (ghost) {
        const nS = hunk.newCount ? hunk.newStart : hunk.newStart + 1;
        const oS = hunk.oldCount ? hunk.oldStart : hunk.oldStart + 1;
        emitGhosts(ghostNext, nS - 1, ghostOldNext);
        if (stop) return;
        ghostNext = nS + hunk.newCount;
        ghostOldNext = oS + hunk.oldCount;
      }
      const actions = stageable
        ? `<span class="dhunk-actions">` +
            (opts.staged
              ? `<button class="dhunk-btn" data-hunk-action="unstage" data-hunk="${hi}" title="Unstage this hunk">⇣ Unstage</button>`
              : `<button class="dhunk-btn" data-hunk-action="stage" data-hunk="${hi}" title="Stage this hunk">⇡ Stage</button>` +
                `<button class="dhunk-btn danger" data-hunk-action="discard" data-hunk="${hi}" title="Discard this hunk">✕ Discard</button>`) +
            `<button class="dhunk-btn" data-hunk-action="select" data-hunk="${hi}" title="Select every line in this hunk">☑ Select</button>` +
          `</span>`
        : '';
      out.push(
        `<div class="diff-line hunk${stageable ? ' has-actions' : ''}" data-hunk="${hi}">` +
          `<div class="diff-gutter"></div><div class="diff-gutter"></div>` +
          `<div class="diff-text">${escapeHtml(hunk.raw)}</div>${actions}` +
        `</div>`);
      emitted++;

      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;

      // Walk the hunk in runs so a block of removals followed by a block of additions can
      // be paired up for intra-line highlighting.
      let i = 0;
      while (i < hunk.lines.length) {
        if (emitted >= cap) { stop = true; return; }
        const line = hunk.lines[i];

        if (line.type === ' ') {
          out.push(
            `<div class="diff-line">` +
              `<div class="diff-gutter">${oldLine}</div><div class="diff-gutter">${newLine}</div>` +
              `<div class="diff-text"> ${renderCodeLine(line.text, null, lang)}</div>` +
            `</div>`);
          oldLine++; newLine++; emitted++; i++;
          continue;
        }

        // Collect the run of removals, then the run of additions that follows it.
        const delRun = [];
        while (i < hunk.lines.length && hunk.lines[i].type === '-') { delRun.push({ line: hunk.lines[i], idx: i }); i++; }
        const addRun = [];
        while (i < hunk.lines.length && hunk.lines[i].type === '+') { addRun.push({ line: hunk.lines[i], idx: i }); i++; }

        const pairs = (delRun.length && addRun.length)
          ? computeWordDiffs(delRun.map(d => d.line), addRun.map(a => a.line))
          : [];

        // The cap is checked per line here, not only per run: a new file is one run of
        // additions, and checking only between runs drew all of it (45,000 rows for a
        // 45,000-line file) — the very stall the cap exists to prevent.
        for (let k = 0; k < delRun.length; k++) {
          if (emitted >= cap) { stop = true; return; }
          const d = delRun[k];
          const key = hi + ':' + d.idx;
          const sel = stageable && partialStaging.selected.has(key);
          const html = renderCodeLine(d.line.text, pairs[k] ? pairs[k].oldRanges : null, lang) + noNewlineMark(d.line);
          out.push(
            `<div class="diff-line del${stageable ? ' dsel' : ''}${sel ? ' selected' : ''}"` +
              (stageable ? ` data-dkey="${key}"` : '') + `>` +
              `<div class="diff-gutter">${oldLine + k}</div><div class="diff-gutter"></div>` +
              `<div class="diff-text">-${html}</div>` +
            `</div>`);
          emitted++;
        }
        oldLine += delRun.length;

        for (let k = 0; k < addRun.length; k++) {
          if (emitted >= cap) { stop = true; return; }
          const a = addRun[k];
          const key = hi + ':' + a.idx;
          const sel = stageable && partialStaging.selected.has(key);
          const html = renderCodeLine(a.line.text, pairs[k] ? pairs[k].newRanges : null, lang) + noNewlineMark(a.line);
          out.push(
            `<div class="diff-line add${stageable ? ' dsel' : ''}${sel ? ' selected' : ''}"` +
              (stageable ? ` data-dkey="${key}"` : '') + `>` +
              `<div class="diff-gutter"></div><div class="diff-gutter">${newLine + k}</div>` +
              `<div class="diff-text">+${html}</div>` +
            `</div>`);
          emitted++;
        }
        newLine += addRun.length;

        // Neither a context line nor a +/- run: guard against an infinite loop.
        if (!delRun.length && !addRun.length) i++;
      }
    });
    // A truncated diff's last hunk is not its real last hunk, so the tail would be wrong.
    if (ghost && !stop && !opts.diffTruncated) emitGhosts(ghostNext, ghost.length, ghostOldNext);
    if (smart) out.push(SMART_DIFF_CLOSE);
  }

  const html = out.join('');
  if (truncatedByCap || opts.diffTruncated) return diffTruncationTail(html, diffText, opts, cap, totalLines, truncatedByCap);
  return html;
}

// ============================================
// SPLIT (SIDE-BY-SIDE) VIEW
// ============================================
// Deleted lines pair with added lines on the same row; context lines appear on both
// sides. Word-level highlighting uses the same pairing, so a row reads as one edit.
function renderDiffSplit(diffText, opts) {
  opts = opts || {};
  if (!diffText || !diffText.trim()) {
    return '<div class="empty-state"><p>No differences.</p></div>';
  }
  const parsed = parseUnifiedDiff(diffText);
  const cap = diffLineCapFor(diffText, opts);
  const totalLines = parsedDiffLineCount(parsed);
  const truncatedByCap = totalLines > cap;

  const stageable = !!(opts.stageable && parsed.files.length === 1 && !parsed.files[0].binary);
  if (stageable) partialStagingBind(parsed.files[0], opts, diffText);

  const parts = [];
  let emitted = 0;
  let stop = false;

  for (const file of parsed.files) {
    if (stop) break;
    if (!file.headerless) {
      parts.push(`<div class="dsplit-row meta"><div class="dsplit-file">⚔ ${escapeHtml(file.path)}</div></div>`);
      emitted++;
    }
    const smart = smartDiffKind(file, opts);
    if (smart) {
      const hasRaw = !file.binary && file.hunks.length > 0;
      parts.push(smartDiffOpenHtml(file, smart, opts.imageRevs, hasRaw, opts.fullFile));
      if (!hasRaw) { parts.push(SMART_DIFF_CLOSE); continue; }
    }
    if (file.binary) {
      parts.push(isImagePath(file.path)
        ? `<div class="dsplit-row meta">${imageDiffPlaceholderHtml(file.path, opts.imageRevs)}</div>`
        : `<div class="dsplit-row meta"><div class="dsplit-meta">${escapeHtml(file.binaryNotice || 'Binary file differs')}</div></div>`);
      continue;
    }

    const lang = detectLanguage(file.path);

    // Full-file mode, as in the unified view, with each side's gap drawn from its own file.
    // Outside the hunks the two sides normally match, but under -w they may differ in
    // whitespace — so the old file is used when it was supplied, the new one otherwise.
    const ghost = (opts.fullFileLines && parsed.files.length === 1) ? opts.fullFileLines : null;
    const ghostOld = opts.fullFileOldLines || null;
    let ghostNext = 1, ghostOldNext = 1;
    const emitGhosts = (from, to, oldFrom) => {
      for (let n = from; n <= to && n <= ghost.length; n++) {
        if (emitted >= cap) { stop = true; return; }
        const o = oldFrom + (n - from);
        const oldText = ghostOld && o <= ghostOld.length ? ghostOld[o - 1] : ghost[n - 1];
        parts.push(
          `<div class="dsplit-row ghost">` +
            `<div class="dsplit-side"><span class="dsplit-num">${o}</span><span class="dsplit-text">${renderCodeLine(oldText, null, lang)}</span></div>` +
            `<div class="dsplit-side"><span class="dsplit-num">${n}</span><span class="dsplit-text">${renderCodeLine(ghost[n - 1], null, lang)}</span></div>` +
          `</div>`);
        emitted++;
      }
    };

    file.hunks.forEach((hunk, hi) => {
      if (stop) return;
      if (ghost) {
        const nS = hunk.newCount ? hunk.newStart : hunk.newStart + 1;
        const oS = hunk.oldCount ? hunk.oldStart : hunk.oldStart + 1;
        emitGhosts(ghostNext, nS - 1, ghostOldNext);
        if (stop) return;
        ghostNext = nS + hunk.newCount;
        ghostOldNext = oS + hunk.oldCount;
      }
      const actions = stageable
        ? `<span class="dhunk-actions">` +
            (opts.staged
              ? `<button class="dhunk-btn" data-hunk-action="unstage" data-hunk="${hi}" title="Unstage this hunk">⇣ Unstage</button>`
              : `<button class="dhunk-btn" data-hunk-action="stage" data-hunk="${hi}" title="Stage this hunk">⇡ Stage</button>` +
                `<button class="dhunk-btn danger" data-hunk-action="discard" data-hunk="${hi}" title="Discard this hunk">✕ Discard</button>`) +
            `<button class="dhunk-btn" data-hunk-action="select" data-hunk="${hi}" title="Select every line in this hunk">☑ Select</button>` +
          `</span>`
        : '';
      parts.push(
        `<div class="dsplit-row meta${stageable ? ' has-actions' : ''}">` +
          `<div class="dsplit-meta">${escapeHtml(hunk.raw)}</div>${actions}` +
        `</div>`);
      emitted++;

      let oldLine = hunk.oldStart;
      let newLine = hunk.newStart;
      let i = 0;

      while (i < hunk.lines.length) {
        if (emitted >= cap) { stop = true; return; }
        const line = hunk.lines[i];

        if (line.type === ' ') {
          parts.push(
            `<div class="dsplit-row">` +
              `<div class="dsplit-side"><span class="dsplit-num">${oldLine}</span><span class="dsplit-text">${renderCodeLine(line.text, null, lang)}</span></div>` +
              `<div class="dsplit-side"><span class="dsplit-num">${newLine}</span><span class="dsplit-text">${renderCodeLine(line.text, null, lang)}</span></div>` +
            `</div>`);
          oldLine++; newLine++; emitted++; i++;
          continue;
        }

        const delRun = [];
        while (i < hunk.lines.length && hunk.lines[i].type === '-') { delRun.push({ line: hunk.lines[i], idx: i }); i++; }
        const addRun = [];
        while (i < hunk.lines.length && hunk.lines[i].type === '+') { addRun.push({ line: hunk.lines[i], idx: i }); i++; }
        if (!delRun.length && !addRun.length) { i++; continue; }

        const pairs = (delRun.length && addRun.length)
          ? computeWordDiffs(delRun.map(d => d.line), addRun.map(a => a.line))
          : [];

        const rows = Math.max(delRun.length, addRun.length);
        for (let k = 0; k < rows; k++) {
          if (emitted >= cap) { stop = true; return; }
          const d = delRun[k];
          const a = addRun[k];

          let left;
          if (d) {
            const key = hi + ':' + d.idx;
            const sel = stageable && partialStaging.selected.has(key);
            const html = renderCodeLine(d.line.text, pairs[k] ? pairs[k].oldRanges : null, lang) + noNewlineMark(d.line);
            left = `<div class="dsplit-side del${stageable ? ' dsel' : ''}${sel ? ' selected' : ''}"` +
              (stageable ? ` data-dkey="${key}"` : '') + `>` +
              `<span class="dsplit-num">${oldLine + k}</span><span class="dsplit-text">${html}</span></div>`;
          } else {
            left = `<div class="dsplit-side empty"><span class="dsplit-num"></span><span class="dsplit-text"></span></div>`;
          }

          let right;
          if (a) {
            const key = hi + ':' + a.idx;
            const sel = stageable && partialStaging.selected.has(key);
            const html = renderCodeLine(a.line.text, pairs[k] ? pairs[k].newRanges : null, lang) + noNewlineMark(a.line);
            right = `<div class="dsplit-side add${stageable ? ' dsel' : ''}${sel ? ' selected' : ''}"` +
              (stageable ? ` data-dkey="${key}"` : '') + `>` +
              `<span class="dsplit-num">${newLine + k}</span><span class="dsplit-text">${html}</span></div>`;
          } else {
            right = `<div class="dsplit-side empty"><span class="dsplit-num"></span><span class="dsplit-text"></span></div>`;
          }

          parts.push(`<div class="dsplit-row">${left}${right}</div>`);
          emitted++;
        }
        oldLine += delRun.length;
        newLine += addRun.length;
      }
    });
    if (ghost && !stop && !opts.diffTruncated) emitGhosts(ghostNext, ghost.length, ghostOldNext);
    if (smart) parts.push(SMART_DIFF_CLOSE);
  }

  const html = (stageable ? partialBarHtml(!!opts.staged) : '') + `<div class="dsplit">${parts.join('')}</div>`;
  if (truncatedByCap || opts.diffTruncated) return diffTruncationTail(html, diffText, opts, cap, totalLines, truncatedByCap);
  return html;
}

// Text selection in the split view is one side at a time. Each row is a grid of two
// cells, so a native drag down the left pane also sweeps every right cell between the
// two ends. A left-button press in a side marks the .dsplit with that column, and the CSS
// makes the other column (and the hunk headers) unselectable for the drag.
document.addEventListener('mousedown', (e) => {
  if (e.button !== 0 || !e.target.closest) return;
  const side = e.target.closest('.dsplit-side');
  const dsplit = side && side.closest('.dsplit');
  if (!dsplit) return;
  const right = side.parentElement.children.length > 1 && side.parentElement.lastElementChild === side;
  dsplit.classList.toggle('sel-left', !right);
  dsplit.classList.toggle('sel-right', right);
});

// The text of a selection inside a diff, built from the code cells alone. Chromium copies
// a selection that crosses grid rows with the line-number gutters in it, user-select: none
// or not, so both views assemble the text themselves: one line per row, clipped at the
// selection's ends, hunk headers skipped.
//  - Split: one column only, and that side's blank filler cells skipped (it has no line
//    there). The CSS above stops the other side being highlighted; this keeps it off the
//    clipboard regardless of how Chromium serialises a grid.
//  - Unified: the leading +/-/space marker is dropped, so what is copied is the code.
// Returns null when the selection isn't wholly inside a diff, so callers fall back to the
// ordinary selection text.
function diffSelectionText(sel) {
  if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
  const range = sel.getRangeAt(0);
  const elOf = (n) => (n && n.nodeType === 1 ? n : n && n.parentElement);
  const startEl = elOf(range.startContainer);
  const endEl = elOf(range.endContainer);
  if (!startEl || !endEl) return null;

  let cells;
  let stripMarker = false;
  const dsplit = startEl.closest('.dsplit');
  if (dsplit) {
    let col = dsplit.classList.contains('sel-right') ? 2 : 1;
    if (!dsplit.classList.contains('sel-left') && !dsplit.classList.contains('sel-right')) {
      const side = startEl.closest('.dsplit-side');
      if (side && side.parentElement.lastElementChild === side && side.parentElement.children.length > 1) col = 2;
    }
    cells = dsplit.querySelectorAll(
      `.dsplit-row:not(.meta) > .dsplit-side:nth-child(${col}):not(.empty) > .dsplit-text`);
  } else {
    if (!startEl.closest('.diff-line') || !endEl.closest('.diff-line')) return null;
    const common = elOf(range.commonAncestorContainer);
    const single = common.closest('.diff-text');
    cells = single ? [single] : common.querySelectorAll('.diff-line:not(.hunk) > .diff-text');
    stripMarker = !(single && single.parentElement.classList.contains('hunk'));
  }
  const offsetIn = (cell, node, offset) => {
    const r = document.createRange();
    r.setStart(cell, 0);
    r.setEnd(node, offset);
    return r.toString().length;
  };
  const lines = [];
  for (const cell of cells) {
    if (!range.intersectsNode(cell)) continue;
    const text = cell.textContent;
    let from = cell.contains(range.startContainer) ? offsetIn(cell, range.startContainer, range.startOffset) : 0;
    const to = cell.contains(range.endContainer) ? offsetIn(cell, range.endContainer, range.endOffset) : text.length;
    if (stripMarker && from === 0) from = 1;
    lines.push(text.slice(from, Math.max(from, to)));
  }
  return lines.length ? lines.join('\n') : null;
}

// ============================================
// PARTIAL STAGING — interaction
// ============================================
// Clicking a changed line toggles it; shift-click extends from the last click. Because
// the diff HTML is rebuilt wholesale on every render, all of this is delegated from the
// document rather than bound per line.
document.addEventListener('click', (e) => {
  // Whole-hunk buttons.
  const hunkBtn = e.target.closest('[data-hunk-action]');
  if (hunkBtn) {
    e.preventDefault();
    e.stopPropagation();
    const hi = parseInt(hunkBtn.dataset.hunk, 10);
    const action = hunkBtn.dataset.hunkAction;
    if (action === 'select') {
      const keys = hunkLineKeys(partialStaging.parsedFile, hi);
      // Toggle: if the hunk is already fully selected, clicking clears it.
      const allSelected = keys.length && keys.every(k => partialStaging.selected.has(k));
      keys.forEach(k => allSelected ? partialStaging.selected.delete(k) : partialStaging.selected.add(k));
      syncPartialSelectionDom();
      return;
    }
    applyHunk(hi, action);
    return;
  }

  // Selection-bar buttons.
  const barBtn = e.target.closest('[data-partial-action]');
  if (barBtn) {
    e.preventDefault();
    e.stopPropagation();
    const action = barBtn.dataset.partialAction;
    if (action === 'clear') { partialStagingReset(); syncPartialSelectionDom(); return; }
    applySelectedLines(action);
    return;
  }

  // Line toggle. Ignore the click when the user is actually selecting text.
  const row = e.target.closest('.dsel[data-dkey]');
  if (!row) return;
  const sel = window.getSelection();
  if (sel && sel.toString().length) return;

  const key = row.dataset.dkey;
  if (e.shiftKey && partialStaging.lastClicked) {
    const order = partialStaging.order;
    const a = order.indexOf(partialStaging.lastClicked);
    const b = order.indexOf(key);
    if (a !== -1 && b !== -1) {
      const [lo, hi2] = a <= b ? [a, b] : [b, a];
      // Extend using the anchor's resulting state so a shift-drag reads as one gesture.
      const turnOn = !partialStaging.selected.has(key);
      for (let i = lo; i <= hi2; i++) {
        if (turnOn) partialStaging.selected.add(order[i]);
        else partialStaging.selected.delete(order[i]);
      }
    }
  } else {
    if (partialStaging.selected.has(key)) partialStaging.selected.delete(key);
    else partialStaging.selected.add(key);
  }
  partialStaging.lastClicked = key;
  syncPartialSelectionDom();
});

// Repaint selection highlighting in place — far cheaper than re-rendering the diff, and
// it keeps the scroll position steady while you tick lines.
function syncPartialSelectionDom() {
  document.querySelectorAll('.dsel[data-dkey]').forEach(el => {
    el.classList.toggle('selected', partialStaging.selected.has(el.dataset.dkey));
  });
  updatePartialBar();
}

// Map an action to the (cached, reverse) pair `git apply` needs. See buildPartialPatch
// for why the reverse flag also changes how unselected lines are emitted.
const PARTIAL_APPLY_MODES = {
  stage:   { cached: true,  reverse: false, verb: 'Staging',    done: 'Staged' },
  unstage: { cached: true,  reverse: true,  verb: 'Unstaging',  done: 'Unstaged' },
  discard: { cached: false, reverse: true,  verb: 'Discarding', done: 'Discarded' }
};

async function applyHunk(hunkIndex, action) {
  const parsedFile = partialStaging.parsedFile;
  if (!parsedFile) return;
  const keys = new Set(hunkLineKeys(parsedFile, hunkIndex));
  if (!keys.size) { showToast('That hunk has no changed lines', 'error'); return; }
  await runPartialApply(keys, action, 'hunk');
}

async function applySelectedLines(action) {
  if (!partialStaging.selected.size) { showToast('Select some lines first', 'error'); return; }
  await runPartialApply(new Set(partialStaging.selected), action, 'lines');
}

async function runPartialApply(keys, action, what) {
  const mode = PARTIAL_APPLY_MODES[action];
  const parsedFile = partialStaging.parsedFile;
  if (!mode || !parsedFile) return;

  const count = keys.size;
  if (action === 'discard') {
    const confirmed = await modal.confirm({
      title: what === 'hunk' ? 'Discard Hunk' : 'Discard Selected Lines',
      message: what === 'hunk'
        ? `Permanently discard this hunk's changes in "${partialStaging.path}"? This rewrites the file on disk and cannot be undone.`
        : `Permanently discard ${count} selected line${count === 1 ? '' : 's'} in "${partialStaging.path}"? This rewrites the file on disk and cannot be undone.`,
      danger: true,
      confirmText: 'Discard'
    });
    if (!confirmed) return;
  }

  const patch = buildPartialPatch(parsedFile, keys, { reverse: mode.reverse });
  if (!patch) { showToast('Nothing to apply', 'error'); return; }

  const r = await withLoading(mode.verb, () => gs.applyPatch({
    patch, cached: mode.cached, reverse: mode.reverse
  }));
  if (!r.ok) { showToast(r.error || `${mode.verb} failed`, 'error', 8000); return; }

  showToast(`${mode.done} ${what === 'hunk' ? '1 hunk' : count + ' line' + (count === 1 ? '' : 's')}`, 'success');
  partialStagingReset();
  await refreshStatus();
  // Re-read the file's diff so the pane reflects what's left to stage.
  if (state.selectedFile === partialStaging.path) {
    await selectFile(partialStaging.path, partialStaging.staged);
  }
}

// ============================================
// PER-FILE COMMIT DIFF BROWSER
// Splits a full multi-file unified diff into per-file chunks and shows a file list;
// clicking a file renders only that file's diff (so we don't paint everything at once).
// ============================================

// git C-quotes a path holding non-ASCII or control characters (core.quotePath):
// `"b/caf\303\251.txt"`. The octal escapes are UTF-8 bytes. An unquoted path is returned
// as is.
function unquoteGitPath(s) {
  if (!s || s.length < 2 || s[0] !== '"' || s[s.length - 1] !== '"') return s;
  const SIMPLE = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  const bytes = [];
  for (let i = 1; i < s.length - 1; i++) {
    const c = s[i];
    if (c !== '\\') {
      // Anything unescaped is ASCII or already-decoded text; re-encode it as UTF-8.
      for (const b of new TextEncoder().encode(c)) bytes.push(b);
      continue;
    }
    const n = s[++i];
    if (/[0-7]/.test(n)) {
      bytes.push(parseInt(s.substr(i, 3), 8) & 0xff);
      i += 2;
    } else if (n in SIMPLE) bytes.push(SIMPLE[n]);
    else bytes.push(n.charCodeAt(0));
  }
  return new TextDecoder().decode(new Uint8Array(bytes));
}

// A path from a diff header line, with git's quoting undone and the a/ or b/ prefix dropped.
function diffHeaderPath(p) {
  return unquoteGitPath(p).replace(/^[ab]\//, '');
}

// Split a unified diff into [{path, status, diff}] chunks, one per file.
function splitDiffByFile(diffText) {
  if (!diffText) return [];
  const lines = diffText.split('\n');
  const files = [];
  let cur = null;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    if (raw.startsWith('diff --git')) {
      if (cur) files.push(cur);
      // Best-effort path from the "diff --git a/X b/Y" header. This can be ambiguous
      // when paths contain " b/", so we refine it below from the +++ / --- lines, which
      // carry a single unambiguous path. A quoted path is quoted on both sides.
      const q = raw.match(/ ("b\/(?:[^"\\]|\\.)*")$/);
      const m = raw.match(/ b\/(.+)$/);
      const path = q ? diffHeaderPath(q[1]) : m ? m[1] : raw.replace('diff --git ', '');
      cur = { path, status: 'modified', lines: [], pathLocked: false };
      continue;
    }
    if (!cur) {
      // Content before the first "diff --git" header — for `git show` this is the commit
      // metadata (hash, Author, Date, message). It's not a file, so mark it synthetic and
      // drop it below rather than surfacing a bogus "(diff)" entry in the file list.
      cur = { path: '(diff)', status: 'modified', lines: [], pathLocked: false, synthetic: true };
    }
    if (raw.startsWith('new file mode')) cur.status = 'added';
    else if (raw.startsWith('deleted file mode')) cur.status = 'deleted';
    else if (raw.startsWith('rename from') || raw.startsWith('rename to')) cur.status = 'renamed';
    else if (raw.startsWith('Binary files')) cur.binary = true;
    // Refine the path unambiguously: prefer "+++ b/path"; fall back to "--- a/path"
    // for deletions (where +++ is /dev/null).
    // (git appends a tab after a path containing a space, hence the trim.)
    else if (!cur.pathLocked && raw.startsWith('+++ ')) {
      const p = raw.slice(4).trim();
      if (p && p !== '/dev/null') { cur.path = diffHeaderPath(p); cur.pathLocked = true; }
    } else if (!cur.pathLocked && raw.startsWith('--- ')) {
      const p = raw.slice(4).trim();
      if (p && p !== '/dev/null') cur.path = diffHeaderPath(p); // may be overridden by +++ next line
    }
    cur.lines.push(raw);
  }
  if (cur) files.push(cur);
  return files
    .filter(f => !f.synthetic)
    .map(f => ({ path: f.path, status: f.status, binary: !!f.binary, diff: f.lines.join('\n') }));
}

// name-status letters → the status classes the file list styles.
const NAME_STATUS_CLASS = { A: 'added', D: 'deleted', R: 'renamed', C: 'renamed' };

// The commit browser's file list. A commit's diff is cut at a byte budget in main, so the
// chunks split from it stop at the cut: every file below it is missing, and the last one
// is incomplete. `fileList` (main's name-status of the whole commit, sent only when the
// diff was cut) restores the rest. Files that must be fetched on their own are `lazy`:
// the cut one and everything after it. Without a cut the chunks are the whole story.
// Matching is by path, not position — with -w git leaves whitespace-only files out of the
// diff entirely, so the two lists do not line up.
function commitBrowserFiles(chunks, fileList, diffTruncated) {
  if (!diffTruncated) return chunks;
  const out = chunks.map(c => Object.assign({}, c));
  if (out.length) out[out.length - 1].lazy = true;
  if (!Array.isArray(fileList) || !fileList.length) return out;
  const byPath = new Map(fileList.map(r => [r.path, r]));
  const have = new Set();
  for (const c of out) {
    have.add(c.path);
    const r = byPath.get(c.path);
    if (!r) continue;
    if (r.oldPath) c.oldPath = r.oldPath; // a lazy rename is fetched by both paths
    // The cut can fall before a chunk's "rename from"/"new file mode" line; the list's
    // letter does not depend on where the text stopped.
    if (NAME_STATUS_CLASS[r.status]) c.status = NAME_STATUS_CLASS[r.status];
  }
  for (const r of fileList) {
    if (!r || !r.path || have.has(r.path)) continue;
    have.add(r.path);
    out.push({ path: r.path, oldPath: r.oldPath || undefined,
               status: NAME_STATUS_CLASS[r.status] || 'modified', binary: false, diff: '', lazy: true });
  }
  return out;
}

// Per-file diffs fetched for a cut commit, so re-rendering the same commit (the auto-refresh
// on window focus, the unified/split toggle, the pop-out) does not fetch them again. A diff
// here can be megabytes, hence the small cap. Keyed by hash + whitespace mode + path.
const _lazyCommitDiffCache = new Map();
const _LAZY_COMMIT_DIFF_MAX = 12;
// The byte budget for one file fetched on its own: the same as a whole commit's.
const COMMIT_FILE_DIFF_MAX_BYTES = 2 * 1024 * 1024;

// Make sure a commit-browser file has its diff, fetching it if it is `lazy`. Mutates `f`
// (diff, binary, diffTruncated, diffBytes), so every view holding the same object sees it.
// Throws with git's message if the fetch fails.
async function ensureCommitFileDiff(f, hash) {
  if (!f || !f.lazy) return f;
  if (f._loading) return f._loading;
  const ws = !!(typeof state !== 'undefined' && state.diffIgnoreWhitespace);
  const key = `${hash}\u0000${ws ? 1 : 0}\u0000${f.oldPath || ''}\u0000${f.path}`;
  const apply = (d) => {
    // The fetched text still has its "diff --git" line; split it the same way as the
    // commit's own chunks so both kinds look alike to renderDiff.
    const c = splitDiffByFile(d.diff)[0];
    f.diff = c ? c.diff : '';
    if (c) { f.binary = c.binary; if (c.status !== 'modified') f.status = c.status; }
    f.diffTruncated = !!d.truncated;
    f.diffBytes = d.bytes || 0;
    f.lazy = false;
    return f;
  };
  const cached = _lazyCommitDiffCache.get(key);
  if (cached) {
    _lazyCommitDiffCache.delete(key);
    _lazyCommitDiffCache.set(key, cached);
    return apply(cached);
  }
  f._loading = (async () => {
    try {
      const r = await gs.showCommitFileDiff({ hash, path: f.path, oldPath: f.oldPath,
        ignoreWhitespace: ws, maxBytes: COMMIT_FILE_DIFF_MAX_BYTES });
      if (!r.ok) throw new Error(r.error || 'Could not load this file\'s diff');
      _lazyCommitDiffCache.set(key, r.data);
      while (_lazyCommitDiffCache.size > _LAZY_COMMIT_DIFF_MAX) {
        _lazyCommitDiffCache.delete(_lazyCommitDiffCache.keys().next().value);
      }
      return apply(r.data);
    } finally {
      f._loading = null;
    }
  })();
  return f._loading;
}

// ---- Untracked files ----------------------------------------------------------------
// Git has no diff for a file it does not track, so its text is drawn as one all-added
// hunk. Going through renderDiff (rather than hand-built rows, as before) gives it the line
// cap and its Load more, syntax highlighting and the split view. The file is read only up
// to a byte budget; Load more raises the budget, remembered per path so the watcher's
// redraw after every save does not drop back to the first 2 MB.
const UNTRACKED_FIRST_BYTES = 2 * 1024 * 1024;
const _untrackedBytes = new Map();

function untrackedAsDiff(path, text) {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const lines = body === '' ? [] : body.split('\n');
  return `new file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1,${lines.length} @@\n` +
    lines.map(l => '+' + l).join('\n') + '\n';
}

// HTML for an untracked file's pane, or null when it is not on disk (or is a folder).
async function untrackedFileHtml(path) {
  const read = async (maxBytes) => {
    const r = await gs.fileContent(path, { maxBytes });
    if (!r.ok) throw new Error(r.error || 'Could not read the file');
    return r.data;
  };
  let d;
  try { d = await read(_untrackedBytes.get(path) || UNTRACKED_FIRST_BYTES); }
  catch (e) { return `<div class="empty-state"><p class="text-red">${escapeHtml(e.message)}</p></div>`; }
  if (!d) return null;
  // Non-image binaries would render as pages of replacement characters.
  if (d.binary) return '<div class="diff-notice">⚔ This is a new binary file — there is nothing textual to show.</div>';
  if (!d.text) return '<div class="empty-state"><p>Empty file.</p></div>';
  const loadMoreBytes = async () => {
    const next = Math.min(DIFF_MORE_MAX_BYTES, (_untrackedBytes.get(path) || UNTRACKED_FIRST_BYTES) * 4);
    _untrackedBytes.set(path, next);
    while (_untrackedBytes.size > 50) _untrackedBytes.delete(_untrackedBytes.keys().next().value);
    const more = await read(next);
    if (!more) throw new Error('The file is no longer on disk');
    return { diff: untrackedAsDiff(path, more.text), truncated: more.truncated, bytes: more.bytes };
  };
  return renderDiff(untrackedAsDiff(path, d.text), {
    filePath: path, noSmart: true,
    diffTruncated: d.truncated, diffBytes: d.bytes,
    loadMoreBytes: d.truncated ? loadMoreBytes : undefined
  });
}

// "Load more of the diff" on a commit file cut at its byte budget: fetch it again with four
// times the budget. Mutates `f` like ensureCommitFileDiff, so the browser, the pop-out and
// later redraws of the same commit all see the longer text.
async function growCommitFileDiff(f, hash) {
  const ws = !!(typeof state !== 'undefined' && state.diffIgnoreWhitespace);
  const maxBytes = Math.min(DIFF_MORE_MAX_BYTES, Math.max(COMMIT_FILE_DIFF_MAX_BYTES, (f.diff || '').length) * 4);
  const r = await gs.showCommitFileDiff({ hash, path: f.path, oldPath: f.oldPath, ignoreWhitespace: ws, maxBytes });
  if (!r.ok) throw new Error(r.error || 'Could not load more of this diff');
  const c = splitDiffByFile(r.data.diff)[0];
  f.diff = c ? c.diff : '';
  f.diffTruncated = !!r.data.truncated;
  f.diffBytes = r.data.bytes || 0;          // the whole diff's size, as main reports it
  const key = `${hash}\u0000${ws ? 1 : 0}\u0000${f.oldPath || ''}\u0000${f.path}`;
  _lazyCommitDiffCache.set(key, r.data);
  return { diff: f.diff, truncated: f.diffTruncated, bytes: f.diffBytes };
}

// renderDiff options for one commit-browser file. The truncation notice is per file: in a
// cut commit, a file that arrived whole must not say "the diff was truncated".
function commitFileRenderOpts(opts, f) {
  return Object.assign({}, opts, {
    loadMoreBytes: (f.diffTruncated && opts.hash) ? () => growCommitFileDiff(f, opts.hash) : undefined,
    // A commit's image is compared against its first parent.
    imageRevs: opts.hash ? { oldRev: opts.hash + '^', newRev: opts.hash } : undefined,
    // The chunk has lost its "diff --git" line, and a binary has no +++/--- lines to
    // recover the name from — so the list's own path is the only one there is.
    filePath: f.path,
    diffTruncated: !!f.diffTruncated,
    diffBytes: f.diffBytes || 0
  });
}

const FILE_STATUS_LETTER = { added: 'A', modified: 'M', deleted: 'D', renamed: 'R' };

// Render a commit's changes as a file list + a single-file diff pane into `panelEl`.
// `opts` carries diffTruncated/diffBytes for the truncation notice, and `opts.hash`
// (the commit) so files can be restored from it.
// Per-commit file-browser view state, preserved across re-renders (e.g. the auto-refresh
// on window focus) so a background refresh doesn't reset the file you're viewing, the
// per-commit file filter, your checkbox selection, or the scroll position. Keyed by
// panel id + commit hash; a commit's diff is immutable, so restoring by file path/index
// is always valid. Capped (LRU-ish) so browsing many commits can't grow it unbounded.
const _cfileBrowserState = new Map();
const _CFILE_STATE_MAX = 60;

function renderCommitFileBrowser(panelEl, diffText, opts) {
  opts = opts || {};
  if (!panelEl) return;
  // `opts.fileList` names every file of a commit whose diff was cut (see commitBrowserFiles).
  const files = commitBrowserFiles(splitDiffByFile(diffText), opts.fileList, opts.diffTruncated);
  if (!files.length) {
    panelEl.innerHTML = '<div class="empty-state"><p>No differences.</p></div>';
    return;
  }

  // Say why some files take a moment to open, rather than letting the wait read as a hang.
  const lazyCount = files.filter(f => f.lazy).length;
  const lazyNote = lazyCount
    ? `<div class="cfile-note">This commit's diff is ${Math.round((opts.diffBytes || 0) / 1024 / 1024 * 10) / 10} MB — ` +
      `too large to load at once. ${lazyCount === 1 ? 'One file loads' : `${lazyCount.toLocaleString()} files load`} when opened.</div>`
    : '';

  // A merge is diffed against its first parent (see commitDiffArgs in main). That view
  // cannot tell a file the merge merely carried in from one it changed itself, so main also
  // names those (`merge.resolved`, the combined diff's file list) and they are marked.
  const merge = opts.merge && Array.isArray(opts.merge.parents) && opts.merge.parents.length > 1 ? opts.merge : null;
  const resolved = new Set(merge ? merge.resolved || [] : []);
  const RESOLVED_TITLE = 'Changed by the merge itself: differs from every parent — a conflict resolution, or an edit made while merging';
  const mergeNote = merge
    ? `<div class="cfile-note">Merge commit — changes against its first parent ` +
      `<span class="text-mono">${escapeHtml(String(merge.parents[0]).slice(0, 7))}</span>, ` +
      `i.e. what the merge brought into the branch.` +
      (resolved.size
        ? ` <span class="cfile-resolved">⚔</span> marks ${resolved.size === 1 ? 'the file' : `the ${resolved.size.toLocaleString()} files`} the merge changed itself.`
        : ' No file was changed by the merge itself.') +
      `</div>`
    : '';

  const listHtml = files.map((f, idx) =>
    `<div class="cfile-item${idx === 0 ? ' active' : ''}${f.lazy ? ' cfile-lazy' : ''}" data-cfile="${idx}" title="${escapeHtml(f.path)}${f.lazy ? ' — loads when opened' : ''}">` +
      `<input type="checkbox" class="cfile-check" data-cfile-check="${idx}" title="Select file">` +
      `<span class="cfile-status ${f.status}">${FILE_STATUS_LETTER[f.status] || 'M'}</span>` +
      `<span class="cfile-path">${escapeHtml(f.path)}</span>` +
      (resolved.has(f.path) ? `<span class="cfile-resolved" title="${escapeHtml(RESOLVED_TITLE)}">⚔</span>` : '') +
    `</div>`
  ).join('');

  panelEl.innerHTML =
    `<div class="cfile-browser">` +
      `<div class="cfile-toolbar">` +
        `<label class="cfile-selall"><input type="checkbox" class="cfile-selall-check"> Select all</label>` +
        `<span class="cfile-selcount" aria-live="polite"></span>` +
        `<button class="cfile-restore-btn" type="button" disabled>↩ Restore selected</button>` +
        // Cherry-pick is offered whether or not anything is ticked: with a selection it
        // seeds the dialog, without one the dialog opens on the whole commit.
        (opts.hash ? `<button class="cfile-pick-btn" type="button" title="Replay only some of this commit's files as a new commit on the current branch">⚒ Cherry-pick…</button>` : '') +
        // Same rule as cherry-pick: the ticked files, or the whole commit when none are.
        (opts.hash ? `<button class="cfile-export-btn" type="button" title="Write the ticked files' changes (or the whole commit's) as text to paste to your team">✉ Export changes…</button>` : '') +
      `</div>` +
      `<div class="cfile-searchbar">` +
        `<input type="search" class="cfile-search" placeholder="Filter by path or content…" title="Filter files in this commit by path or diff content" />` +
      `</div>` +
      mergeNote +
      lazyNote +
      `<div class="cfile-list">${listHtml}</div>` +
      `<div class="cfile-diff diff-content" id="cfile-diff"></div>` +
    `</div>`;

  const diffEl = panelEl.querySelector('#cfile-diff');
  // Stash state on the panel so the diff-mode toggle can re-render the *current* file
  // in place, preserving the selected file and scroll positions.
  panelEl._cfiles = files;
  panelEl._cfileOpts = opts;
  panelEl._cfileActive = 0;
  panelEl._cfileHash = opts.hash || null;

  // Restore/track view state across re-renders (see _cfileBrowserState above). Re-insert
  // the entry so it counts as most-recently-used, then evict the oldest beyond the cap.
  const browserKey = (panelEl.id || 'cfile') + '\u0000' + (opts.hash || '');
  const saved = _cfileBrowserState.get(browserKey);
  const store = saved || {};
  _cfileBrowserState.delete(browserKey);
  _cfileBrowserState.set(browserKey, store);
  while (_cfileBrowserState.size > _CFILE_STATE_MAX) {
    _cfileBrowserState.delete(_cfileBrowserState.keys().next().value);
  }
  // Snapshot the current UI into the store. Called after every interaction so a later
  // re-render (refresh) can put the pane back exactly as the user left it.
  const persist = () => {
    store.active = panelEl._cfileActive || 0;
    store.filter = fileSearch ? fileSearch.value : '';
    store.checked = checkedPaths();
    store.scroll = diffEl ? diffEl.scrollTop : 0;
  };

  const paint = (f) => {
    try {
      diffEl.innerHTML = renderDiff(f.diff, commitFileRenderOpts(opts, f));
      hydrateImageDiffs(diffEl);
    } catch (err) {
      diffEl.innerHTML = `<div class="empty-state"><p style="color:var(--crusader-red-bright)">⚔ Failed to render diff: ${escapeHtml(err.message || String(err))}</p></div>`;
    }
    diffEl.scrollTop = 0; // new file → start at top
    persist();
  };

  // Synchronous for a file already in hand; returns a promise when the file has to be
  // fetched first (a cut commit), so the caller can restore scroll once it is drawn.
  const renderOne = (idx) => {
    const f = files[idx];
    if (!f || !diffEl) return;
    panelEl._cfileActive = idx;
    if (!f.lazy) { paint(f); return; }
    diffEl.innerHTML = '<div class="empty-state"><span class="loading"></span></div>';
    persist();
    return ensureCommitFileDiff(f, opts.hash).then(() => {
      // Another file was picked, or the pane was re-rendered, while this one loaded.
      if (panelEl._cfileActive !== idx || !diffEl.isConnected) return;
      const item = panelEl.querySelector(`.cfile-item[data-cfile="${idx}"]`);
      if (item) { item.classList.remove('cfile-lazy'); item.title = f.path; }
      paint(f);
    }, (err) => {
      if (panelEl._cfileActive !== idx || !diffEl.isConnected) return;
      diffEl.innerHTML = `<div class="empty-state"><p style="color:var(--crusader-red-bright)">⚔ Failed to load diff: ${escapeHtml(err.message || String(err))}</p></div>`;
    });
  };

  // --- checkbox / selection plumbing ---
  const list = panelEl.querySelector('.cfile-list');
  const selAll = panelEl.querySelector('.cfile-selall-check');
  const count = panelEl.querySelector('.cfile-selcount');
  const restoreBtn = panelEl.querySelector('.cfile-restore-btn');

  const checkedPaths = () => Array.from(panelEl.querySelectorAll('.cfile-check:checked'))
    .map(cb => files[parseInt(cb.dataset.cfileCheck, 10)]).filter(Boolean).map(f => f.path);

  const syncSelectionUI = () => {
    const checks = Array.from(panelEl.querySelectorAll('.cfile-check'));
    const checkedCount = checks.filter(c => c.checked).length;
    if (count) count.textContent = checkedCount ? `${checkedCount} selected` : '';
    if (restoreBtn) restoreBtn.disabled = checkedCount === 0;
    if (selAll) {
      selAll.checked = checkedCount > 0 && checkedCount === checks.length;
      selAll.indeterminate = checkedCount > 0 && checkedCount < checks.length;
    }
  };

  list.addEventListener('click', (e) => {
    // Clicking the checkbox toggles selection without changing the previewed file.
    if (e.target.closest('.cfile-check')) { syncSelectionUI(); persist(); return; }
    const item = e.target.closest('.cfile-item');
    if (!item) return;
    panelEl.querySelectorAll('.cfile-item').forEach(el => el.classList.toggle('active', el === item));
    renderOne(parseInt(item.dataset.cfile, 10));
  });

  list.addEventListener('contextmenu', (e) => {
    const item = e.target.closest('.cfile-item');
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();
    const idx = parseInt(item.dataset.cfile, 10);
    const rightClickedPath = files[idx] && files[idx].path;
    // Operate on the checked set if any; otherwise the right-clicked file.
    let targets = checkedPaths();
    if (!targets.length && rightClickedPath) targets = [rightClickedPath];
    showCommitFileContextMenu(panelEl._cfileHash, targets, rightClickedPath, e.pageX, e.pageY);
  });

  if (selAll) selAll.addEventListener('change', () => {
    panelEl.querySelectorAll('.cfile-check').forEach(c => { c.checked = selAll.checked; });
    syncSelectionUI();
    persist();
  });

  if (restoreBtn) restoreBtn.addEventListener('click', () => {
    const paths = checkedPaths();
    if (paths.length) restoreFilesFromCommit(panelEl._cfileHash, paths);
  });

  const pickBtn = panelEl.querySelector('.cfile-pick-btn');
  if (pickBtn) pickBtn.addEventListener('click', () => {
    openPartialCherryPick(panelEl._cfileHash, checkedPaths());
  });

  const exportBtn = panelEl.querySelector('.cfile-export-btn');
  if (exportBtn) exportBtn.addEventListener('click', () => {
    openExportChanges(panelEl._cfileHash, checkedPaths());
  });

  // File filter — show only items whose path matches the query (all terms must match).
  const fileSearch = panelEl.querySelector('.cfile-search');
  let applyFileFilter = () => {};
  if (fileSearch) {
    let ft = null;
    applyFileFilter = () => {
      const q = fileSearch.value.trim().toLowerCase();
      const terms = q.split(/\s+/).filter(Boolean);
      let visible = 0;
      panelEl.querySelectorAll('.cfile-item').forEach(item => {
        const idx = parseInt(item.dataset.cfile, 10);
        const f = files[idx] || {};
        const path = (f.path || '').toLowerCase();
        // Match the file path OR the file's diff content, so you can locate a file by a
        // function/identifier inside its changes — not just by its name.
        const body = (f.diff || '').toLowerCase();
        const show = !terms.length || terms.every(t => path.includes(t) || body.includes(t));
        item.style.display = show ? '' : 'none';
        if (show) visible++;
      });
      fileSearch.classList.toggle('has-no-matches', !!q && visible === 0);
      return visible;
    };
    fileSearch.oninput = () => { clearTimeout(ft); ft = setTimeout(() => { applyFileFilter(); persist(); }, 120); };
    fileSearch.onkeydown = (e) => {
      if (e.key === 'Escape') { fileSearch.value = ''; applyFileFilter(); persist(); }
    };
  }

  // Restore the view state saved from a previous render of this same commit (file
  // filter, checkbox selection, the active file, and the diff scroll position) so a
  // background refresh — e.g. the auto-refresh on window focus — doesn't disrupt what
  // you're looking at. Capture the saved scroll first: renderOne() calls persist(),
  // which would otherwise overwrite store.scroll before we restore it.
  let initialIdx = 0;
  const savedScroll = (saved && typeof saved.scroll === 'number') ? saved.scroll : 0;

  // Seed the per-commit file filter from the commit list's own query (`opts.fileFilter`), so
  // the files the commit was matched on surface immediately. This runs on the first look at
  // a commit and again whenever that query changes — clicking back to a commit under a new
  // query must not keep showing the previous query's matches. A filter the user typed is
  // never overwritten: only a value we put there ourselves is replaced, which is what
  // `seededFrom` records.
  const seed = opts.fileFilter || '';
  const ownSeedIntact = !saved || (saved.filter || '') === (saved.seededFrom || '');
  if (fileSearch && seed !== (store.seededFrom || '') && ownSeedIntact) {
    fileSearch.value = seed;
    // If the query matched nothing literally — e.g. a regex with metacharacters the
    // substring filter can't reproduce — fall back to showing every file rather than an
    // empty list. An emptied seed (the outer filter was cleared) just clears the box.
    if (seed && !applyFileFilter()) { fileSearch.value = ''; }
    applyFileFilter();
    // Record what was actually left in the box, not what was asked for: after the
    // no-matches fallback those differ, and storing the asked-for value would make the box
    // look hand-edited and freeze out every later seed.
    store.seededFrom = fileSearch.value;
  } else if (saved && fileSearch && saved.filter) {
    fileSearch.value = saved.filter;
    applyFileFilter();
  }

  if (saved) {
    if (saved.checked && saved.checked.length) {
      const checkedSet = new Set(saved.checked);
      panelEl.querySelectorAll('.cfile-check').forEach(cb => {
        const f = files[parseInt(cb.dataset.cfileCheck, 10)];
        if (f && checkedSet.has(f.path)) cb.checked = true;
      });
    }
    if (typeof saved.active === 'number' && files[saved.active]) initialIdx = saved.active;
  }

  // Highlight and render the active file (restored, or the first one by default).
  panelEl.querySelectorAll('.cfile-item').forEach(el =>
    el.classList.toggle('active', parseInt(el.dataset.cfile, 10) === initialIdx));
  const pending = renderOne(initialIdx);
  if (savedScroll) {
    if (pending) pending.then(() => { if (panelEl._cfileActive === initialIdx) diffEl.scrollTop = savedScroll; });
    else diffEl.scrollTop = savedScroll;
  }
  syncSelectionUI();

  // Track the diff scroll position as the user scrolls so a later refresh restores it.
  if (diffEl) diffEl.addEventListener('scroll', () => { store.scroll = diffEl.scrollTop; });
}

// ---- Open in editor ------------------------------------------------------------------
// Main decides which editor (Settings → General, lib/editors.js); the renderer only keeps
// its name for the menu label. Fetched a few seconds after load — detection runs
// Visual Studio's vswhere, which has no business on the startup path — and again after
// Settings is saved. Until it answers, the label just says "editor".
let _editorName = null;
async function refreshEditorName(force) {
  try {
    const r = await gs.editorList({ force: !!force });
    _editorName = (r && r.ok && r.data.resolvedName) || '';
  } catch (e) { _editorName = ''; }
}
function editorMenuLabel(prefix) {
  if (_editorName === null) { _editorName = ''; refreshEditorName(); }
  return `${prefix} ${_editorName || 'editor'}`;
}
if (typeof window !== 'undefined' && typeof gs !== 'undefined') {
  setTimeout(() => { if (_editorName === null) refreshEditorName(); }, 4000);
}

function reportEditorOpen(r, what) {
  if (!r || !r.ok) { showToast((r && r.error) || 'Could not open the editor', 'error', 6000); return; }
  const d = r.data || {};
  if (d.fellBack) {
    showToast(`The editor chosen in Settings was not found — opened in ${d.name} instead`, 'info', 6000);
  } else if (d.missing && d.missing.length) {
    showToast(`Opened ${d.opened} in ${d.name}; ${d.missing.length} not on disk`, 'info', 5000);
  } else {
    showToast(`Opening ${what} in ${d.name}…`, 'info', 2500);
  }
}

async function openPathsInEditor(paths) {
  const r = await gs.openInEditor(paths);
  reportEditorOpen(r, paths.length === 1 ? shortenPath(paths[0]) : `${paths.length} files`);
}

async function openCommitVersionInEditor(hash, p) {
  const r = await gs.openInEditorAtCommit(hash, p);
  reportEditorOpen(r, `${shortenPath(p)} @ ${hash.slice(0, 7)}`);
}

// Context menu for a file (or selected files) within a commit preview.
// `opts.beforeDialog` runs before any item that opens a modal or overlay. The pop-out diff
// viewer passes its own close here: it sits above every modal layer, so a dialog opened
// from it would appear behind it.
function showCommitFileContextMenu(hash, targetPaths, rightClickedPath, x, y, opts = {}) {
  const many = targetPaths.length > 1;
  const label = many ? `Restore ${targetPaths.length} files to working tree`
                      : `Restore “${shortenPath(rightClickedPath || targetPaths[0])}” to working tree`;
  const focus = rightClickedPath || targetPaths[0];
  const dialog = (fn) => () => { if (opts.beforeDialog) opts.beforeDialog(); return fn(); };
  const items = [
    { label, icon: '↩', action: dialog(() => restoreFilesFromCommit(hash, targetPaths)) },
    { label: many ? `Cherry-pick these ${targetPaths.length} files onto current…` : 'Cherry-pick this file onto current…',
      icon: '⚒', action: dialog(() => openPartialCherryPick(hash, targetPaths)) },
    { label: many ? `Export changes of these ${targetPaths.length} files as text…` : 'Export changes as text…',
      icon: '✉', action: dialog(() => openExportChanges(hash, targetPaths)) },
    'sep',
    { label: 'File history…', icon: '⌛', action: dialog(() => openFileHistory(focus)) },
    { label: 'Blame at this commit…', icon: '⚔', action: dialog(() => openBlame(focus, { rev: hash })) },
    // The third lens on the same file: history shows where it has been, blame who put it
    // there, and this what it looked like in the commits that are no longer in history.
    { label: 'Peek at its soul…', icon: '☠', action: dialog(() => openSoulOfFile(focus)) },
    'sep',
    // The file as it is on disk now (editable), and — one file at a time — as this commit
    // has it (a read-only copy in a temp folder).
    { label: editorMenuLabel('Open in') + (many ? ` (${targetPaths.length})` : ''), icon: '✎',
      action: () => openPathsInEditor(targetPaths) },
    ...(many ? [] : [{ label: editorMenuLabel(`Open ${hash.slice(0, 7)}'s version in`), icon: '✎',
      action: () => openCommitVersionInEditor(hash, focus) }]),
    'sep',
    { label: 'Copy path' + (many ? 's' : ''), icon: '⎘',
      action: () => copyText(targetPaths.join('\n'), 'Path' + (many ? 's' : '') + ' copied') },
    { label: 'Copy absolute path' + (many ? 's' : ''), icon: '⎘',
      action: () => copyText(targetPaths.map(absoluteRepoPath).join('\n'),
                             'Absolute path' + (many ? 's' : '') + ' copied') },
    { label: many ? `Zip these ${targetPaths.length} files` : 'Zip this file', icon: '▣',
      action: () => zipCommitFiles(hash, targetPaths) }
  ];
  // Single file only, as in the Changes list. The commit's version of a file may no longer
  // be on disk (deleted or renamed since), in which case main opens the nearest folder.
  if (!many) {
    items.push({ label: 'Show in File Explorer', icon: '⛬', action: async () => {
      const r = await gs.revealPath(focus);
      if (!r.ok) { showToast(r.error || 'Could not open the folder', 'error', 5000); return; }
      if (r.data && !r.data.revealed) showToast('File is no longer on disk — opened its folder', 'info', 4000);
    }});
  }
  showContextMenu(items, x, y);
}

// The zip holds each file as this commit has it (not the working tree), and lands in the
// repository's root folder, which main then opens with the zip selected.
async function zipCommitFiles(hash, paths) {
  showToast(`Zipping ${paths.length} file${paths.length === 1 ? '' : 's'}…`, 'info', 2000);
  const r = await gs.zipCommitFiles(hash, paths);
  if (!r.ok) { showToast(r.error || 'Could not create the zip', 'error', 6000); return; }
  const name = r.data.path.split(/[\\/]/).pop();
  const skipped = r.data.skipped.length
    ? ` — ${r.data.skipped.length} deleted in this commit, left out` : '';
  showToast(`Created ${name} (${r.data.count} file${r.data.count === 1 ? '' : 's'})${skipped}`,
            'success', 5000);
}

// ✉ Export changes: some files of a commit as readable text, for a teammate who cannot take
// the commit and will redo the edits by hand. Main diffs and formats (lib/change-export.js)
// and returns both Markdown and plain text, so switching format here costs nothing; context
// and whitespace change the diff itself and ask again. The choices last the session.
const _exportPrefs = { format: 'markdown', context: '3' };

async function openExportChanges(hash, paths, opts = {}) {
  if (!hash) return;
  if (opts.beforeDialog) opts.beforeDialog();
  paths = Array.from(new Set(paths || []));
  const scope = paths.length
    ? (paths.length === 1 ? `<code class="text-mono">${escapeHtml(paths[0])}</code>` : `${paths.length} selected files`)
    : 'every file';
  const body = document.createElement('div');
  body.className = 'chx';
  body.innerHTML = `
    <p class="modal-text">Changes to ${scope} in <code class="text-mono text-red">${escapeHtml(hash.slice(0, 7))}</code>,
      written out so they can be redone by hand.</p>
    <div class="chx-opts">
      <label>Format
        <select class="modal-input chx-format">
          <option value="markdown">Markdown — Teams, Slack, Discord, GitHub</option>
          <option value="text">Plain text — email, anywhere</option>
        </select>
      </label>
      <label>Context
        <select class="modal-input chx-context">
          <option value="3">3 lines around each change</option>
          <option value="10">10 lines around each change</option>
          <option value="function">The whole method / function</option>
        </select>
      </label>
      <label class="chx-check"><input type="checkbox" class="chx-ws"> Ignore whitespace</label>
    </div>
    <textarea class="modal-input chx-out" readonly spellcheck="false" wrap="off"></textarea>
    <div class="chx-status text-muted" aria-live="polite"></div>`;

  const fmtSel = body.querySelector('.chx-format');
  const ctxSel = body.querySelector('.chx-context');
  const wsBox = body.querySelector('.chx-ws');
  const out = body.querySelector('.chx-out');
  const status = body.querySelector('.chx-status');
  fmtSel.value = _exportPrefs.format;
  ctxSel.value = _exportPrefs.context;
  wsBox.checked = !!(typeof state !== 'undefined' && state.diffIgnoreWhitespace);

  let result = null;
  let seq = 0;
  const current = () => result ? (fmtSel.value === 'text' ? result.text : result.markdown) : '';
  const show = () => {
    out.value = current();
    if (!result) return;
    const kb = Math.max(1, Math.round(out.value.length / 1024));
    status.textContent = `${result.fileCount} file${result.fileCount === 1 ? '' : 's'} · ${kb} KB` +
      (result.truncated ? ' · cut at the size limit — export fewer files for the rest' : '');
  };
  const load = async () => {
    const my = ++seq;
    result = null;
    out.value = '';
    status.textContent = 'Reading the commit…';
    copyBtn.disabled = saveBtn.disabled = true;
    const r = await gs.exportCommitChanges({ hash, paths, context: ctxSel.value, ignoreWhitespace: wsBox.checked });
    if (my !== seq || !out.isConnected) return;
    if (!r.ok) { status.textContent = '⚔ ' + (r.error || 'Could not export the changes'); return; }
    result = r.data;
    copyBtn.disabled = saveBtn.disabled = false;
    show();
  };

  fmtSel.onchange = () => { _exportPrefs.format = fmtSel.value; show(); };
  ctxSel.onchange = () => { _exportPrefs.context = ctxSel.value; load(); };
  wsBox.onchange = load;

  const closeBtn = document.createElement('button');
  closeBtn.className = 'btn-medieval';
  closeBtn.textContent = 'Close';
  closeBtn.onclick = () => modal.hide();
  const saveBtn = document.createElement('button');
  saveBtn.className = 'btn-medieval';
  saveBtn.textContent = '⤓ Save…';
  saveBtn.onclick = async () => {
    if (!result) return;
    const ext = fmtSel.value === 'text' ? 'txt' : 'md';
    const r = await gs.saveTextExport({ content: current(), defaultName: `changes-${result.short}.${ext}`, title: 'Save Changes' });
    if (!r.ok) { showToast(r.error || 'Could not save', 'error', 5000); return; }
    if (r.data && r.data.saved) showToast(`Saved ${r.data.path.split(/[\\/]/).pop()}`, 'success', 3000);
  };
  const copyBtn = document.createElement('button');
  copyBtn.className = 'btn-medieval primary';
  copyBtn.textContent = '⎘ Copy';
  copyBtn.onclick = () => { if (result) copyText(current(), 'Changes copied — paste them to your team'); };

  modal.show({ title: '✉ Export Changes', body, footer: [closeBtn, saveBtn, copyBtn], cls: 'chx-modal' });
  load();
}

function shortenPath(p) {
  if (!p) return '';
  const parts = p.split('/');
  return parts.length > 2 ? '…/' + parts.slice(-2).join('/') : p;
}

// Restore files from a commit into the current working tree (git checkout <hash> -- paths).
async function restoreFilesFromCommit(hash, paths) {
  if (!hash || !paths || !paths.length) return;
  const many = paths.length > 1;
  const confirmed = await modal.confirm({
    title: many ? `Restore ${paths.length} Files` : 'Restore File',
    message: many
      ? `Overwrite ${paths.length} files in your working tree with their version from commit ${hash.slice(0,7)}? This changes your working files.`
      : `Overwrite “${paths[0]}” in your working tree with its version from commit ${hash.slice(0,7)}? This changes your working file.`,
    confirmText: 'Restore',
    cancelText: 'Cancel'
  });
  if (!confirmed) return;
  const r = await withLoading('Restoring', () => gs.restoreFromCommit(hash, paths));
  if (!r.ok) { showToast(r.error || 'Restore failed', 'error', 6000); return; }
  showToast(many ? `Restored ${paths.length} files` : 'File restored', 'success');
  await refreshAll();
}

// Re-render only the currently-selected file's diff in the active browser(s) — used by
// the unified/split toggle so it doesn't rebuild the whole pane (which would reset the
// selected file and scroll position).
function rerenderActiveCommitFile(panelEl) {
  if (!panelEl || !panelEl._cfiles) return false;
  const diffEl = panelEl.querySelector('#cfile-diff');
  if (!diffEl) return false;
  const f = panelEl._cfiles[panelEl._cfileActive || 0];
  if (!f) return false;
  // Still loading: it is drawn when it arrives, and renderDiff reads the mode then.
  if (f.lazy) return true;
  const prevScroll = diffEl.scrollTop;
  try {
    diffEl.innerHTML = renderDiff(f.diff, commitFileRenderOpts(panelEl._cfileOpts || {}, f));
    hydrateImageDiffs(diffEl);
  } catch (err) {
    diffEl.innerHTML = `<div class="empty-state"><p style="color:var(--crusader-red-bright)">⚔ ${escapeHtml(err.message || String(err))}</p></div>`;
  }
  diffEl.scrollTop = prevScroll; // keep the diff scroll position across mode switch
  return true;
}
function classifyFile(file) {
  // Returns { status, letter, staged }
  const idx = (file.index || ' ').trim();
  const wt = (file.working_dir || ' ').trim();

  if (file.path && state.status && state.status.not_added && state.status.not_added.includes(file.path)) {
    return { status: 'untracked', letter: 'U', staged: false };
  }
  if (idx === '?' || wt === '?') return { status: 'untracked', letter: 'U', staged: false };

  const map = {
    A: { status: 'added', letter: 'A' },
    M: { status: 'modified', letter: 'M' },
    D: { status: 'deleted', letter: 'D' },
    R: { status: 'renamed', letter: 'R' },
    C: { status: 'renamed', letter: 'C' },
    U: { status: 'conflicted', letter: 'U' }
  };
  if (idx && idx !== ' ' && map[idx]) return { ...map[idx], staged: true };
  if (wt && wt !== ' ' && map[wt]) return { ...map[wt], staged: false };
  return { status: 'modified', letter: '?', staged: false };
}

// ============================================

// ============================================
// IGNORE-WHITESPACE NOTICE
// ============================================
// Partial staging is unavailable while -w is on, and silently missing buttons is worse
// than a one-line explanation of why.
function whitespaceNoticeHtml() {
  return `<div class="diff-notice ws-notice">` +
    `⇥ Whitespace-only changes are hidden. Hunk and line staging are unavailable in this mode, ` +
    `because a whitespace-ignoring diff doesn't describe the real byte changes. ` +
    `<button class="dhunk-btn" data-diffws="1">Show whitespace</button>` +
  `</div>`;
}

// ============================================
// IMAGE DIFF
// ============================================
// Binary files used to render as nothing but "Binary files … differ". For images that
// throws away the one thing the user actually wants, so we show both versions instead —
// side by side, as an opacity blend, or under a swipe divider.
const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'bmp', 'webp', 'ico', 'svg', 'avif']);
// Formats a browser cannot draw but Unity projects are full of; decodeTga/decodePsd turn
// them into pixels, and hydrateImageDiffs into an <img>-able URL.
const DECODED_IMAGE_EXT = new Set(['tga', 'psd']);

function isImagePath(p) {
  if (!p) return false;
  const ext = String(p).split('.').pop().toLowerCase();
  return IMAGE_EXTENSIONS.has(ext) || DECODED_IMAGE_EXT.has(ext);
}

// Object URLs of decoded TGA/PSD sides, released once the diff that showed them is gone —
// a full-size PNG of a 4K texture is tens of megabytes.
let _decodedImageUrls = [];

// Replace a TGA/PSD side's raw bytes with a PNG the <img> can show, in place. A file that
// cannot be decoded keeps a reason instead (decodeError), which the pane shows.
async function decodeImageSide(side, ext, node) {
  if (!side || !side.exists || !side.dataUri) return;
  const img = ext === 'tga' ? decodeTga(sduBytesFromDataUri(side.dataUri)) : decodePsd(sduBytesFromDataUri(side.dataUri));
  side.dataUri = null;
  if (img.error) { side.decodeError = img.error; return; }
  const canvas = document.createElement('canvas');
  canvas.width = img.width; canvas.height = img.height;
  canvas.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
  const blob = await new Promise(res => canvas.toBlob(res, 'image/png'));
  if (!blob) { side.decodeError = 'Could not draw this image'; return; }
  side.dataUri = URL.createObjectURL(blob);
  _decodedImageUrls.push({ url: side.dataUri, node });
}

// Emitted synchronously by the renderers in place of the binary notice; the actual bytes
// are fetched afterwards by hydrateImageDiffs, because renderDiff has to stay synchronous.
function imageDiffPlaceholderHtml(filePath, revs) {
  const oldRev = (revs && revs.oldRev) || 'HEAD';
  const newRev = (revs && revs.newRev) || 'WORKTREE';
  return `<div class="imgdiff" data-imgdiff="1"` +
    ` data-path="${escapeHtml(filePath)}"` +
    ` data-oldrev="${escapeHtml(oldRev)}"` +
    ` data-newrev="${escapeHtml(newRev)}">` +
    `<div class="imgdiff-loading"><span class="loading"></span> Loading image…</div>` +
  `</div>`;
}

// Fetch both sides for every un-hydrated image-diff container inside `root`. Safe to call
// after any innerHTML assignment; containers already loaded are skipped.
async function hydrateImageDiffs(root) {
  if (!root) return;
  // Every diff pane calls this after rendering, so it is also where smart views start.
  hydrateSmartDiffs(root);
  const nodes = Array.from(root.querySelectorAll('.imgdiff[data-imgdiff="1"]:not(.loaded)'));
  if (nodes.length) {
    _decodedImageUrls = _decodedImageUrls.filter(e => e.node.isConnected || (URL.revokeObjectURL(e.url), false));
  }
  for (const node of nodes) {
    node.classList.add('loaded');   // claim it before awaiting, so a re-entrant call skips it
    const filePath = node.dataset.path;
    const oldRev = node.dataset.oldrev;
    const newRev = node.dataset.newrev;
    try {
      // The import settings ride along: in a Unity project they decide the size a texture
      // actually ships at, which the file's own pixels do not say.
      const [oldR, newR, imp] = await Promise.all([
        gs.fileBlob({ rev: oldRev, path: filePath }),
        gs.fileBlob({ rev: newRev, path: filePath }),
        gs.textureImport({ path: filePath, oldRev, newRev }).catch(() => null),
      ]);
      const before = oldR && oldR.ok ? oldR.data : null;
      const after = newR && newR.ok ? newR.data : null;
      const ext = fileExt(filePath);
      if (DECODED_IMAGE_EXT.has(ext)) {
        // Identical sides (only the .meta changed) are decoded once and shared.
        const same = before && after && before.dataUri && before.dataUri === after.dataUri;
        await decodeImageSide(before, ext, node);
        if (same) Object.assign(after, { dataUri: before.dataUri, decodeError: before.decodeError, same: true });
        else await decodeImageSide(after, ext, node);
      }
      renderImageDiff(node, {
        path: filePath,
        before,
        after,
        unity: imp && imp.ok && (imp.data.before || imp.data.after) ? imp.data : null,
        // The import settings can be edited when the new side is the working tree's .meta.
        editable: newRev === 'WORKTREE' && !!(imp && imp.ok && imp.data.after),
      });
    } catch (err) {
      node.innerHTML = `<div class="imgdiff-error">Could not load the image: ${escapeHtml(err.message || String(err))}</div>`;
    }
  }
}

function formatBytes(n) {
  if (!n && n !== 0) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(2) + ' MB';
}

// The size Unity imports a w×h source at, given its settings (lib/texture-import.js) and the
// Max Size in force for a platform. Non-power-of-two sources are rescaled first, per axis,
// unless the setting is None or the texture is a Sprite (Unity never rescales sprites);
// then the larger side is capped at Max Size, keeping the aspect ratio.
function unityImportedSize(w, h, s, maxSize) {
  if (!w || !h) return null;
  const pot = (n) => (n & (n - 1)) === 0;
  if (s && s.npotScale && s.textureType !== 8 && (!pot(w) || !pot(h))) {
    const lower = (n) => 2 ** Math.floor(Math.log2(n));
    const fit = {
      1: (n) => (pot(n) ? n : (n - lower(n) < lower(n) * 2 - n ? lower(n) : lower(n) * 2)),
      2: (n) => (pot(n) ? n : lower(n) * 2),
      3: (n) => lower(n),
    }[s.npotScale];
    if (fit) { w = fit(w); h = fit(h); }
  }
  const m = Math.max(w, h);
  if (maxSize && m > maxSize) {
    const k = maxSize / m;
    w = Math.max(1, Math.round(w * k));
    h = Math.max(1, Math.round(h * k));
  }
  return { w, h };
}

// The Unity panel of an image diff: what each platform actually ships (imported size and
// format, before → after), and every import setting the diff changed. `sizes` holds the
// source dimensions per side, as far as they have been measured yet.
function textureImportHtml(imp, sizes) {
  if (!imp || (!imp.before && !imp.after)) return '';
  const a = imp.before, b = imp.after;
  const sz = (d) => (d ? `${d.w}×${d.h}` : '—');
  const pair = (x, y, cls) => {
    if (!a) return `<span class="${cls || ''}">${escapeHtml(y)}</span>`;
    if (!b) return `<span class="${cls || ''}">${escapeHtml(x)}</span>`;
    return x === y ? `<span class="${cls || ''}">${escapeHtml(x)}</span>`
      : `<span class="imgu-was">${escapeHtml(x)}</span> → <span class="imgu-now ${cls || ''}">${escapeHtml(y)}</span>`;
  };
  // Default, then every platform overridden on either side.
  const rows = [{ name: 'Default', pa: a && a.default, pb: b && b.default }];
  const targets = new Set([...(a ? a.platforms : []), ...(b ? b.platforms : [])].filter(p => p.overridden).map(p => p.target));
  for (const t of targets) {
    const pick = (s) => { const p = s && s.platforms.find(x => x.target === t); return p && p.overridden ? p : null; };
    const pa = pick(a), pb = pick(b);
    rows.push({ name: (pb || pa).name, pa: pa || (a && a.default), pb: pb || (b && b.default), inherits: { a: !pa, b: !pb } });
  }
  const src = sizes.after || sizes.before;
  const body = rows.map(r => {
    const ia = a && r.pa ? unityImportedSize(sizes.before && sizes.before.w, sizes.before && sizes.before.h, a, r.pa.maxTextureSize) : null;
    const ib = b && r.pb ? unityImportedSize(sizes.after && sizes.after.w, sizes.after && sizes.after.h, b, r.pb.maxTextureSize) : null;
    const max = (p, inh) => (p ? (inh ? `${p.maxTextureSize} (default)` : String(p.maxTextureSize)) : '—');
    const fmt = (p, inh) => (p ? (inh ? `${p.formatLabel} (default)` : p.formatLabel) : '—');
    const shown = ib || ia;
    const scaled = shown && src && (shown.w < src.w || shown.h < src.h);
    const changed = a && b && (sz(ia) !== sz(ib) || max(r.pa, r.inherits && r.inherits.a) !== max(r.pb, r.inherits && r.inherits.b) ||
      fmt(r.pa, r.inherits && r.inherits.a) !== fmt(r.pb, r.inherits && r.inherits.b));
    return `<tr class="${changed ? 'changed' : ''}"><td class="imgu-plat">${escapeHtml(r.name)}${r.name === 'Default' ? '' : ' <span class="imgu-ov">override</span>'}</td>` +
      `<td>${pair(max(r.pa, r.inherits && r.inherits.a), max(r.pb, r.inherits && r.inherits.b))}</td>` +
      `<td title="${scaled ? 'Smaller than the source file: Unity downscales it at import' : ''}">${pair(sz(ia), sz(ib), scaled ? 'imgu-scaled' : '')}</td>` +
      `<td>${pair(fmt(r.pa, r.inherits && r.inherits.a), fmt(r.pb, r.inherits && r.inherits.b))}</td></tr>`;
  }).join('');
  const s = b || a;
  const changes = imp.changes || [];
  const changeList = changes.length
    ? `<div class="imgu-changes"><span class="imgu-changes-title">Import settings changed</span>` +
        changes.map(c => `<span class="imgu-change"><b>${escapeHtml(c.label)}</b> ${escapeHtml(String(c.before ?? '—'))} → ${escapeHtml(String(c.after ?? '—'))}</span>`).join('') +
      `</div>`
    : '';
  const note = !a ? 'import settings added' : !b ? 'import settings removed' : '';
  return `<div class="imgu-head"><span class="imgu-title">Unity import</span>` +
      `<span class="imgu-type">${escapeHtml(s.typeName || '')}</span>` +
      (src ? `<span class="imgu-src">source ${sz(src)}</span>` : '') +
      (note ? `<span class="imgu-src">${note}</span>` : '') + `</div>` +
    `<table class="imgu-table"><tr><th>Platform</th><th>Max Size</th><th>In the build</th><th>Format</th></tr>${body}</table>` +
    changeList;
}

function renderImageDiff(node, data) {
  const before = data.before && data.before.exists ? data.before : null;
  const after = data.after && data.after.exists ? data.after : null;

  if (!before && !after) {
    node.innerHTML = `<div class="imgdiff-error">Neither version of this image could be read.</div>`;
    return;
  }
  const tooLarge = (before && before.tooLarge) || (after && after.tooLarge);
  if (tooLarge) {
    // No pixels, but the import settings still apply — and big source files are exactly the
    // ones whose Max Size matters — so the Unity panel and its editor stay.
    node.innerHTML = `<div class="imgdiff-error">This image is too large to preview ` +
      `(${escapeHtml(formatBytes((after || before).bytes))}).</div>` +
      (data.unity ? `<div class="imgdiff-unity">${textureImportHtml(data.unity, {})}</div>` : '') +
      (data.editable ? `<div class="imgdiff-unity-edit" data-path="${escapeHtml(data.path)}"></div>` : '');
    const head = data.editable && node.querySelector('.imgu-head');
    if (head && typeof textureEditToggleHtml === 'function') head.insertAdjacentHTML('beforeend', textureEditToggleHtml(data.path));
    if (data.editable && typeof wireTextureEditor === 'function') wireTextureEditor(node, data.path);
    return;
  }

  // Added / deleted images only have one side, so the comparison modes are meaningless —
  // show the single version with a clear label instead of an empty pane beside it. The
  // same goes for identical sides, which is what a texture whose .meta alone changed has.
  const identical = !!(before && after && (after.same ||
    (before.dataUri && before.dataUri === after.dataUri) ||
    (before.lfs && after.lfs && before.lfs.oid === after.lfs.oid)));
  const single = !before || !after || identical;
  const kind = identical ? 'unchanged' : !before ? 'added' : (!after ? 'deleted' : 'changed');

  // An LFS image whose object was never downloaded exists, but has no pixels to show.
  const imgOf = (s, alt) => !s ? '' : s.lfsMissing
    ? `<div class="imgdiff-absent">LFS object not downloaded — <code>git lfs fetch</code> gets it</div>`
    : s.decodeError ? `<div class="imgdiff-absent">${escapeHtml(s.decodeError)}</div>`
    : `<img class="imgdiff-img" src="${s.dataUri}" alt="${alt}" />`;
  const beforeImg = imgOf(before, 'before');
  const afterImg = imgOf(after, 'after');

  const modeBar = single ? '' : `
    <div class="imgdiff-modes">
      <button class="imgdiff-mode active" data-imgmode="side">◫ Side by side</button>
      <button class="imgdiff-mode" data-imgmode="blend">◐ Blend</button>
      <button class="imgdiff-mode" data-imgmode="swipe">⇹ Swipe</button>
      <label class="imgdiff-slider-wrap">
        <input type="range" class="imgdiff-slider" min="0" max="100" value="50" />
      </label>
    </div>`;

  node.innerHTML = `
    <div class="imgdiff-head">
      <span class="imgdiff-kind ${kind}">${kind}</span>
      <span class="imgdiff-name">${escapeHtml(data.path)}</span>
      <span class="imgdiff-meta" id="imgdiff-dims"></span>
    </div>
    <div class="imgdiff-unity"></div>
    ${data.editable ? `<div class="imgdiff-unity-edit" data-path="${escapeHtml(data.path)}"></div>` : ''}
    ${modeBar}
    <div class="imgdiff-stage mode-side">
      ${identical ? '' : `<div class="imgdiff-pane before">
        <div class="imgdiff-pane-label">before ${before ? '· ' + escapeHtml(formatBytes(before.bytes)) : '· absent'}</div>
        <div class="imgdiff-frame">${beforeImg || '<div class="imgdiff-absent">did not exist</div>'}</div>
      </div>`}
      <div class="imgdiff-pane after">
        <div class="imgdiff-pane-label">${identical ? 'pixels unchanged' : 'after'} ${after ? '· ' + escapeHtml(formatBytes(after.bytes)) : '· absent'}</div>
        <div class="imgdiff-frame">${afterImg || '<div class="imgdiff-absent">deleted</div>'}</div>
      </div>
    </div>`;

  const stage = node.querySelector('.imgdiff-stage');
  const slider = node.querySelector('.imgdiff-slider');
  const dims = node.querySelector('#imgdiff-dims');
  const unityBox = node.querySelector('.imgdiff-unity');

  // Report the pixel dimensions once the images decode — a resize is often the whole
  // point of the change and is invisible otherwise. The Unity panel needs them too: an
  // imported size is the source size after the importer's rules.
  const measured = {};
  const sizes = {};
  const report = () => {
    const parts = [];
    if (measured.before) parts.push(`before ${measured.before}`);
    if (measured.after) parts.push(`${identical ? '' : 'after '}${measured.after}`);
    if (dims) dims.textContent = parts.join('  →  ');
    if (unityBox) unityBox.innerHTML = textureImportHtml(data.unity, identical ? { before: sizes.after, after: sizes.after } : sizes);
    // The edit toggle rides in the panel's header, which this redraws as the images measure.
    const head = unityBox && data.editable && unityBox.querySelector('.imgu-head');
    if (head && typeof textureEditToggleHtml === 'function') head.insertAdjacentHTML('beforeend', textureEditToggleHtml(data.path));
  };
  report();
  if (data.editable && typeof wireTextureEditor === 'function') wireTextureEditor(node, data.path);
  node.querySelectorAll('.imgdiff-img').forEach(img => {
    const which = img.getAttribute('alt');
    const done = () => {
      measured[which] = `${img.naturalWidth}×${img.naturalHeight}`;
      sizes[which] = { w: img.naturalWidth, h: img.naturalHeight };
      report();
    };
    if (img.complete && img.naturalWidth) done();
    else img.addEventListener('load', done, { once: true });
  });

  if (single) return;

  const applyMode = (mode) => {
    stage.classList.remove('mode-side', 'mode-blend', 'mode-swipe');
    stage.classList.add('mode-' + mode);
    applySlider();
  };

  // In blend mode the slider is the "after" layer's opacity; in swipe mode it's the
  // position of the reveal edge. Side-by-side ignores it.
  const applySlider = () => {
    if (!slider) return;
    const v = Number(slider.value);
    const afterPane = node.querySelector('.imgdiff-pane.after');
    if (stage.classList.contains('mode-blend')) {
      afterPane.style.opacity = String(v / 100);
      afterPane.style.clipPath = '';
    } else if (stage.classList.contains('mode-swipe')) {
      afterPane.style.opacity = '1';
      afterPane.style.clipPath = `inset(0 0 0 ${v}%)`;
    } else {
      afterPane.style.opacity = '';
      afterPane.style.clipPath = '';
    }
  };

  node.querySelectorAll('.imgdiff-mode').forEach(btn => {
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      node.querySelectorAll('.imgdiff-mode').forEach(b => b.classList.toggle('active', b === btn));
      applyMode(btn.dataset.imgmode);
    };
  });
  if (slider) slider.oninput = applySlider;
  applyMode('side');
}

// ============================================
// SMART DIFF (binary, LFS, media, Unity assets)
// ============================================
// What to show for a file whose line diff says nothing a person can use:
//   - an LFS-tracked file, whose diff is the pointer (version / oid / size);
//   - a binary, whose diff is "Binary files … differ";
//   - a Unity YAML asset (scene, prefab, material…), whose diff is real text but reads as
//     thousands of lines of reshuffled fileIDs.
// Images keep their before/after viewer (now fed the real LFS content by repo:fileBlob);
// audio and video get players; Unity assets get an object-by-object summary built in main
// (lib/smart-diff.js); anything else gets the honest facts — sizes and LFS state.
//
// The extension lists mirror smartKind in src/main/lib/smart-diff.js.
const SMART_AUDIO_EXT = new Set(['wav', 'mp3', 'ogg', 'oga', 'flac', 'm4a', 'aac', 'opus']);
const SMART_VIDEO_EXT = new Set(['mp4', 'webm', 'ogv', 'mov', 'm4v']);
const SMART_UNITY_EXT = new Set(['unity', 'prefab', 'asset', 'mat', 'anim', 'controller', 'overridecontroller',
  'physicmaterial', 'physicsmaterial2d', 'mask', 'flare', 'rendertexture', 'lighting', 'mixer', 'playable', 'signal',
  'spriteatlas', 'spriteatlasv2', 'terrainlayer', 'brush', 'guiskin', 'fontsettings', 'preset', 'shadervariants',
  'cubemap', 'giparams', 'lightingdata']);
const SMART_DIFF_CLOSE = '</div></div>';

function fileExt(p) {
  const base = String(p || '').split('/').pop();
  const dot = base.lastIndexOf('.');
  return dot < 0 ? '' : base.slice(dot + 1).toLowerCase();
}

// A diff whose every changed line is LFS pointer text: the file's content lives in LFS.
function isLfsPointerDiff(file) {
  let n = 0;
  for (const h of file.hunks) for (const l of h.lines) {
    if (!/^(version https:\/\/git-lfs\.github\.com\/spec\/v1|oid sha256:[0-9a-f]{64}|size \d+)\s*$/.test(l.text)) return false;
    n++;
  }
  return n > 0;
}

// 'image' | 'texmeta' | 'audio' | 'video' | 'unity' | 'binary' | null (render the line diff as usual).
function smartDiffKind(file, opts) {
  if (opts && opts.noSmart) return null;
  // A headerless binary chunk carries no path of its own; the caller's is the right one.
  if (!file.path && opts && opts.filePath) file.path = opts.filePath;
  if (!file.path) return null;
  const ext = fileExt(file.path);
  if (SMART_UNITY_EXT.has(ext)) return 'unity';
  // A texture's .meta: its YAML diff is the import settings, which read far better as the
  // texture itself with what each platform now ships. The Raw pane keeps the YAML.
  if (ext === 'meta' && !file.binary && isImagePath(file.path.slice(0, -5))) return 'texmeta';
  if (!file.binary && !isLfsPointerDiff(file)) return null;
  if (isImagePath(file.path)) return 'image';
  if (SMART_AUDIO_EXT.has(ext)) return 'audio';
  if (SMART_VIDEO_EXT.has(ext)) return 'video';
  return 'binary';
}

// Which pane the toggle last showed. Kept for the session, so stepping through a commit's
// files does not flip back to the smart view each time someone wanted the raw text.
let _smartShowRaw = false;

// `fullFile` is the pop-out's "Full file" toggle; a Unity view opens on the whole hierarchy.
function smartDiffOpenHtml(file, kind, revs, hasRaw, fullFile) {
  const oldRev = (revs && revs.oldRev) || 'HEAD';
  const newRev = (revs && revs.newRev) || 'WORKTREE';
  const raw = hasRaw && _smartShowRaw;
  const rawLabel = isLfsPointerDiff(file) ? '≡ LFS pointer' : '≡ Raw diff';
  const bar = hasRaw
    ? `<div class="smartdiff-bar">` +
        `<button class="smartdiff-tab${raw ? '' : ' active'}" type="button" data-smart-view="smart">◈ Smart view</button>` +
        `<button class="smartdiff-tab${raw ? ' active' : ''}" type="button" data-smart-view="raw">${rawLabel}</button>` +
      `</div>`
    : '';
  const body = kind === 'image' ? imageDiffPlaceholderHtml(file.path, revs)
    : kind === 'texmeta' ? imageDiffPlaceholderHtml(file.path.slice(0, -5), revs)
    : `<div class="smartdiff-load" data-smartload="1"><span class="loading"></span> Reading both versions…</div>`;
  return `<div class="smartdiff" data-smart="${kind}" data-path="${escapeHtml(file.path)}"` +
      ` data-oldrev="${escapeHtml(oldRev)}" data-newrev="${escapeHtml(newRev)}"${fullFile ? ' data-full="1"' : ''}>` + bar +
    `<div class="smartdiff-body"${raw ? ' hidden' : ''}>${body}</div>` +
    `<div class="smartdiff-raw"${hasRaw && !raw ? ' hidden' : ''}>`;
}

// Wire the toggles and load every smart view under `root`. Called from hydrateImageDiffs,
// which every diff pane already calls after rendering, so no call site needs to know.
function hydrateSmartDiffs(root) {
  if (!root) return;
  root.querySelectorAll('.smartdiff:not(.wired)').forEach(node => {
    node.classList.add('wired');
    node.querySelectorAll('.smartdiff-tab').forEach(btn => {
      btn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();
        const raw = btn.dataset.smartView === 'raw';
        _smartShowRaw = raw;
        node.querySelectorAll('.smartdiff-tab').forEach(b => b.classList.toggle('active', b === btn));
        node.querySelector('.smartdiff-body').hidden = raw;
        node.querySelector('.smartdiff-raw').hidden = !raw;
      };
    });
    const load = node.querySelector('.smartdiff-load[data-smartload="1"]');
    if (load) loadSmartDiff(node, load);
  });
}

async function loadSmartDiff(node, target) {
  const kind = node.dataset.smart;
  const filePath = node.dataset.path, oldRev = node.dataset.oldrev, newRev = node.dataset.newrev;
  // The loading box becomes the view's frame once there is something to put in it.
  const done = () => { target.className = 'smartdiff-loaded'; };
  try {
    if (kind === 'audio' || kind === 'video') {
      const [b, a] = await Promise.all([gs.fileBlob({ rev: oldRev, path: filePath }), gs.fileBlob({ rev: newRev, path: filePath })]);
      done();
      renderMediaDiff(target, kind, filePath, b && b.ok ? b.data : null, a && a.ok ? a.data : null);
      return;
    }
    const r = await gs.smartDiff({ path: filePath, oldRev, newRev });
    if (!r.ok) { target.innerHTML = `<div class="imgdiff-error">${escapeHtml(r.error || 'Could not read this file')}</div>`; return; }
    done();
    // Only the working-tree side can be edited: an index or commit is not a file to write.
    r.data.editable = newRev === 'WORKTREE' && !!(r.data.after && r.data.after.exists);
    if (r.data.kind === 'unity') renderUnityDiff(target, filePath, r.data, node.dataset.full === '1');
    else target.innerHTML = smartBinaryCardHtml(filePath, r.data);
  } catch (err) {
    target.innerHTML = `<div class="imgdiff-error">Could not read this file: ${escapeHtml(err.message || String(err))}</div>`;
  }
}

// added / deleted / changed, from which sides exist.
const smartChangeKind = (b, a) => (!b || !b.exists) ? 'added' : ((!a || !a.exists) ? 'deleted' : 'changed');

function smartSideText(s) {
  if (!s || !s.exists) return '<span class="sdiff-absent">absent</span>';
  let t = escapeHtml(formatBytes(s.bytes));
  if (s.lfs) t += ` <span class="sdiff-lfs" title="sha256 ${escapeHtml(s.lfs.oid)}">LFS ${escapeHtml(s.lfs.oid.slice(0, 10))}${s.lfsMissing ? ' · not downloaded' : ''}</span>`;
  return t;
}

// The facts card: what the file is, how big each side is, and where its content lives.
function smartBinaryCardHtml(filePath, d, note) {
  const kind = smartChangeKind(d.before, d.after);
  const ext = fileExt(filePath);
  let delta = '';
  if (d.before.exists && d.after.exists) {
    const diff = d.after.bytes - d.before.bytes;
    const pct = d.before.bytes ? Math.round(diff / d.before.bytes * 1000) / 10 : null;
    delta = diff === 0 ? 'same size' : `${diff > 0 ? '+' : '−'}${formatBytes(Math.abs(diff))}${pct !== null ? ` (${diff > 0 ? '+' : ''}${pct}%)` : ''}`;
  }
  const missing = (d.before.lfsMissing || d.after.lfsMissing)
    ? `<div class="sdiff-note">An LFS object isn't in the local store, so its content can't be read. <code>git lfs fetch</code> (or a pull) downloads it.</div>` : '';
  return `<div class="sdiff-card">` +
      `<div class="imgdiff-head"><span class="imgdiff-kind ${kind}">${kind}</span>` +
        `<span class="imgdiff-name">${escapeHtml(filePath)}</span>` +
        `<span class="imgdiff-meta">${ext ? escapeHtml(ext.toUpperCase()) + ' · ' : ''}binary${d.before.lfs || d.after.lfs ? ' · Git LFS' : ''}</span></div>` +
      `<div class="sdiff-sides">` +
        `<div class="sdiff-side before"><div class="imgdiff-pane-label">before</div><div class="sdiff-val">${smartSideText(d.before)}</div></div>` +
        `<div class="sdiff-side after"><div class="imgdiff-pane-label">after</div><div class="sdiff-val">${smartSideText(d.after)}</div></div>` +
        (delta ? `<div class="sdiff-side delta"><div class="imgdiff-pane-label">change</div><div class="sdiff-val">${escapeHtml(delta)}</div></div>` : '') +
      `</div>` + missing +
      `<div class="sdiff-note">${note || 'Git stores this file as opaque bytes, so there are no lines to compare — only the two versions.'}</div>` +
    `</div>`;
}

// Audio and video: a player for each side.
function renderMediaDiff(node, kind, filePath, before, after) {
  const pane = (s, label) => {
    let inner;
    if (!s || !s.exists) inner = `<div class="imgdiff-absent">${label === 'before' ? 'did not exist' : 'deleted'}</div>`;
    else if (s.lfsMissing) inner = `<div class="imgdiff-absent">LFS object not downloaded</div>`;
    else if (s.tooLarge) inner = `<div class="imgdiff-absent">too large to preview (${escapeHtml(formatBytes(s.bytes))})</div>`;
    else inner = kind === 'video'
      ? `<video class="sdiff-media" controls preload="metadata" src="${s.dataUri}"></video>`
      : `<audio class="sdiff-media" controls preload="metadata" src="${s.dataUri}"></audio>`;
    return `<div class="imgdiff-pane ${label}"><div class="imgdiff-pane-label">${label} · ${s && s.exists ? escapeHtml(formatBytes(s.bytes)) : 'absent'}</div><div class="sdiff-media-frame">${inner}</div></div>`;
  };
  const k = smartChangeKind(before, after);
  node.innerHTML = `<div class="imgdiff-head"><span class="imgdiff-kind ${k}">${k}</span><span class="imgdiff-name">${escapeHtml(filePath)}</span>` +
      `<span class="imgdiff-meta">${kind}</span></div>` +
    `<div class="imgdiff-stage mode-side">${pane(before, 'before')}${pane(after, 'after')}</div>`;
}

// m_LocalPosition → Local Position; nested paths joined with ›.
function prettyUnityProp(p) {
  const word = (s) => s.replace(/^m_/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, c => c.toUpperCase());
  const ov = /^override (\S+)(?: @(-?\d+))?$/.exec(p);
  if (ov) return 'Override › ' + ov[1].split('.').map(word).join(' › ');
  return p.split('.').map(seg => seg.replace(/^([^[]+)/, (m) => word(m))).join(' › ');
}
// Unity's built-in resources: two fixed GUIDs ("unity default resources" and
// "unity_builtin_extra") whose objects are told apart by fileID alone. No .meta exists for
// them anywhere, so the names that turn up in scenes most often are listed here.
const UNITY_BUILTIN = {
  '0000000000000000f000000000000000': { 10202: 'Cube', 10206: 'Cylinder', 10207: 'Sphere', 10208: 'Capsule',
    10209: 'Plane', 10210: 'Quad', 10102: 'Arial' },
  '0000000000000000e000000000000000': { 10303: 'Default-Material', 10301: 'Default-Particle', 10754: 'Sprites-Default',
    10901: 'Checkmark', 10905: 'UISprite', 10907: 'Background', 10911: 'InputFieldBackground', 10913: 'Knob',
    10915: 'DropdownArrow', 10917: 'UIMask' },
};

// A reference's display name and tooltip, or null when nothing better than the raw
// value is known. `refs` = { assetPaths: guid → path, objectNames: fileID → name }.
function unityRefName(fileId, guid, refs) {
  if (!guid) {
    const n = refs && refs.objectNames[fileId];
    return n ? { text: n, title: `Object in this file · fileID ${fileId}` } : null;
  }
  const builtin = UNITY_BUILTIN[guid];
  if (builtin) return { text: builtin[fileId] || 'Built-in resource', title: `Unity built-in resource · fileID ${fileId}` };
  const p = refs && refs.assetPaths[guid];
  return p ? { text: p.split('/').pop(), title: `${p}\nguid ${guid} · fileID ${fileId}`, path: p } : null;
}

function prettyUnityValue(v, refs) {
  if (v === null || v === undefined) return '<span class="sdiff-absent">—</span>';
  if (/^\{fileID: 0\}$/.test(v)) return '<span class="sdiff-absent">None</span>';
  const ref = /^\{fileID: (-?\d+)(?:, guid: ([0-9a-f]{32}), type: \d+)?\}$/.exec(v);
  if (ref) {
    const named = unityRefName(ref[1], ref[2], refs);
    if (named) {
      // An image is previewed on hover (unityWireImagePreviews), from the repository path.
      // Its details go in the popup instead of a native tooltip, which would cover it.
      const img = named.path && SDU_IMG_EXT.has(fileExt(named.path));
      const attrs = img ? ` data-asset="${escapeHtml(named.path)}" data-detail="${escapeHtml(named.title)}"` : ` title="${escapeHtml(named.title)}"`;
      return `<span class="sdu-ref${ref[2] ? ' asset' : ''}${img ? ' image' : ''}"${attrs}>${escapeHtml(named.text)}</span>`;
    }
    return ref[2]
      ? `<span class="sdu-ref" data-guid="${ref[2]}" data-fid="${escapeHtml(ref[1])}" title="guid ${ref[2]} — no .meta file in this repository names it">asset ${ref[2].slice(0, 8)}…</span>`
      : `<span class="sdu-ref">object #${escapeHtml(ref[1])}</span>`;
  }
  const s = String(v);
  return s.length > 240 ? `<span title="${escapeHtml(s)}">${escapeHtml(s.slice(0, 240))}…</span>` : escapeHtml(s);
}

const SDU_MARK = { added: '+', removed: '−', modified: '~' };

// The attributes that make a value cell editable (26-unity-edit.js wires them, delegated).
// `edit` is { path } when the diff's new side is the working tree, else null. References are
// never editable — there is no picker that could choose an asset honestly. An empty value
// (`assetBundleName:`) is. A .meta's identity is not: its guid is what every reference to
// the asset points at, and the format versions are Unity's own bookkeeping.
const UEDIT_READONLY = /^(guid|fileFormatVersion)$|(^|\.)serializedVersion$/;
function unityEditAttrs(edit, doc, prop, value) {
  if (!edit || value == null || UEDIT_READONLY.test(String(prop)) || /^\{fileID: /.test(value) ||
    (value !== '' && !/^(-?\d|[^{[]|\{[^{}]*\}$)/.test(value))) return '';
  return ` data-uedit="1" data-uedit-path="${escapeHtml(edit.path)}" data-doc="${escapeHtml(doc)}"` +
    ` data-prop="${escapeHtml(prop)}" data-value="${escapeHtml(value)}" title="Click to edit — writes the working-tree file"`;
}

// The components that changed on one object, each with its properties before → after.
function unityCompsHtml(g, refs, edit) {
  return g.components.map(c => {
    const ed = (ch) => unityEditAttrs(edit, c.id, ch.prop, ch.after);
    // ↶ puts the old value back — the one-property undo of a change.
    const back = (ch) => {
      const a = ed(ch);
      return a && ch.before != null && unityEditAttrs(edit, c.id, ch.prop, ch.before)
        ? `<button class="uedit-revert" type="button" data-urevert="1" data-uedit-path="${escapeHtml(edit.path)}" data-doc="${escapeHtml(c.id)}"` +
          ` data-prop="${escapeHtml(ch.prop)}" data-value="${escapeHtml(ch.after)}" data-before="${escapeHtml(ch.before)}" title="Put the old value back">↶</button>` : '';
    };
    const rows = c.changes.map(ch =>
      `<tr><td class="sdu-prop" title="${escapeHtml(ch.prop)}">${escapeHtml(prettyUnityProp(ch.prop))}</td>` +
      (c.status === 'modified'
        ? `<td class="sdu-before">${prettyUnityValue(ch.before, refs)}</td><td class="sdu-arrow">→</td><td class="sdu-after"${ed(ch)}>${prettyUnityValue(ch.after, refs)}</td><td class="sdu-act">${back(ch)}</td>`
        : `<td class="sdu-${c.status === 'added' ? 'after' : 'before'}" colspan="3"${c.status === 'added' ? ed(ch) : ''}>${prettyUnityValue(c.status === 'added' ? ch.after : ch.before, refs)}</td>`) +
      `</tr>`).join('');
    const more = c.totalChanges > c.changes.length ? `<div class="sdu-more">…and ${c.totalChanges - c.changes.length} more</div>` : '';
    const n = c.status === 'modified' ? `${c.totalChanges} change${c.totalChanges === 1 ? '' : 's'}` : `${c.totalChanges} propert${c.totalChanges === 1 ? 'y' : 'ies'}`;
    return `<details class="sdu-comp ${c.status}"${c.status === 'modified' ? ' open' : ''}>` +
      `<summary><span class="sdu-mark ${c.status}">${SDU_MARK[c.status]}</span><span class="sdu-ctype"${c.labelGuid ? ` data-label-guid="${c.labelGuid}" data-label-kind="${c.labelKind}"` : ''}>${escapeHtml(c.type)}</span><span class="sdu-count">${n}</span></summary>` +
      (rows ? `<table class="sdu-props">${rows}</table>` : '') + more + `</details>`;
  }).join('');
}

// Where the "All properties" view of one object is drawn; 26-unity-edit.js fills it.
function unityAllPropsPlaceholder(filePath, nodeId) {
  return `<div class="uall-host" data-uedit-path="${escapeHtml(filePath)}" data-node="${escapeHtml(nodeId)}">` +
    `<div class="smartdiff-load"><span class="loading"></span> Reading every property…</div></div>`;
}

// The flat list's per-object "All properties" toggle (materials, clips, a scene's settings).
function unityWireGroupAllProps(node, groups, refs, edit, memo) {
  const byId = new Map(groups.map(g => [String(g.id), g]));
  const draw = (det) => {
    const id = det.dataset.gid;
    const box = det.querySelector('.sdu-comps');
    const btn = det.querySelector('[data-uall-group]');
    const all = memo.allGroups.has(id);
    if (btn) { btn.textContent = all ? '◆ Changes only' : '☰ All properties'; btn.classList.toggle('active', all); }
    if (all) {
      box.innerHTML = unityAllPropsPlaceholder(edit.path, id);
      if (typeof unityLoadAllProps === 'function') unityLoadAllProps(box.querySelector('.uall-host'));
    } else if (byId.has(id)) box.innerHTML = unityCompsHtml(byId.get(id), refs, edit);
  };
  node.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-uall-group]');
    if (!btn || !node.contains(btn)) return;
    e.preventDefault();
    e.stopPropagation();   // the button sits in a <summary>: do not fold the group too
    const id = btn.dataset.uallGroup;
    if (memo.allGroups.has(id)) memo.allGroups.delete(id); else memo.allGroups.add(id);
    const det = btn.closest('.sdu-group');
    det.open = true;
    draw(det);
  });
  node.querySelectorAll('.sdu-group[data-gid]').forEach(det => { if (memo.allGroups.has(det.dataset.gid)) { det.open = true; draw(det); } });
}

const unityGroupSearch = (g) => [g.name, g.path, g.kind, ...g.components.map(c => c.type + ' ' + c.changes.map(x => x.prop).join(' '))].join(' ').toLowerCase();

// One block per object, as a flat list — for assets with no hierarchy (a material, an
// animation clip) and for a scene's objects that sit outside it (RenderSettings…).
function unityGroupListHtml(groups, openFirst, refs, edit) {
  return groups.map((g, gi) =>
    `<details class="sdu-group ${g.status}"${gi < openFirst ? ' open' : ''} data-search="${escapeHtml(unityGroupSearch(g))}" data-gid="${escapeHtml(g.id)}">` +
      `<summary><span class="sdu-mark ${g.status}">${SDU_MARK[g.status]}</span>` +
        `<span class="sdu-title">${g.path ? `<span class="sdu-path">${escapeHtml(g.path)}/</span>` : ''}<span class="sdu-name">${escapeHtml(g.name)}</span></span>` +
        `<span class="sdu-kind">${escapeHtml(g.kind || '')}</span>` +
        (edit && g.status !== 'removed' ? `<button class="mini-btn uall-btn" type="button" data-uall-group="${escapeHtml(g.id)}" title="Every property of this object, editable">☰ All properties</button>` : '') +
      `</summary>` +
      `<div class="sdu-comps">${unityCompsHtml(g, refs, edit)}</div></details>`).join('');
}

// What a Unity view was showing, per file and side, so a redraw — the watcher re-renders the
// diff after every save, including the edits made here — keeps the selected object, the
// expanded rows and the "All properties" view instead of jumping back to the first change.
const _unityViewMemo = new Map();
const UNITY_VIEW_MEMO_MAX = 40;
function unityViewMemo(key) {
  if (!_unityViewMemo.has(key)) {
    if (_unityViewMemo.size >= UNITY_VIEW_MEMO_MAX) _unityViewMemo.delete(_unityViewMemo.keys().next().value);
    _unityViewMemo.set(key, { selected: null, open: null, all: null, allGroups: new Set(), filter: '', inspScroll: 0, hierScroll: 0 });
  }
  return _unityViewMemo.get(key);
}

// Which hierarchy the Unity view last showed: 'changes' (changed objects and the path down
// to them) or 'whole' (every object, the untouched ones greyed). Kept for the session, like
// the Smart/Raw toggle. The pop-out's Full file toggle opens it on 'whole' regardless.
let _unityHierMode = 'changes';

const SDU_CUBE = '<svg class="sdu-ico" viewBox="0 0 16 16" aria-hidden="true">' +
  '<path class="sdu-ico-body" d="M8 1.5 14 4.5v7L8 14.5 2 11.5v-7z"/>' +
  '<path d="M2 4.5 8 7.5l6-3M8 7.5v7" fill="none"/></svg>';
const SDU_ROWS_PER_PARENT = 300;

// A Unity scene/prefab/asset as objects. A scene or prefab is drawn the way Unity draws it:
// a Hierarchy on the left (changed objects highlighted, the rest greyed or left out) and an
// Inspector on the right holding the selected object's changed components, property by
// property. Anything else — or a scene's objects outside the hierarchy — is a flat list.
function renderUnityDiff(node, filePath, d, fullFile) {
  const k = smartChangeKind(d.before, d.after);
  const head = `<div class="imgdiff-head"><span class="imgdiff-kind ${k}">${k}</span><span class="imgdiff-name">${escapeHtml(filePath)}</span>` +
    `<span class="imgdiff-meta">Unity asset · ${smartSideText(d.before)} → ${smartSideText(d.after)}</span></div>`;
  if (!d.unity) {
    let why;
    if (d.unityBinary) why = 'This asset is serialized as <b>binary</b>, so there are no objects to compare. Set <i>Project Settings → Editor → Asset Serialization</i> to <b>Force Text</b> to get object-level diffs.';
    else if (d.before.lfsMissing || d.after.lfsMissing) why = 'This asset is stored in Git LFS and the object isn\'t in the local store. <code>git lfs fetch</code> (or a pull) downloads it.';
    else if (d.before.tooLarge || d.after.tooLarge) why = 'This asset is too large to compare here.';
    else why = 'This asset could not be read as Unity YAML.';
    node.innerHTML = smartBinaryCardHtml(filePath, d, why);
    return;
  }
  const u = d.unity;
  const refs = { assetPaths: Object.assign({}, u.assetPaths), objectNames: u.objectNames || {} };
  // Editable when the new side is the working tree (set by loadSmartDiff).
  const edit = d.editable ? { path: filePath } : null;
  const memo = unityViewMemo(filePath + '|' + (d.editable ? 'wt' : 'ro') + (fullFile ? '|full' : ''));
  const editNote = edit ? `<span class="uedit-hint" title="Values you can change are underlined — click one to edit it. Edits write the working-tree file; Unity picks them up when it next has focus (an open scene asks to reload).">✎ editable</span>` : '';
  const noChange = `<div class="sdiff-note">No object in this asset changed — only formatting or bookkeeping (component and child order).</div>`;
  if (!u.groups.length && !u.tree) { node.innerHTML = head + noChange; return; }
  const chip = (n, label, cls) => n ? `<span class="sdu-chip ${cls}">${n} ${label}</span>` : '';
  const chips = chip(u.counts.added, 'added', 'added') + chip(u.counts.removed, 'removed', 'removed') + chip(u.counts.modified, 'modified', 'modified');
  const truncNote = u.truncated ? `<div class="sdiff-note">Details are listed for the first ${u.groups.length} of ${u.counts.objects} changed objects.</div>` : '';
  const filterHtml = `<input type="search" class="sdu-filter commit-search" placeholder="Filter objects, components, properties…" />`;

  if (!u.tree) {
    node.innerHTML = head + `<div class="sdu-summary">${chips}${editNote}${filterHtml}</div>` +
      `<div class="sdu-groups">${unityGroupListHtml(u.groups, 25, refs, edit)}</div>` + truncNote;
    const filter = node.querySelector('.sdu-filter');
    filter.oninput = () => {
      memo.filter = filter.value;
      const terms = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
      node.querySelectorAll('.sdu-group').forEach(el => {
        el.style.display = terms.every(t => el.dataset.search.includes(t)) ? '' : 'none';
      });
    };
    if (memo.filter) { filter.value = memo.filter; filter.oninput(); }
    if (edit) unityWireGroupAllProps(node, u.groups, refs, edit, memo);
    unityResolveLate(node, u, refs);
    unityWireImagePreviews(node);
    return;
  }

  // ---- The hierarchy ----
  const tree = u.tree;
  const isScene = fileExt(filePath) === 'unity';
  const noun = isScene ? 'scene' : 'prefab';
  const byId = new Map(tree.nodes.map(n => [n.id, n]));
  const parentOf = new Map();
  for (const n of tree.nodes) for (const c of n.children) parentOf.set(c, n.id);
  const groupById = new Map(u.groups.map(g => [g.id, g]));
  const others = u.groups.filter(g => !byId.has(g.id));
  // How many changed objects sit under each node: what keeps a path visible in "changed
  // only", what starts it expanded, and the count a collapsed row shows.
  // A pending node (the merge preview's unresolved conflict) counts as a change here: it
  // must be findable even when the side it is compared with already looks like this.
  const below = new Map();
  for (const n of tree.nodes) if (n.status || n.pending) {
    let p = parentOf.get(n.id), guard = 0;
    while (p && guard++ < 256) { below.set(p, (below.get(p) || 0) + 1); p = parentOf.get(p); }
  }
  const open = memo.open ? new Set([...memo.open].filter(id => byId.has(id))) : new Set(below.keys());
  memo.open = open;
  const limits = new Map();
  const ancestors = (id) => {
    const out = [];
    let p = parentOf.get(id), guard = 0;
    while (p && guard++ < 256) { out.unshift(p); p = parentOf.get(p); }
    return out;
  };
  let selected = null;
  (function firstChange(ids) {
    for (const id of ids) {
      if (selected) return;
      const n = byId.get(id);
      if (n.status || n.pending) { selected = id; return; }
      if (below.get(id)) firstChange(n.children);
    }
  })(tree.roots);
  if (memo.selected && byId.has(memo.selected)) selected = memo.selected;

  let mode = fullFile ? 'whole' : _unityHierMode;
  if (tree.pruned) mode = 'changes';
  let terms = [];
  let matchPath = null;   // with a filter: every node that matches or has a match below
  const searchCache = new Map();
  const searchText = (n) => {
    if (!searchCache.has(n.id)) {
      const g = groupById.get(n.id);
      searchCache.set(n.id, [n.name, n.prefab ? 'prefab' : '', g ? unityGroupSearch(g) : ''].join(' ').toLowerCase());
    }
    return searchCache.get(n.id);
  };
  const visible = (id) => {
    if (matchPath) return matchPath.has(id);
    const n = byId.get(id);
    return mode === 'whole' || !!n.status || !!n.pending || !!below.get(id);
  };
  const isOpen = (id) => matchPath ? byId.get(id).children.some(c => matchPath.has(c)) : open.has(id);

  const rowHtml = (n, depth, kids) => {
    const cls = ['sdu-row'];
    if (n.status) cls.push('st-' + n.status);
    else cls.push(below.get(n.id) || n.pending ? 'ctx' : 'quiet');
    if (n.pending) cls.push('pending');
    if (n.inactive) cls.push('inactive');
    if (n.prefab) cls.push('prefab');
    if (n.id === selected) cls.push('sel');
    const opened = kids && isOpen(n.id);
    const tw = kids ? `<span class="sdu-tw" data-tw="1">${opened ? '▾' : '▸'}</span>` : '<span class="sdu-tw"></span>';
    const nb = below.get(n.id);
    const tags = (n.movedFrom ? `<span class="sdu-moved" title="Moved from ${escapeHtml(n.movedFrom)}">↪</span>` : '') +
      (n.status ? `<span class="sdu-mark ${n.status}">${SDU_MARK[n.status]}</span>` : '') +
      (n.pending ? '<span class="sdu-pending" title="Unresolved conflict — previewed with Ours until you pick">⚠</span>' : '') +
      (nb && !opened ? `<span class="sdu-below" title="${nb} changed object${nb === 1 ? '' : 's'} inside">${nb}</span>` : '');
    const tip = n.name + (n.prefab ? ' (prefab instance)' : '') + (n.inactive ? ' — inactive' : '') + (n.status ? ' — ' + n.status : '') + (n.pending ? ' — unresolved conflict' : '');
    return `<div class="${cls.join(' ')}" data-id="${n.id}" style="--d:${depth}" title="${escapeHtml(tip)}">${tw}${SDU_CUBE}` +
      `<span class="sdu-rname">${escapeHtml(n.name)}</span>${tags}</div>`;
  };

  const hierHtml = () => {
    const out = [];
    const base = isScene ? 1 : 0;
    if (isScene) {
      out.push(`<div class="sdu-row sdu-scene"><span class="sdu-tw">▾</span><span class="sdu-scene-ico">◆</span>` +
        `<span class="sdu-rname">${escapeHtml(filePath.split('/').pop().replace(/\.unity$/i, ''))}</span></div>`);
    }
    const emit = (ids, depth, key) => {
      const vis = ids.filter(visible);
      const lim = limits.get(key) || SDU_ROWS_PER_PARENT;
      for (let i = 0; i < vis.length && i < lim; i++) {
        const n = byId.get(vis[i]);
        const kids = n.children.filter(visible).length;
        out.push(rowHtml(n, depth, kids));
        if (kids && isOpen(n.id)) emit(n.children, depth + 1, n.id);
      }
      if (vis.length > lim) {
        out.push(`<div class="sdu-row sdu-more-row" data-more="${key}" style="--d:${depth}"><span class="sdu-tw"></span>… ${vis.length - lim} more — show them</div>`);
      }
    };
    emit(tree.roots, base, 'root');
    if (out.length === base) {
      out.push(`<div class="sdu-hier-empty">${matchPath ? 'No object matches the filter.'
        : `No GameObject changed${others.length ? ' — see the objects below the hierarchy.' : '.'}`}</div>`);
    }
    return out.join('');
  };

  const inspectorHtml = () => {
    const n = selected && byId.get(selected);
    if (!n) {
      return `<div class="sdu-insp-empty">${u.groups.length ? 'Select an object in the hierarchy to see what changed on it.'
        : `No object in this ${noun} changed — only formatting or bookkeeping (component and child order).`}</div>`;
    }
    const g = groupById.get(n.id);
    const path = ancestors(n.id).map(id => byId.get(id).name).join('/');
    let body;
    const removed = n.status === 'removed';
    const allBtn = edit && !removed
      ? `<button class="mini-btn uall-btn${memo.all === n.id ? ' active' : ''}" type="button" data-uall="${n.id}" title="${memo.all === n.id ? 'Back to what changed' : 'Every component and property of this object, editable'}">${memo.all === n.id ? '◆ Changes only' : '☰ All properties'}</button>` : '';
    if (edit && !removed && memo.all === n.id) body = unityAllPropsPlaceholder(filePath, n.id);
    else if (g) body = `<div class="sdu-comps">${unityCompsHtml(g, refs, edit)}</div>`;
    else if (n.status) body = `<div class="sdu-insp-empty">This object ${n.status === 'modified' ? 'changed' : 'was ' + n.status}, but its details are past the first ${u.groups.length} objects listed.</div>`;
    else body = `<div class="sdu-insp-empty">Nothing changed on this object.</div>`;
    const nb = below.get(n.id);
    if (nb) {
      const list = [];
      (function collect(ids) {
        for (const id of ids) {
          if (list.length >= 40) return;
          const c = byId.get(id);
          if (c.status) list.push(c);
          if (below.get(id)) collect(c.children);
        }
      })(n.children);
      body += `<div class="sdu-insp-sub">${nb} changed object${nb === 1 ? '' : 's'} inside</div>` +
        list.map(c => `<div class="sdu-goto" data-goto="${c.id}"><span class="sdu-mark ${c.status}">${SDU_MARK[c.status]}</span>${escapeHtml(c.name)}</div>`).join('') +
        (nb > list.length ? `<div class="sdu-more">…and ${nb - list.length} more</div>` : '');
    }
    const status = n.status ? `<span class="sdu-chip ${n.status}">${n.status}</span>` : '<span class="sdu-chip">unchanged</span>';
    return `<div class="sdu-insp-head${n.prefab ? ' prefab' : ''}${n.inactive ? ' inactive' : ''}">${SDU_CUBE}<span class="sdu-name">${escapeHtml(n.name)}</span>` +
        (n.prefab ? '<span class="sdu-kind">Prefab instance</span>' : '') + (n.inactive ? '<span class="sdu-kind">inactive</span>' : '') + status + allBtn + `</div>` +
      (path ? `<div class="sdu-insp-path">${escapeHtml(path)}</div>` : '') +
      (n.movedFrom ? `<div class="sdu-insp-moved">↪ Moved from <b>${escapeHtml(n.movedFrom)}</b></div>` : '') +
      (n.pending ? `<div class="sdu-insp-pending">⚠ A conflict on this object is still unresolved. It is previewed with <b>Ours</b> until you pick a side.</div>` : '') + body;
  };

  const modeBtn = (m, label, title, disabled) =>
    `<button class="smartdiff-tab${mode === m ? ' active' : ''}" type="button" data-hmode="${m}" title="${escapeHtml(title)}"${disabled ? ' disabled' : ''}>${label}</button>`;
  const wholeTitle = tree.pruned
    ? `This ${noun} has ${tree.total.toLocaleString()} objects — too many to draw whole. Showing the changed objects and the path to them.`
    : `Every object in the ${noun}, the untouched ones greyed out`;
  node.innerHTML = head +
    `<div class="sdu-summary">${chips}` +
      editNote + `<span class="sdu-modes">${modeBtn('changes', '◆ Changed only', 'Only the changed objects and the path down to them')}` +
        modeBtn('whole', isScene ? '▤ Whole scene' : '▤ Whole prefab', wholeTitle, tree.pruned) + `</span>` +
      filterHtml + `</div>` +
    `<div class="sdu-hwrap"><div class="sdu-split">` +
      `<div class="sdu-pane"><div class="sdu-pane-title">Hierarchy</div><div class="sdu-hier" tabindex="0"></div></div>` +
      `<div class="sdu-pane"><div class="sdu-pane-title">Inspector</div><div class="sdu-insp"></div></div>` +
    `</div></div>` + truncNote +
    (tree.pendingOther && tree.pendingOther.length
      ? `<div class="sdiff-note sdu-pending-other">⚠ Still unresolved outside the hierarchy (previewed with Ours): ${tree.pendingOther.map(escapeHtml).join(', ')}</div>` : '') +
    (others.length
      ? `<details class="sdu-others" open><summary>${isScene ? 'Scene settings &amp; objects outside the hierarchy' : 'Objects outside the hierarchy'} (${others.length})</summary>` +
          `<div class="sdu-groups">${unityGroupListHtml(others, 3, refs, edit)}</div></details>`
      : '');

  const hier = node.querySelector('.sdu-hier');
  const insp = node.querySelector('.sdu-insp');
  const drawHier = () => { hier.innerHTML = hierHtml(); };
  const drawInsp = () => {
    insp.innerHTML = inspectorHtml();
    insp.scrollTop = 0;
    const ph = insp.querySelector('.uall-host');
    if (ph && typeof unityLoadAllProps === 'function') unityLoadAllProps(ph);
  };
  const scrollToSelected = () => {
    const row = hier.querySelector('.sdu-row.sel');
    if (!row) return;
    const top = row.getBoundingClientRect().top - hier.getBoundingClientRect().top + hier.scrollTop;
    if (top < hier.scrollTop || top + row.offsetHeight > hier.scrollTop + hier.clientHeight) {
      hier.scrollTop = top - hier.clientHeight / 3;
    }
  };
  const select = (id, reveal) => {
    selected = memo.selected = id;
    if (memo.all !== id) memo.all = null;
    if (reveal) {
      for (const a of ancestors(id)) open.add(a);
      // A row past the per-parent cap would stay hidden; raise the cap far enough.
      const key = parentOf.get(id) || 'root';
      const sibs = (key === 'root' ? tree.roots : byId.get(key).children).filter(visible);
      const at = sibs.indexOf(id);
      if (at >= (limits.get(key) || SDU_ROWS_PER_PARENT)) limits.set(key, at + 1);
      drawHier();
    } else {
      hier.querySelectorAll('.sdu-row.sel').forEach(r => r.classList.remove('sel'));
      const row = hier.querySelector(`.sdu-row[data-id="${id}"]`);
      if (row) row.classList.add('sel');
    }
    drawInsp();
    scrollToSelected();
  };
  // Alt+click expands or collapses the whole subtree, as in Unity.
  const toggle = (id, deep) => {
    const want = !open.has(id);
    const apply = (x) => { if (want) open.add(x); else open.delete(x); if (deep) byId.get(x).children.forEach(apply); };
    apply(id);
    drawHier();
  };

  hier.onclick = (e) => {
    const more = e.target.closest('.sdu-more-row');
    if (more) {
      const key = more.dataset.more;
      limits.set(key, (limits.get(key) || SDU_ROWS_PER_PARENT) + SDU_ROWS_PER_PARENT);
      drawHier();
      return;
    }
    const row = e.target.closest('.sdu-row[data-id]');
    if (!row) return;
    if (e.target.closest('[data-tw]')) { if (!matchPath) toggle(row.dataset.id, e.altKey); return; }
    select(row.dataset.id, false);
  };
  hier.ondblclick = (e) => {
    const row = e.target.closest('.sdu-row[data-id]');
    if (row && !matchPath && !e.target.closest('[data-tw]') && byId.get(row.dataset.id).children.some(visible)) toggle(row.dataset.id, false);
  };
  hier.onkeydown = (e) => {
    const rows = Array.from(hier.querySelectorAll('.sdu-row[data-id]'));
    if (!rows.length) return;
    const i = rows.findIndex(r => r.dataset.id === selected);
    const cur = i >= 0 ? rows[i].dataset.id : null;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const j = i < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, i + (e.key === 'ArrowDown' ? 1 : -1)));
      select(rows[j].dataset.id, false);
    } else if (e.key === 'ArrowRight' && cur) {
      if (!matchPath && byId.get(cur).children.some(visible) && !isOpen(cur)) toggle(cur, e.altKey);
    } else if (e.key === 'ArrowLeft' && cur) {
      if (!matchPath && isOpen(cur)) toggle(cur, e.altKey);
      else if (parentOf.get(cur)) select(parentOf.get(cur), false);
    } else return;
    e.preventDefault();
    e.stopPropagation();
  };
  insp.onclick = (e) => {
    const go = e.target.closest('[data-goto]');
    if (go) select(go.dataset.goto, true);
    const all = e.target.closest('[data-uall]');
    if (all) { memo.all = memo.all === all.dataset.uall ? null : all.dataset.uall; drawInsp(); }
  };
  insp.onscroll = () => { memo.inspScroll = insp.scrollTop; };
  hier.onscroll = () => { memo.hierScroll = hier.scrollTop; };
  node.querySelectorAll('[data-hmode]').forEach(btn => {
    btn.onclick = () => {
      if (btn.disabled || mode === btn.dataset.hmode) return;
      mode = _unityHierMode = btn.dataset.hmode;
      node.querySelectorAll('[data-hmode]').forEach(b => b.classList.toggle('active', b === btn));
      filter.oninput();
    };
  });
  const filter = node.querySelector('.sdu-filter');
  filter.oninput = () => {
    memo.filter = filter.value;
    terms = filter.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    matchPath = null;
    if (terms.length) {
      matchPath = new Set();
      for (const n of tree.nodes) {
        if (mode !== 'whole' && !n.status && !n.pending) continue;
        const s = searchText(n);
        if (!terms.every(t => s.includes(t))) continue;
        matchPath.add(n.id);
        for (const a of ancestors(n.id)) matchPath.add(a);
      }
    }
    node.querySelectorAll('.sdu-others .sdu-group').forEach(el => {
      el.style.display = terms.every(t => el.dataset.search.includes(t)) ? '' : 'none';
    });
    drawHier();
    scrollToSelected();
  };

  // A redraw of the same file (the watcher, after an edit) comes back where it was.
  if (edit && others.length) unityWireGroupAllProps(node, others, refs, edit, memo);
  const back = { hier: memo.hierScroll, insp: memo.inspScroll };
  if (memo.filter) { filter.value = memo.filter; filter.oninput(); } else drawHier();
  drawInsp();
  if (back.hier || back.insp) { hier.scrollTop = back.hier; insp.scrollTop = back.insp; } else scrollToSelected();
  unityResolveLate(node, u, refs, () => searchCache.clear());
  unityWireImagePreviews(node);
}

// GUIDs main could not name from the repository's .meta files usually belong to a package
// (uGUI's Slider, a TextMeshPro font), whose .meta files only exist in Library/PackageCache.
// Indexing that can take many seconds on a cold disk, so it happens after the view is drawn:
// the answer renames components and references in place and is kept in `refs` and the
// groups, so anything drawn later (another object in the inspector) is named too.
async function unityResolveLate(node, u, refs, onResolved) {
  const guids = u.unresolvedGuids || [];
  if (!guids.length) return;
  let r;
  try { r = await gs.unityPackageGuids(guids); } catch (e) { return; }
  if (!r || !r.ok || !Object.keys(r.data).length || !node.isConnected) return;
  Object.assign(refs.assetPaths, r.data);
  const base = (p) => p.split('/').pop().replace(/\.[^.]+$/, '');
  const labelFor = (c) => {
    const p = refs.assetPaths[c.labelGuid];
    if (!p) return null;
    return c.labelKind === 'PrefabInstance' ? `Prefab instance of ${base(p)}` : base(p);
  };
  for (const g of u.groups) for (const c of g.components) {
    const label = c.labelGuid && labelFor(c);
    if (label) { c.type = label; delete c.labelGuid; }
  }
  node.querySelectorAll('[data-label-guid]').forEach(el => {
    const label = labelFor({ labelGuid: el.dataset.labelGuid, labelKind: el.dataset.labelKind });
    if (label) { el.textContent = label; el.removeAttribute('data-label-guid'); }
  });
  node.querySelectorAll('.sdu-ref[data-guid]').forEach(el => {
    const named = unityRefName(el.dataset.fid, el.dataset.guid, refs);
    if (!named) return;
    el.textContent = named.text;
    el.title = named.title;
    el.classList.add('asset');
    if (named.path && SDU_IMG_EXT.has(fileExt(named.path))) {
      el.dataset.asset = named.path;
      el.dataset.detail = named.title;
      el.removeAttribute('title');
      el.classList.add('image');
    }
    el.removeAttribute('data-guid');
  });
  if (onResolved) onResolved();
}

// ---- Image previews for texture and sprite references ----
// Hovering a reference to an image asset shows it in a small popup. The bytes come from
// repo:fileBlob at the side of the diff the value belongs to (the before column reads the
// old revision), so an LFS texture is read from the local store, never downloaded. A
// browser can draw PNG/JPG and friends itself; TGA and PSD — what Unity projects are
// mostly made of — are decoded here. Anything else (TIFF, EXR) says it has no preview.
const SDU_IMG_EXT = new Set([...IMAGE_EXTENSIONS, 'tga', 'psd', 'tif', 'tiff', 'exr', 'hdr']);
const SDU_MAX_PIXELS = 8192 * 8192;
const SDU_PREVIEW_SIDE = 256;
const _sduImgCache = new Map();   // rev \0 path → Promise<{ src, w, h, bytes } | { msg } | { missing }>
let _sduPop = null, _sduPopFor = null, _sduPopTimer = 0;

// Targa: uncompressed or RLE, true-colour (24/32-bit BGR[A]) or 8-bit greyscale. Rows are
// stored bottom-up unless descriptor bit 5 says otherwise; bit 4 flips the columns.
function decodeTga(b) {
  if (b.length < 18) return { error: 'Not a TGA file' };
  const idLen = b[0], cmapType = b[1], type = b[2];
  const cmapLen = b[5] | (b[6] << 8), cmapBits = b[7];
  const w = b[12] | (b[13] << 8), h = b[14] | (b[15] << 8), bpp = b[16], desc = b[17];
  const rle = type === 10 || type === 11, gray = type === 3 || type === 11;
  if (![2, 3, 10, 11].includes(type) || !(gray ? bpp === 8 : (bpp === 24 || bpp === 32))) {
    return { error: `No preview for this TGA (type ${type}, ${bpp}-bit)` };
  }
  if (!w || !h || w * h > SDU_MAX_PIXELS) return { error: 'Image too large to preview' };
  let p = 18 + idLen + (cmapType ? cmapLen * Math.ceil(cmapBits / 8) : 0);
  const px = bpp >> 3, n = w * h;
  const raw = new Uint8ClampedArray(n * 4);
  const put = (i, s) => {
    const o = i * 4;
    if (gray) { raw[o] = raw[o + 1] = raw[o + 2] = b[s]; raw[o + 3] = 255; }
    else { raw[o] = b[s + 2]; raw[o + 1] = b[s + 1]; raw[o + 2] = b[s]; raw[o + 3] = px === 4 ? b[s + 3] : 255; }
  };
  if (!rle) {
    if (p + n * px > b.length) return { error: 'Truncated TGA' };
    for (let i = 0; i < n; i++) put(i, p + i * px);
  } else {
    let i = 0;
    while (i < n && p < b.length) {
      const c = b[p++], count = (c & 127) + 1;
      if (c & 128) { for (let k = 0; k < count && i < n; k++) put(i++, p); p += px; }
      else for (let k = 0; k < count && i < n; k++) { put(i++, p); p += px; }
    }
    if (i < n || p > b.length) return { error: 'Truncated TGA' };
  }
  // Many 32-bit TGAs leave the alpha byte at zero; drawn honestly they would be invisible.
  if (px === 4) {
    let any = false;
    for (let o = 3; o < raw.length; o += 4) if (raw[o]) { any = true; break; }
    if (!any) for (let o = 3; o < raw.length; o += 4) raw[o] = 255;
  }
  const top = !!(desc & 0x20), right = !!(desc & 0x10);
  if (top && !right) return { width: w, height: h, data: raw };
  const data = new Uint8ClampedArray(n * 4);
  for (let y = 0; y < h; y++) {
    const sy = top ? y : h - 1 - y;
    for (let x = 0; x < w; x++) {
      const s = (sy * w + (right ? w - 1 - x : x)) * 4, o = (y * w + x) * 4;
      data[o] = raw[s]; data[o + 1] = raw[s + 1]; data[o + 2] = raw[s + 2]; data[o + 3] = raw[s + 3];
    }
  }
  return { width: w, height: h, data };
}

// Photoshop: the flattened composite at the end of the file (the "Image Data" section),
// 8-bit RGB or greyscale, raw or PackBits. Layers are skipped by their length fields.
// Without "Maximize Compatibility" Photoshop may store a blank composite; that is the file.
function decodePsd(b) {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 26 || dv.getUint32(0) !== 0x38425053) return { error: 'Not a PSD file' };
  if (dv.getUint16(4) !== 1) return { error: 'No preview for Large Document (PSB) files' };
  const ch = dv.getUint16(12), h = dv.getUint32(14), w = dv.getUint32(18), depth = dv.getUint16(22), mode = dv.getUint16(24);
  if (depth !== 8 || (mode !== 3 && mode !== 1)) {
    return { error: `No preview for this PSD (${depth}-bit, ${({ 0: 'bitmap', 2: 'indexed', 4: 'CMYK', 7: 'multichannel', 8: 'duotone', 9: 'Lab' })[mode] || 'mode ' + mode})` };
  }
  if (!w || !h || w * h > SDU_MAX_PIXELS) return { error: 'Image too large to preview' };
  const trunc = { error: 'Truncated PSD' };
  let p = 26;
  for (let s = 0; s < 3; s++) {                // colour mode data, image resources, layers
    if (p + 4 > b.length) return trunc;
    p += 4 + dv.getUint32(p);
  }
  if (p + 2 > b.length) return trunc;
  const comp = dv.getUint16(p); p += 2;
  const n = w * h, want = Math.min(ch, mode === 3 ? 4 : 2);
  const planes = [];
  if (comp === 0) {
    for (let c = 0; c < want; c++) { if (p + n > b.length) return trunc; planes.push(b.subarray(p, p + n)); p += n; }
  } else if (comp === 1) {
    const counts = p;
    p += ch * h * 2;
    for (let c = 0; c < want; c++) {
      const plane = new Uint8Array(n);
      for (let y = 0; y < h; y++) {
        if (counts + (c * h + y) * 2 + 2 > b.length) return trunc;
        const end = p + dv.getUint16(counts + (c * h + y) * 2);
        if (end > b.length) return trunc;
        let o = y * w;
        const rowEnd = o + w;
        while (p < end && o < rowEnd) {
          const hb = b[p++];
          if (hb < 128) { for (let k = 0; k <= hb && o < rowEnd && p < end; k++) plane[o++] = b[p++]; }
          else if (hb > 128) { const v = b[p++]; for (let k = 0; k < 257 - hb && o < rowEnd; k++) plane[o++] = v; }
        }
        p = end;
      }
      planes.push(plane);
    }
  } else return { error: 'No preview for ZIP-compressed PSD' };
  const data = new Uint8ClampedArray(n * 4);
  const [r, g = r, bl = r] = mode === 3 ? planes : [planes[0]];
  const a = mode === 3 ? planes[3] : planes[1];
  for (let i = 0, o = 0; i < n; i++, o += 4) {
    data[o] = r[i]; data[o + 1] = g[i]; data[o + 2] = bl[i]; data[o + 3] = a ? a[i] : 255;
  }
  return { width: w, height: h, data };
}

function sduBytesFromDataUri(uri) {
  const bin = atob(uri.slice(uri.indexOf(',') + 1));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// A scaled-down PNG of decoded pixels, so the cache holds a thumbnail, not a 4K texture.
function sduThumb(img) {
  const full = document.createElement('canvas');
  full.width = img.width; full.height = img.height;
  full.getContext('2d').putImageData(new ImageData(img.data, img.width, img.height), 0, 0);
  const k = Math.min(1, SDU_PREVIEW_SIDE * 2 / Math.max(img.width, img.height));
  if (k === 1) return full.toDataURL();
  const small = document.createElement('canvas');
  small.width = Math.max(1, Math.round(img.width * k)); small.height = Math.max(1, Math.round(img.height * k));
  const ctx = small.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(full, 0, 0, small.width, small.height);
  return small.toDataURL();
}

function sduLoadImage(rev, filePath) {
  // The repository is part of the key: two open Unity projects share texture paths.
  const key = ((state.repo && state.repo.path) || '') + '\0' + rev + '\0' + filePath;
  if (!_sduImgCache.has(key)) {
    if (_sduImgCache.size >= 60) _sduImgCache.delete(_sduImgCache.keys().next().value);
    _sduImgCache.set(key, (async () => {
      const r = await gs.fileBlob({ rev, path: filePath });
      if (!r.ok) return { msg: r.error || 'Could not read this file' };
      const f = r.data;
      if (!f.exists) return { missing: true };
      if (f.lfsMissing) return { msg: 'Stored in Git LFS and not downloaded — git lfs fetch brings it down.', bytes: f.bytes };
      if (f.tooLarge) return { msg: 'Too large to preview.', bytes: f.bytes };
      const ext = fileExt(filePath);
      if (IMAGE_EXTENSIONS.has(ext)) return { src: f.dataUri, bytes: f.bytes };
      const img = ext === 'tga' ? decodeTga(sduBytesFromDataUri(f.dataUri))
        : ext === 'psd' ? decodePsd(sduBytesFromDataUri(f.dataUri))
        : { error: `No preview for .${ext} files.` };
      if (img.error) return { msg: img.error, bytes: f.bytes };
      return { src: sduThumb(img), w: img.width, h: img.height, bytes: f.bytes };
    })().catch(e => ({ msg: e.message || String(e) })));
  }
  return _sduImgCache.get(key);
}

function sduHideImage() {
  clearTimeout(_sduPopTimer);
  _sduPopFor = null;
  if (_sduPop) _sduPop.hidden = true;
}

function sduPlacePopup(el) {
  const r = el.getBoundingClientRect();
  const pw = _sduPop.offsetWidth, ph = _sduPop.offsetHeight;
  const left = Math.max(8, Math.min(r.left, window.innerWidth - pw - 8));
  let top = r.bottom + 6;
  if (top + ph > window.innerHeight - 8) top = Math.max(8, r.top - ph - 6);
  _sduPop.style.left = left + 'px';
  _sduPop.style.top = top + 'px';
}

async function sduShowImage(el) {
  if (!el.isConnected) return;
  if (!_sduPop) {
    _sduPop = document.createElement('div');
    _sduPop.className = 'sdu-imgpop';
    document.body.appendChild(_sduPop);
    // Anything that scrolls moves the reference out from under the popup.
    window.addEventListener('scroll', sduHideImage, true);
  }
  _sduPopFor = el;
  const frame = el.closest('.smartdiff');
  const before = !!el.closest('.sdu-before');
  const rev = frame ? (before ? frame.dataset.oldrev : frame.dataset.newrev) : 'WORKTREE';
  const filePath = el.dataset.asset;
  const name = filePath.split('/').pop();
  _sduPop.innerHTML = `<div class="sdu-imgpop-load"><span class="loading"></span> ${escapeHtml(name)}</div>`;
  _sduPop.hidden = false;
  sduPlacePopup(el);
  // The texture may not exist at that revision (added later, or since deleted); the
  // working tree's copy is the next best thing, and the caption says which one this is.
  let res = await sduLoadImage(rev, filePath), from = rev;
  if (res.missing && rev !== 'WORKTREE') { res = await sduLoadImage('WORKTREE', filePath); from = 'WORKTREE'; }
  if (_sduPopFor !== el) return;
  const note = (from !== rev ? '<div class="sdu-imgpop-note">Not in this revision — showing the working tree copy</div>' : '') +
    (el.dataset.detail ? `<div class="sdu-imgpop-path">${escapeHtml(el.dataset.detail)}</div>` : '');
  const meta = (d) => [d.w && d.h ? `${d.w}×${d.h}` : '', d.bytes ? formatBytes(d.bytes) : ''].filter(Boolean).join(' · ');
  if (res.src) {
    _sduPop.innerHTML = `<div class="sdu-imgpop-frame"><img alt=""></div>` +
      `<div class="sdu-imgpop-cap"><span class="sdu-imgpop-name">${escapeHtml(name)}</span><span class="sdu-imgpop-meta"></span></div>` + note;
    const img = _sduPop.querySelector('img');
    const metaEl = _sduPop.querySelector('.sdu-imgpop-meta');
    img.onload = () => {
      metaEl.textContent = meta({ w: res.w || img.naturalWidth, h: res.h || img.naturalHeight, bytes: res.bytes });
      if (_sduPopFor === el) sduPlacePopup(el);
    };
    img.src = res.src;
  } else {
    _sduPop.innerHTML = `<div class="sdu-imgpop-cap"><span class="sdu-imgpop-name">${escapeHtml(name)}</span><span class="sdu-imgpop-meta">${escapeHtml(meta(res))}</span></div>` +
      `<div class="sdu-imgpop-msg">${escapeHtml(res.missing ? 'This file is in neither this revision nor the working tree.' : res.msg)}</div>` + note;
  }
  sduPlacePopup(el);
}

// Delegated, so references drawn later (another object's inspector, a late package name)
// need no wiring of their own.
function unityWireImagePreviews(root) {
  root.addEventListener('mouseover', (e) => {
    const el = e.target.closest && e.target.closest('.sdu-ref[data-asset]');
    if (!el || el === _sduPopFor) return;
    clearTimeout(_sduPopTimer);
    _sduPopTimer = setTimeout(() => sduShowImage(el), 180);
  });
  root.addEventListener('mouseout', (e) => {
    const el = e.target.closest && e.target.closest('.sdu-ref[data-asset]');
    if (!el || (e.relatedTarget && el.contains(e.relatedTarget))) return;
    sduHideImage();
  });
}

// The diff parser and the partial-staging patch synthesizer are pure, and the `reverse`
// rule they implement is the most error-prone invariant in the app — so they are unit
// tested (test/partial-patch.test.js). In the browser `module` is undefined, which makes
// this a no-op: the functions stay plain globals like every other renderer script.
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { parseUnifiedDiff, buildPartialPatch, hunkLineKeys, decodeTga, decodePsd, unityImportedSize,
                     splitDiffByFile, unquoteGitPath, commitBrowserFiles, renderDiff, untrackedAsDiff,
                     DIFF_LINE_CAP };
}

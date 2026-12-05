// ============================================
// GITGOOD — Renderer
// ============================================

// Verify the preload bridge loaded. If it didn't, show a clear error.
// Note: window.gs is automatically accessible as the global `gs` in the renderer,
// so we don't need to (and can't) re-declare it with `const`.
if (!window.gs) {
  document.addEventListener('DOMContentLoaded', () => {
    const banner = document.getElementById('error-banner');
    const text = document.getElementById('error-text');
    if (banner && text) {
      text.textContent = 'window.gs is undefined — preload script did not load. Check main.js preload path.';
      banner.classList.add('show');
    }
  });
  throw new Error('Preload bridge (window.gs) missing — preload.js failed to load');
}

// App state
const state = {
  repo: null,
  status: null,
  branches: { local: { all: [], current: '' }, remotes: { all: [], branches: {} } },
  log: { all: [] },
  stashes: [],
  remotes: [],
  // Tag names the remote is known to have, or null when we have never asked (see
  // refreshRemoteTags). null and empty mean different things: null suppresses the
  // "unpublished" marker entirely rather than claiming every tag is unpushed.
  remoteTags: null,
  remoteTagsRemote: null,
  selectedCommit: null,
  selectedFile: null,
  selectedFileStaged: false,
  // Which file the diff pane is currently *showing* ("staged:path"/"unstaged:path", or null
  // when it holds the empty state). selectFile uses it to tell a fresh selection from a
  // re-render of the file already on screen — the watcher does the latter on every save,
  // and blanking the pane to a spinner each time reads as a flicker.
  diffRenderedKey: null,
  currentTab: 'graph',
  // Multi-selection state (keyed "staged:path" or "unstaged:path" to handle a path in both lists)
  multiSelected: new Set(),
  lastClickedKey: null,        // Anchor row for shift-click range selection (Windows-style)
  // Cached file lists from the last render — needed for shift-click ranges and bulk actions
  stagedFiles: [],
  unstagedFiles: [],
  // Search filter
  searchQuery: '',
  // Graph state
  graph: { commits: [], head: '', positions: new Map(), edges: [], laneCount: 0 },
  graphLimit: 300,
  selectedGraphHash: null,
  graphLoading: false,
  graphCompressed: false,  // "Compress all": every linear run of a branch line folds behind its newest commit
  expandedFolds: null,     // Set<hash>: folds opened by hand while compressed
  graphHideLocal: false,   // when true, don't draw local-branch ref pills in the graph
  graphStripRemotePrefix: false, // when true, show remote branches without their "<remote>/" prefix
  graphHideLocalCommits: false,  // when true, hide commits not reachable from any remote (unpushed)
  graphLineStyle: 'default', // 'default' | 'dragon' | 'gears' | 'constellations'
  collapsedCommits: null,  // Set<hash>: commits whose linear run below is folded by hand
  graphFilter: '',         // text filter for the graph tab
  graphFilterMode: 'message', // 'message' | 'files' | 'all' | 'content' | 'branch'
  historyFilter: '',       // text filter for the history tab
  historyFilterMode: 'message',
  detachedFrom: null,      // branch name we were on before checking out a commit (detached HEAD)
  diffMode: 'unified',     // 'unified' | 'split' — diff display style
  diffIgnoreWhitespace: false, // -w: hide whitespace-only changes (disables partial staging)
  diffSyntax: true,        // syntax-highlight diff content
  // Branches tab state
  branchesFilter: '',
  checkoutTarget: null,
  mergeTarget: null,
  // Conflict state — populated by refreshStatus
  conflicts: { operation: null, files: [] }
};

// ============================================
// UTILITY
// ============================================
function $(sel) { return document.querySelector(sel); }
function $$(sel) { return [...document.querySelectorAll(sel)]; }

function escapeHtml(text) {
  if (text === null || text === undefined) return '';
  const div = document.createElement('div');
  div.textContent = String(text);
  return div.innerHTML;
}

// Does a commit match a free-text filter query? Matches against the commit message,
// author name/email, and hash (full or short). Case-insensitive; supports multiple
// space-separated terms (ALL must match somewhere — AND semantics).
// Cache of commit-hash -> [files]. Lazily populated when a file-based filter is used.
let _commitFilesMap = null;
let _commitFilesLoading = null;

async function ensureCommitFilesMap() {
  if (_commitFilesMap) return _commitFilesMap;
  if (_commitFilesLoading) return _commitFilesLoading;
  _commitFilesLoading = (async () => {
    try {
      const r = await gs.commitFiles({ limit: 2000 });
      _commitFilesMap = (r && r.ok) ? r.data : {};
    } catch (e) {
      _commitFilesMap = {};
    }
    _commitFilesLoading = null;
    return _commitFilesMap;
  })();
  return _commitFilesLoading;
}

// Pickaxe (diff-content) search results, cached per query. The 'content' filter mode asks
// git which commits changed a given pattern (see repo:searchDiffContent); we cache the
// resulting hash set per query so the render functions can stay synchronous. The cache is
// cleared on refreshAll() since new commits can change the answer.
const _contentMatchCache = new Map();   // trimmed query -> Set<hash>
const _contentMatchLoading = new Map(); // trimmed query -> Promise<Set<hash>>

// The diff-content search that is currently in flight. The main process streams matches on
// the `search:progress` channel as git finds them; applyContentSearchProgress (below) folds
// those into `set` and repaints the active view so results appear progressively instead of
// all-at-once when the (potentially slow) search finishes.
let _activeContentSearch = null; // { query, set }

// Ensure the diff-content match set for `query` is loaded and cached. Callers must await
// this before rendering a 'content'-mode filter, otherwise commitMatchesFilter sees no set
// and filters everything out. Concurrent callers for the same query share one request.
//
// The search is streamed and cancellable in the main process: starting a new query kills the
// git process for the previous one, and a hard timeout there caps the wait. A result flagged
// `cancelled` is partial and NOT cached (so retyping that query re-runs a full search); a
// `timedOut` result is cached but the user is warned it may be incomplete.
async function ensureContentMatches(query) {
  const q = (query || '').trim();
  if (!q) return new Set();
  if (_contentMatchCache.has(q)) return _contentMatchCache.get(q);
  if (_contentMatchLoading.has(q)) return _contentMatchLoading.get(q);
  const p = (async () => {
    // Share one Set with the streaming handler so partial matches land here as they arrive.
    const set = new Set();
    _activeContentSearch = { query: q, set };
    setContentSearchBusy(true);
    let cancelled = false, timedOut = false;
    try {
      const r = await gs.searchDiffContent({ query: q, limit: 2000 });
      if (r && r.ok && r.data) {
        (r.data.hashes || []).forEach(h => set.add(h));
        cancelled = !!r.data.cancelled;
        timedOut = !!r.data.timedOut;
      }
    } catch (e) { /* leave partial set on error (e.g. an invalid pattern) */ }
    _contentMatchLoading.delete(q);
    // A cancelled search was superseded by a newer query; don't cache its partial result and
    // don't touch UI state — the newer search owns _activeContentSearch and the busy flag now.
    // Evict any partial set the streaming handler may have written so retyping re-runs a full
    // search rather than reusing incomplete results.
    if (cancelled) { _contentMatchCache.delete(q); return set; }
    if (_activeContentSearch && _activeContentSearch.query === q) _activeContentSearch = null;
    setContentSearchBusy(false);
    _contentMatchCache.set(q, set);
    // Keep only the most recent handful of queries.
    while (_contentMatchCache.size > 12) {
      _contentMatchCache.delete(_contentMatchCache.keys().next().value);
    }
    if (timedOut) {
      showToast(`Diff search timed out — showing ${set.size} match${set.size === 1 ? '' : 'es'} found so far. Narrow the query for complete results.`, 'error', 6000);
    }
    return set;
  })();
  _contentMatchLoading.set(q, p);
  return p;
}

// Fold a streamed batch of pickaxe matches into the in-flight search and repaint the active
// view. Called from the `search:progress` subscription (wired in 07-graph.js init).
function applyContentSearchProgress(payload) {
  if (!payload || !_activeContentSearch) return;
  if (payload.query !== _activeContentSearch.query) return; // stale batch from a previous query
  let added = false;
  for (const h of (payload.hashesDelta || [])) {
    if (!_activeContentSearch.set.has(h)) { _activeContentSearch.set.add(h); added = true; }
  }
  // The live Set isn't in _contentMatchCache yet, but commitMatchesFilter reads the cache by
  // query. Expose the partial set there so a repaint mid-search shows the matches so far.
  if (added) _contentMatchCache.set(payload.query, _activeContentSearch.set);
  if (added) _scheduleContentRepaint();
}

// Coalesce the progressive repaints so a fast stream doesn't relayout the graph per batch.
let _contentRepaintTimer = null;
function _scheduleContentRepaint() {
  if (_contentRepaintTimer) return;
  _contentRepaintTimer = setTimeout(() => {
    _contentRepaintTimer = null;
    const tab = (typeof state !== 'undefined' && state.currentTab) || 'graph';
    if (tab === 'history' && typeof renderHistory === 'function') renderHistory();
    else if (typeof relayoutGraph === 'function') relayoutGraph();
  }, 150);
}

// Abort an in-flight diff-content search — called when the filter box is cleared, Escape is
// pressed, or the filter mode changes away from 'content'. Kills the git process in main so
// it stops churning, and settles the spinner immediately rather than waiting for it to finish.
function cancelContentSearch() {
  if (!_activeContentSearch) return;
  _activeContentSearch = null;
  setContentSearchBusy(false);
  try { if (gs.cancelDiffSearch) gs.cancelDiffSearch(); } catch (e) { /* best effort */ }
}

// Toggle the spinner on whichever filter input is visible while a content search runs.
function setContentSearchBusy(busy) {
  ['#graph-search', '#history-search'].forEach(sel => {
    const el = document.querySelector(sel);
    if (el) el.classList.toggle('searching', !!busy);
  });
}

function clearContentMatchCache() {
  _contentMatchCache.clear();
  _contentMatchLoading.clear();
  _activeContentSearch = null;
  setContentSearchBusy(false);
}

// The diff search's file size limit changed (Settings): every cached answer was computed
// under the old one, so drop them and re-run whichever "Diff content" filter is showing.
async function rerunContentSearch() {
  cancelContentSearch();
  clearContentMatchCache();
  const graphQ = state.graphFilterMode === 'content' ? (state.graphFilter || '').trim() : '';
  const histQ = state.historyFilterMode === 'content' ? (state.historyFilter || '').trim() : '';
  if (graphQ) {
    await ensureContentMatches(graphQ);
    if (typeof relayoutGraph === 'function') relayoutGraph();
  }
  if (histQ) {
    await ensureContentMatches(histQ);
    if (typeof renderHistory === 'function') renderHistory();
  }
}

// Local-only (unpushed) commits — the set of hashes reachable from some ref but NOT from any
// remote. Loaded lazily and cached; cleared on refreshAll() since fetch/commit/push change it.
// Used by the graph's "hide local commits" option (see relayoutGraph).
let _localOnlyCommits = null;   // Set<hash>, or null until loaded
let _localOnlyLoading = null;   // Promise<Set<hash>> while loading
async function ensureLocalOnlyCommits() {
  if (_localOnlyCommits) return _localOnlyCommits;
  if (_localOnlyLoading) return _localOnlyLoading;
  _localOnlyLoading = (async () => {
    let set = new Set();
    try {
      const r = await gs.localOnlyCommits();
      if (r && r.ok) set = new Set(r.data || []);
    } catch (e) { /* leave empty on error — show everything rather than hide wrongly */ }
    _localOnlyCommits = set;
    _localOnlyLoading = null;
    return set;
  })();
  return _localOnlyLoading;
}
// Current local-only set for synchronous readers (relayoutGraph). Returns null if not yet loaded.
function localOnlyCommitSet() { return _localOnlyCommits; }
function clearLocalOnlyCommits() { _localOnlyCommits = null; _localOnlyLoading = null; }

// ---- Branch filter (graph search, mode 'branch') ----
// Keeps the commits a matching branch currently points at: its tip. A branch matches when its
// name (local, or remote as "origin/x") contains every term. "<remote>/HEAD" is only an alias
// for the remote's default branch, so it never matches on its own — typing "head" would
// otherwise turn up the default branch under a name nobody searched for.
function filterTerms(query) {
  return String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
}
function branchNameMatches(name, terms) {
  if (!name || /\/HEAD$/.test(name)) return false;
  const n = name.toLowerCase();
  return terms.every(t => n.includes(t));
}
function branchRefMatches(r, terms) {
  return !!r && (r.type === 'local' || r.type === 'remote') && branchNameMatches(r.name, terms);
}
// The graph's terms while the Branch filter is active, else null — for the ref column, which
// floats the matching pill to the front and marks it.
function activeBranchFilterTerms() {
  if (state.graphFilterMode !== 'branch') return null;
  const terms = filterTerms(state.graphFilter);
  return terms.length ? terms : null;
}

// A matching branch whose tip is older than the loaded window has no row to keep, so its tip
// is fetched on its own (repo:refTipCommits) and shown alongside. Valid only for the commit
// list and branch list it was computed against (by identity): refreshGraph/refreshBranches
// replace those objects — and run in parallel, so either may land second — which retires the
// cache without anyone having to remember to clear it.
let _branchTipExtras = null;    // { key, base, branches, commits }
let _branchTipLoading = null;   // { key, base, branches, promise }
function branchTipKey(query) { return filterTerms(query).join(' '); }
function branchTipCurrent(entry, key) {
  return !!entry && entry.key === key && entry.base === state.graphAllCommits && entry.branches === state.branches;
}
function branchTipExtras(query) {
  return branchTipCurrent(_branchTipExtras, branchTipKey(query)) ? _branchTipExtras.commits : null;
}
async function ensureBranchTipExtras(query) {
  const key = branchTipKey(query);
  const base = state.graphAllCommits;
  const branches = state.branches;
  const have = branchTipExtras(query);
  if (have) return have;
  if (branchTipCurrent(_branchTipLoading, key)) return _branchTipLoading.promise;
  const terms = filterTerms(query);
  // The entry exists before the async body starts: when nothing needs fetching the body runs
  // to its end synchronously, so it must never refer to its own promise (that is still in its
  // temporal dead zone then — "Cannot access 'promise' before initialization").
  const entry = { key, base, branches, promise: null };
  _branchTipLoading = entry;
  entry.promise = (async () => {
    let commits = [];
    try {
      // Branch names already decorating a loaded commit need nothing fetched.
      const loaded = new Set();
      for (const c of (base || [])) {
        for (const r of (c.refs || [])) {
          if (r.type === 'local') loaded.add('refs/heads/' + r.name);
          else if (r.type === 'remote') loaded.add('refs/remotes/' + r.name);
        }
      }
      const b = branches || {};
      // simple-git lists "origin/HEAD -> origin/main" for a symbolic remote ref; skip it.
      const clean = (n) => n && !/\s/.test(n);
      const want = [
        ...((b.local && b.local.all) || []).filter(clean).filter(n => branchNameMatches(n, terms)).map(n => 'refs/heads/' + n),
        ...((b.remotes && b.remotes.all) || []).filter(clean).filter(n => branchNameMatches(n, terms)).map(n => 'refs/remotes/' + n),
      ].filter(r => !loaded.has(r));
      if (want.length && terms.length) {
        const r = await gs.refTipCommits({ refs: want });
        if (r && r.ok) {
          const inWindow = new Set((base || []).map(c => c.hash));
          commits = (r.data || []).filter(c => !inWindow.has(c.hash));
        }
      }
    } catch (e) { /* leave empty — the loaded matches still show */ }
    // A newer request (or a refreshed graph) may have started meanwhile; only the current one
    // gets to install its answer.
    if (_branchTipLoading === entry) _branchTipLoading = null;
    if (state.graphAllCommits === base && state.branches === branches) _branchTipExtras = { key, base, branches, commits };
    return commits;
  })();
  return entry.promise;
}

// mode: 'message' (default) matches message/author/email/hash; 'files' matches changed
// file paths; 'all' matches either; 'content' matches commits whose diff content changed
// the query (git pickaxe -G, resolved by ensureContentMatches into a hash set); 'branch'
// matches commits a matching branch points at (graph only — see branchRefMatches).
function commitMatchesFilter(commit, query, mode) {
  if (!query) return true;
  mode = mode || 'message';
  // Diff-content (pickaxe) mode: membership in the precomputed match set for this query.
  if (mode === 'content') {
    const set = _contentMatchCache.get(query.trim());
    return set ? set.has(commit.hash) : false;
  }
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  if (mode === 'branch') return (commit.refs || []).some(r => branchRefMatches(r, terms));

  const msgHay = [
    commit.message,
    commit.author_name,
    commit.author_email,
    commit.hash
  ].filter(Boolean).join(' ').toLowerCase();

  let fileHay = '';
  if (mode === 'files' || mode === 'all') {
    const files = (_commitFilesMap && _commitFilesMap[commit.hash]) || [];
    fileHay = files.join('\n').toLowerCase();
  }

  if (mode === 'message') return terms.every(t => msgHay.includes(t));
  if (mode === 'files')   return terms.every(t => fileHay.includes(t));
  // 'all' — each term may match either the message or the files
  return terms.every(t => msgHay.includes(t) || fileHay.includes(t));
}

// An error past either limit is unreadable as a toast (git's hook output, a rejected
// push listing every ref), so it opens in its own scrollable dialog instead.
const TOAST_ERROR_MAX_CHARS = 300;
const TOAST_ERROR_MAX_LINES = 6;

function showToast(message, type = 'info', timeout = 3500) {
  const text = String(message == null ? '' : message);
  if (type === 'error' &&
      (text.length > TOAST_ERROR_MAX_CHARS || text.split('\n').length > TOAST_ERROR_MAX_LINES)) {
    showErrorDetails(text);
    return;
  }
  const icons = { info: 'ℹ', success: '✓', error: '✗' };
  const container = $('#toast-container');
  const toast = document.createElement('div');
  toast.className = `toast ${type}`;
  toast.innerHTML = `<span class="toast-icon">${icons[type] || icons.info}</span><span>${escapeHtml(message)}</span>`;
  container.appendChild(toast);
  setTimeout(() => {
    toast.classList.add('fadeout');
    setTimeout(() => toast.remove(), 300);
  }, timeout);
}

// Its own overlay, not the shared #modal-overlay: errors usually come from an action
// started inside a dialog, and modal.show() would replace that dialog's contents.
// Esc is caught in the capture phase for the same reason — the global handler would
// otherwise close the dialog underneath too. A second long error replaces the text.
function showErrorDetails(text) {
  let overlay = document.getElementById('error-details-overlay');
  if (!overlay) {
    overlay = document.createElement('div');
    overlay.id = 'error-details-overlay';
    overlay.className = 'modal-overlay error-details-overlay';
    overlay.innerHTML = `
      <div class="modal error-details">
        <div class="modal-header"><span>Error</span><button class="modal-close" data-act="close">✕</button></div>
        <div class="modal-body"><pre class="error-details-text"></pre></div>
        <div class="modal-footer">
          <button class="btn-medieval" data-act="copy">Copy</button>
          <button class="btn-medieval primary" data-act="close">Close</button>
        </div>
      </div>`;
    const close = () => {
      overlay.classList.add('hidden');
      window.removeEventListener('keydown', overlay._onKey, true);
    };
    overlay._onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    };
    overlay.addEventListener('click', (e) => {
      const act = e.target.closest('[data-act]');
      if (!act) return;
      if (act.dataset.act === 'close') close();
      else if (act.dataset.act === 'copy') copyText(overlay.querySelector('.error-details-text').textContent, 'Error copied');
    });
    document.body.appendChild(overlay);
  }
  const pre = overlay.querySelector('.error-details-text');
  pre.textContent = text;
  pre.parentElement.scrollTop = 0;
  overlay.classList.remove('hidden');
  window.removeEventListener('keydown', overlay._onKey, true);
  window.addEventListener('keydown', overlay._onKey, true);
  overlay.querySelector('.btn-medieval.primary').focus();
}

// Join a git (repo-relative, '/'-separated) path onto the open repository's root, using
// the root's own separator so a Windows path pastes as C:\repo\Assets\x.cs.
function absoluteRepoPath(relPath) {
  const root = (state.repo && state.repo.path) || '';
  const sep = root.includes('\\') ? '\\' : '/';
  const rel = String(relPath).split('/').join(sep);
  return root.endsWith(sep) ? root + rel : root + sep + rel;
}

// Copy text to the clipboard. Prefers Electron's native clipboard (via IPC) because
// navigator.clipboard.writeText is denied when invoked from a context-menu click —
// the document isn't focused at that moment, so Chromium blocks the Async Clipboard
// API. Falls back to the web API if the IPC route is somehow unavailable.
async function copyText(text, successMsg = 'Copied') {
  const value = text == null ? '' : String(text);
  try {
    const r = await gs.copyText(value);
    if (r && r.ok) { if (successMsg) showToast(successMsg, 'success'); return true; }
  } catch (e) { /* fall through to web API */ }
  try {
    await navigator.clipboard.writeText(value);
    if (successMsg) showToast(successMsg, 'success');
    return true;
  } catch (e) {
    showToast('Copy failed: ' + (e.message || e), 'error');
    return false;
  }
}

// ============================================
// STATUS-BAR PROGRESS WIDGET
// ============================================
// A small controller for the bottom-right progress bar (left of the status message).
// It shows during ANY action via withLoading() with an indeterminate animation, and
// is upgraded to a real percentage when git emits transfer progress (op:progress).
const opProgress = {
  _box: null, _label: null, _fill: null, _pct: null, _eta: null, _hideTimer: null,
  // Overlapping operations, oldest first. Each remembers what the bar last showed
  // for it ({ message, label, pct }; pct null = indeterminate), so when the newest
  // one ends — a discard started mid-push — the bar goes back to the one still
  // running instead of keeping the finished one's label.
  _ops: [],
  // Streamed progress that arrived with no begin() around it.
  _loose: null,

  _els() {
    this._box = document.getElementById('op-progress');
    this._label = document.getElementById('op-progress-label');
    this._fill = document.getElementById('op-progress-fill');
    this._pct = document.getElementById('op-progress-pct');
    this._eta = document.getElementById('op-progress-eta');
  },

  // The newest active operation — the one the bar shows.
  current() {
    return this._ops[this._ops.length - 1] || null;
  },

  _render(op) {
    this._els();
    if (!this._box || !op) return;
    clearTimeout(this._hideTimer);
    this._box.classList.remove('hidden');
    if (this._label) {
      this._label.textContent = op.label;
      // The git command behind a stepped label, on hover (it is also in the status line).
      this._label.title = op.command || '';
    }
    if (this._eta) {
      this._eta.textContent = op.transfer ? op.transfer.text : '';
      this._eta.title = op.transfer ? op.transfer.title : '';
    }
    if (op.pct == null) {
      if (this._fill) { this._fill.classList.add('indeterminate'); this._fill.style.width = ''; }
      if (this._pct) this._pct.textContent = '…';
    } else {
      if (this._fill) { this._fill.classList.remove('indeterminate'); this._fill.style.width = op.pct + '%'; }
      if (this._pct) this._pct.textContent = op.pct + '%';
    }
  },

  // Begin an indeterminate operation with a label. Returns a handle for end(). `local`
  // marks one that moves nothing over the network, so streamed progress is never its own.
  begin(label, local) {
    const message = label || 'Working';
    const op = { message, label: message.replace(/\.\.\.$/, ''), pct: null, local: !!local };
    this._ops.push(op);
    this._loose = null;
    this._render(op);
    return op;
  },

  // Streamed progress (op:progress) carries no operation id. It belongs to the
  // oldest active operation: transfers (push/pull/fetch/clone) are the long ones
  // that quick actions get started on top of. Staging can be the older one, and is local.
  // Progress main marks `local` (a large stage) is the other way round: it belongs to the
  // oldest local operation — the index operations run one at a time, oldest first.
  _streamTarget(local) {
    return this._ops.find(o => !o.local === !local) || (this._loose = this._loose || { label: 'Working', pct: null });
  },

  _streamed(op) {
    if (!this._ops.length || op === this.current()) this._render(op);
  },

  // A stepped operation (withLoading's `step`) keeps its own short label ("Fetching...");
  // streamed transfer stages only move its percentage.
  _streamLabel(op, label) {
    if (!op.stepped && label) op.label = label;
  },

  // Indeterminate update from a streamed event; never downgrades a real %.
  indeterminate(label, local) {
    const op = this._streamTarget(local);
    if (op.pct != null) return;
    this._streamLabel(op, label);
    this._streamed(op);
  },

  // Update with a real percentage (0-100) and optional label.
  setPercent(v, label, local) {
    const op = this._streamTarget(local);
    op.pct = Math.max(0, Math.min(100, Math.round(v)));
    this._streamLabel(op, label);
    this._streamed(op);
  },

  // Time left / files / size of a transfer ({ text, title }), or null once it is over.
  setTransfer(t, local) {
    const op = this._streamTarget(local);
    op.transfer = t || null;
    this._streamed(op);
  },

  // A local operation's measured part is over but the operation is not (a stage still
  // refreshes the list): back to an indeterminate bar rather than a 100% that then waits.
  streamOver(local) {
    const op = this._streamTarget(local);
    op.transfer = null;
    op.pct = null;
    this._streamed(op);
  },

  // Switch an operation to its next step: a short label beside the bar, the git command
  // behind it kept for the status line, and the bar back to indeterminate until that
  // command reports progress of its own.
  step(op, label, command) {
    if (!op) return;
    op.stepped = true;
    op.label = label;
    op.command = command || '';
    op.pct = null;
    op.transfer = null;
    if (op === this.current()) this._render(op);
  },

  // Finish one operation. While others are still running the bar returns to the
  // newest of them; when the last one ends, show 100% briefly, then hide.
  end(op, failed) {
    this._els();
    const i = this._ops.lastIndexOf(op);
    if (i >= 0) this._ops.splice(i, 1);
    this._loose = null;
    if (!this._box) return;
    if (this._ops.length) { this._render(this.current()); return; }
    if (this._fill) {
      this._fill.classList.remove('indeterminate');
      this._fill.style.width = '100%';
    }
    if (this._pct) this._pct.textContent = failed ? '—' : '100%';
    if (this._eta) { this._eta.textContent = ''; this._eta.title = ''; }
    clearTimeout(this._hideTimer);
    this._hideTimer = setTimeout(() => {
      if (!this._ops.length && this._box) this._box.classList.add('hidden');
    }, 500);
  }
};

// The status line right of the progress bar. `command` styles it as a git command line.
function setStatus(message, command) {
  const el = document.getElementById('status-message');
  if (!el) return;
  el.textContent = message;
  el.classList.toggle('is-command', !!command);
  el.title = command ? message : '';
}

// While an operation runs, the bar's label already names it, so the status line does not
// repeat it: it shows the git command the operation is running, if it named one (a stepped
// operation), else nothing — and "Ready"/"Failed" once everything has finished.
function statusForOp(op) {
  if (op && op.command) setStatus(op.command, true);
  else setStatus('');
}

async function withLoading(message, fn, opts) {
  const op = opProgress.begin(message, opts && opts.local);
  statusForOp(op);
  // An operation still running underneath (a push, while a discard finishes)
  // gets its status back rather than "Ready".
  const settle = (fallback, failed) => {
    opProgress.end(op, failed);
    const still = opProgress.current();
    if (still) statusForOp(still);
    else setStatus(fallback);
  };
  // Announced for anything that wants to react to operations (the gem themes' juice,
  // 24-gem-juice.js, turns a pull into a seismic wave and a push into a take-off) — so no
  // call site needs to know who is listening. ok: true / false, or null when cancelled.
  const announce = (phase, ok) => {
    try { document.dispatchEvent(new CustomEvent('gitgood:op', { detail: { message, phase, ok } })); } catch (e) { /* never fail an op over a listener */ }
  };
  announce('start');
  // fn(step): an operation that runs several git commands calls
  // step('Fetching...', 'git fetch …') before each — the short label goes beside the bar,
  // the command to the status line. Callers that take no argument are unaffected.
  const step = (label, command) => {
    opProgress.step(op, label, command);
    if (op === opProgress.current()) statusForOp(op);
  };
  try {
    const result = await fn(step);
    settle('Ready', false);
    announce('end', result && result.canceled ? null : !(result && result.ok === false));
    return result;
  } catch (err) {
    settle('Failed', true);
    announce('end', false);
    throw err;
  }
}

// ============================================
// FULL-SCREEN LOADING OVERLAY
// Blocks all interaction while a repository is opening/loading so the user can't
// click into a half-loaded graph or changes list.
// ============================================
const loadingOverlay = {
  show(title, sub) {
    const el = document.getElementById('loading-overlay');
    if (!el) return;
    el.classList.remove('closing', 'hidden');
    el.setAttribute('aria-hidden', 'false');
    const t = document.getElementById('loading-overlay-title');
    const s = document.getElementById('loading-overlay-sub');
    if (t && title) t.textContent = title;
    if (s) s.textContent = sub || '';
  },
  setSub(sub) {
    const s = document.getElementById('loading-overlay-sub');
    if (s) s.textContent = sub || '';
  },
  hide() {
    const el = document.getElementById('loading-overlay');
    if (!el || el.classList.contains('hidden')) return;
    el.classList.add('closing');
    el.setAttribute('aria-hidden', 'true');
    setTimeout(() => { el.classList.add('hidden'); el.classList.remove('closing'); }, 220);
  }
};

// Wait until the main thread has settled and the browser has painted, so the app is
// actually responsive (not just done fetching data). Heavy rendering — especially the
// commit graph DOM — keeps running after data resolves; if we drop the overlay too early
// the window freezes (Windows shows the "not responding" spinner). We wait for a couple
// of animation frames to let any pending rAF renders run and the browser paint, then for
// an idle slice of the main thread, with a hard timeout so we never hang forever.
// Wait until the main thread is genuinely responsive — not just two animation frames.
// Polls frame durations: when several consecutive frames render in under the "smooth"
// threshold, the thread is idle and the UI is ready for input. This covers the case
// where heavy renderers (large graph SVG, history list) continue churning AFTER the
// initial data load resolves, so the overlay shouldn't hide while clicks would queue.
function waitUntilIdle(maxWaitMs = 15000) {
  return new Promise(resolve => {
    const start = performance.now();
    const SMOOTH_FRAME_MS = 32;       // ≤ 2 frames at 60 Hz is considered smooth
    const NEEDED_SMOOTH_FRAMES = 4;   // require 4 consecutive smooth frames
    let smoothInARow = 0;
    let lastFrameTs = performance.now();
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardDeadline);
      resolve();
    };

    // The deadline runs on a real timer, NOT only inside the rAF loop below. Chromium
    // suspends requestAnimationFrame for a window that is hidden, minimized or fully
    // occluded, so a deadline checked only inside tick() is never reached in those
    // states — the blocking overlay would stay up forever and the app would look frozen
    // to anyone who minimized it while a repo was opening. setTimeout keeps running.
    const hardDeadline = setTimeout(finish, maxWaitMs);

    const tick = (now) => {
      if (settled) return;
      const frameDur = now - lastFrameTs;
      lastFrameTs = now;
      if (frameDur <= SMOOTH_FRAME_MS) smoothInARow++;
      else smoothInARow = 0;

      const elapsed = now - start;
      if (smoothInARow >= NEEDED_SMOOTH_FRAMES) {
        // We have a responsive thread; also yield once via setTimeout(0) so any pending
        // microtasks/promises queued by the last renders run before we hide the overlay.
        setTimeout(finish, 0);
        return;
      }
      if (elapsed >= maxWaitMs) {
        // Safety valve: don't hold the overlay forever on pathological repos.
        finish();
        return;
      }
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
}

// Run an async repo-open routine behind the blocking overlay. Keeps the overlay up until
// the data has loaded AND the UI has finished rendering and the thread is idle, so the
// app is genuinely responsive when the overlay clears. Guaranteed to remove the overlay
// even if loading throws.
async function withRepoOpen(title, fn) {
  loadingOverlay.show(title || 'Summoning the chronicle…', 'Preparing thy realm');
  try {
    const result = await fn();
    loadingOverlay.setSub('Polishing the parapets…');
    await waitUntilIdle();
    return result;
  } finally {
    loadingOverlay.hide();
  }
}

function handleResult(result, successMsg) {
  if (!result) return false;
  if (result.canceled) return false;
  if (!result.ok) {
    showToast(result.error || 'Operation failed', 'error', 5000);
    return false;
  }
  if (successMsg) showToast(successMsg, 'success');
  return true;
}

function relativeTime(date) {
  const d = new Date(date);
  const now = Date.now();
  const diff = Math.floor((now - d.getTime()) / 1000);
  if (diff < 60) return `${diff}s ago`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  if (diff < 2592000) return `${Math.floor(diff / 86400)}d ago`;
  return d.toLocaleDateString();
}

// ============================================
// MODAL SYSTEM
// ============================================
const modal = {
  // `cls` sizes one dialog (e.g. the wide Debug Toolkit); every show resets it, so the
  // next ordinary dialog is back to the default width.
  show({ title, body, footer, cls }) {
    $('#modal').className = 'modal' + (cls ? ' ' + cls : '');
    $('#modal-title').textContent = title || '';
    const bodyEl = $('#modal-body');
    bodyEl.innerHTML = '';
    if (typeof body === 'string') bodyEl.innerHTML = body;
    else if (body instanceof Node) bodyEl.appendChild(body);

    const footerEl = $('#modal-footer');
    footerEl.innerHTML = '';
    if (footer) {
      (Array.isArray(footer) ? footer : [footer]).forEach(b => footerEl.appendChild(b));
    }

    $('#modal-overlay').classList.remove('hidden');
    // Focus the first field the user can type into. A radio or checkbox is skipped: focusing
    // one only draws a focus ring on it (Smart Merge's first strategy card showed a square).
    const firstInput = bodyEl.querySelector('input:not([type="radio"]):not([type="checkbox"]):not([disabled]), textarea:not([disabled])');
    if (firstInput) setTimeout(() => firstInput.focus(), 50);
  },
  hide() {
    $('#modal-overlay').classList.add('hidden');
    // If a confirm() is awaiting, resolve it as "cancelled" so callers never hang when
    // the modal is dismissed via Esc or the ✕ button.
    if (this._pendingResolve) {
      const r = this._pendingResolve;
      this._pendingResolve = null;
      r(false);
    }
  },
  _pendingResolve: null,
  confirm({ title, message, danger, confirmText = 'Confirm', cancelText = 'Cancel' }) {
    return new Promise(resolve => {
      // Track so hide() (Esc / ✕) can resolve the promise as cancelled.
      this._pendingResolve = resolve;
      const done = (val) => {
        if (this._pendingResolve) { this._pendingResolve = null; modal.hide(); resolve(val); }
      };

      const cancelBtn = document.createElement('button');
      cancelBtn.className = 'btn-medieval';
      cancelBtn.textContent = cancelText;
      cancelBtn.onclick = () => done(false);

      const okBtn = document.createElement('button');
      okBtn.className = 'btn-medieval ' + (danger ? 'danger' : 'primary');
      okBtn.textContent = confirmText;
      okBtn.onclick = () => done(true);

      modal.show({ title, body: `<p class="modal-text" style="white-space:pre-line">${escapeHtml(message)}</p>`, footer: [cancelBtn, okBtn] });
    });
  }
};

$('#modal-close').onclick = () => modal.hide();
// Clicking outside the dialog (on the dimmed backdrop) intentionally does NOT close it,
// to prevent accidental dismissal. Use the ✕ button, a Cancel action, or Esc instead.
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    modal.hide();
    hideContextMenu();
  }
});

// ============================================
// CONTEXT MENU
// ============================================
function showContextMenu(items, x, y) {
  const menu = $('#context-menu');
  menu.innerHTML = '';
  items.forEach(item => {
    if (item === 'sep') {
      const sep = document.createElement('div');
      sep.className = 'context-sep';
      menu.appendChild(sep);
      return;
    }
    const el = document.createElement('div');
    el.className = 'context-item' + (item.danger ? ' danger' : '');
    el.innerHTML = `<span>${item.icon || ''}</span><span>${escapeHtml(item.label)}</span>`;
    el.onclick = () => {
      hideContextMenu();
      item.action();
    };
    menu.appendChild(el);
  });
  menu.classList.remove('hidden');
  // Position, keeping within viewport
  const rect = menu.getBoundingClientRect();
  const maxX = window.innerWidth - rect.width - 4;
  const maxY = window.innerHeight - rect.height - 4;
  menu.style.left = Math.min(x, maxX) + 'px';
  menu.style.top = Math.min(y, maxY) + 'px';
}

function hideContextMenu() {
  $('#context-menu').classList.add('hidden');
}

document.addEventListener('click', hideContextMenu);
document.addEventListener('contextmenu', (e) => {
  if (!e.target.closest('[data-context]')) hideContextMenu();
});
// A click on a menu item must not take focus or the text selection with it: Paste and
// Cut act on the field that was right-clicked, and Copy on what was highlighted.
$('#context-menu').addEventListener('mousedown', (e) => e.preventDefault());

// ============================================
// TEXT CONTEXT MENU (Cut / Copy / Paste / Select all)
// ============================================
// The fallback for any right-click no other menu claimed. Every specific menu calls
// preventDefault, so a right-click that arrives here un-prevented is on plain text or a
// text field. Registered after the hide listener above so it runs after it.

// The text a Copy should take. A diff selection is reduced to its code (diffSelectionText,
// 04-diff.js): no line-number gutters, no +/- markers, and in the split view one side only.
function selectedTextForCopy() {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed) return '';
  if (typeof diffSelectionText === 'function') {
    const code = diffSelectionText(sel);
    if (code != null) return code;
  }
  return sel.toString();
}

function isTextField(el) {
  if (!el) return false;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'INPUT') {
    return /^(text|search|url|email|tel|number|password|)$/i.test(el.type || '');
  }
  return !!el.isContentEditable;
}

async function pasteInto(field) {
  let text = '';
  try {
    const r = await gs.readClipboard();
    if (r && r.ok) text = r.data || '';
  } catch (e) { /* nothing to paste */ }
  if (!text) return;
  field.focus();
  // insertText keeps the field's undo history and fires 'input' like a real paste.
  if (!document.execCommand('insertText', false, text) && 'setRangeText' in field) {
    field.setRangeText(text, field.selectionStart, field.selectionEnd, 'end');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  }
}

document.addEventListener('contextmenu', (e) => {
  if (e.defaultPrevented) return;
  const target = e.target;
  const items = [];

  const field = isTextField(target) ? target
    : (target.closest && target.closest('input, textarea, [contenteditable="true"]'));
  if (field && isTextField(field)) {
    const editable = !field.readOnly && !field.disabled;
    const isInput = 'selectionStart' in field && field.selectionStart != null;
    const selected = isInput
      ? field.value.slice(field.selectionStart, field.selectionEnd)
      : (window.getSelection() || '').toString();
    // A password field's contents never go to the clipboard from here.
    const secret = field.type === 'password';
    if (editable && selected && !secret) {
      items.push({ label: 'Cut', icon: '✂', action: () => {
        copyText(selected, null).then(() => { field.focus(); document.execCommand('delete'); });
      } });
    }
    if (selected && !secret) items.push({ label: 'Copy', icon: '⎘', action: () => copyText(selected, null) });
    if (editable) items.push({ label: 'Paste', icon: '📋', action: () => pasteInto(field) });
    items.push({ label: 'Select all', icon: '▤', action: () => {
      field.focus();
      if (typeof field.select === 'function') field.select();
      else document.execCommand('selectAll');
    } });
  } else {
    const selected = selectedTextForCopy();
    if (selected) items.push({ label: 'Copy', icon: '⎘', action: () => copyText(selected, null) });
    // In the terminal's output, Paste means "into the command line".
    const termOut = target.closest && target.closest('#terminal-output');
    const termIn = termOut && document.getElementById('terminal-input');
    if (termIn) {
      items.push({ label: 'Paste', icon: '📋', action: () => pasteInto(termIn) });
    }
  }

  if (!items.length) return;
  e.preventDefault();
  showContextMenu(items, e.pageX, e.pageY);
});

// Ctrl+C / the Edit menu go through the same narrowing as the context menu's Copy.
document.addEventListener('copy', (e) => {
  if (isTextField(document.activeElement)) return;
  if (typeof diffSelectionText !== 'function') return;
  const text = diffSelectionText(window.getSelection());
  if (text == null) return;
  e.clipboardData.setData('text/plain', text);
  e.preventDefault();
});

// ============================================

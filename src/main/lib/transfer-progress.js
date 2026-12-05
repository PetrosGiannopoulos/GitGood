// How far along a push/pull/fetch is and how long is left (pure half; the process and
// filesystem half is the transfer section of main.js).
//
// Neither git nor git-lfs ever says how much there is to move. Git prints a percentage of
// *objects* — 80% of them can be 1% of the bytes — and git-lfs prints nothing at all when its
// output is not a terminal. So the totals are worked out from the commits (a "plan"), the
// progress is measured in bytes, and the time left is what remains at the speed seen so far.

// What moving one item costs on top of its bytes, expressed in bytes: an LFS object is its
// own HTTP request, so 5000 tiny files are far slower than one file of the same total size.
// An object inside a pack costs next to nothing.
const FILE_COST = { lfs: 64 * 1024, pack: 256 };

const MIN_MEASURE_MS = 1500;    // below this a rate is noise
const WINDOW_MS = 20000;        // "recent" speed
const SAMPLE_MS = 250;

const UNITS = { bytes: 1, B: 1, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };

// One line of git's own progress:
//   "Writing objects:  85% (34/40), 5.38 MiB | 970.00 KiB/s"
//   "remote: Counting objects:  51% (21/41)        "
function parseProgressLine(line) {
  const m = /^(remote: )?([A-Z][A-Za-z ]+?):\s+(\d+)% \((\d+)\/(\d+)\)(?:, ([\d.]+) (bytes|[KMGT]iB))?/.exec(String(line));
  if (!m) return null;
  return {
    remote: !!m[1],
    stage: m[2].toLowerCase().split(' ')[0],
    pct: Number(m[3]),
    done: Number(m[4]),
    total: Number(m[5]),
    bytes: m[6] ? Math.round(parseFloat(m[6]) * UNITS[m[7]]) : null
  };
}

// One line of a GIT_LFS_PROGRESS file: "upload 3/24 524288/5000000 Assets/big 3.bin"
function parseLfsProgressLine(line) {
  const m = /^(\w+) (\d+)\/(\d+) (\d+)\/(\d+) (.+)$/.exec(String(line));
  if (!m) return null;
  return { op: m[1], index: Number(m[2]), count: Number(m[3]), bytes: Number(m[4]), size: Number(m[5]), name: m[6] };
}

// Splits a stream into lines, keeping the unfinished tail for the next chunk. Git ends its
// progress lines with \r, so a chunk boundary can fall anywhere inside one.
function lineSplitter(onLine) {
  let tail = '';
  return (chunk) => {
    const parts = (tail + String(chunk)).split(/[\r\n]+/);
    tail = parts.pop();
    for (const p of parts) if (p) onLine(p);
  };
}

// The LFS pointers in the output of `cat-file --batch` (a Buffer: the sizes are in bytes).
// Returns unique [{ oid, size }].
function parsePointerBatch(buf) {
  const out = new Map();
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(10, i);
    if (nl < 0) break;
    const head = buf.toString('latin1', i, nl).split(' ');
    i = nl + 1;
    if (head.length !== 3 || !/^\d+$/.test(head[2])) continue;     // "<oid> missing" has no body
    const size = Number(head[2]);
    const body = buf.toString('utf8', i, i + size);
    i += size + 1;
    if (!body.startsWith('version https://git-lfs.github.com/spec/')) continue;
    const oid = /^oid sha256:([0-9a-f]{64})$/m.exec(body);
    const bytes = /^size (\d+)$/m.exec(body);
    if (oid && bytes) out.set(oid[1], { oid: oid[1], size: Number(bytes[1]) });
  }
  return [...out.values()];
}

// `cat-file --batch-check='%(objectname) %(objecttype) %(objectsize) %(objectsize:disk)'`:
// how many objects, their size as stored, and the blobs small enough to be LFS pointers.
function parseObjectSizes(text) {
  let objects = 0, bytes = 0;
  const small = [];
  for (const line of String(text).split('\n')) {
    const [oid, type, size, disk] = line.split(' ');
    if (!disk) continue;                                            // "<oid> missing"
    objects++;
    bytes += Number(disk) || 0;
    if (type === 'blob' && isPointerSize(Number(size))) small.push(oid);
  }
  return { objects, bytes, small };
}

// A pointer is ~125-140 bytes (more with extensions); git-lfs itself never reads past 1024.
function isPointerSize(n) { return n >= 100 && n <= 1024; }

// The new side of every added/changed file in `diff-tree -r --raw -z` output.
function parseRawDiffBlobs(text) {
  const out = [];
  const parts = String(text).split('\0');
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const m = /^:\d{6} (100644|100755) [0-9a-f]+ ([0-9a-f]+) [AMT]/.exec(parts[i]);
    if (m) out.push(m[2]);
  }
  return out;
}

// The commit `git pull` is about to merge, out of FETCH_HEAD, or null while the fetch is
// still running (it truncates the file first and writes it at the end).
function fetchHeadCommit(text) {
  for (const line of String(text).split('\n')) {
    const [sha, flag] = line.split('\t');
    if (/^[0-9a-f]{40,64}$/.test(sha) && flag === '') return sha;
  }
  return null;
}

// One measured phase: an amount of work, and the speed it is being done at.
function createPhase(name) {
  const cost = FILE_COST[name] || 0;
  const p = { name, files: 0, bytes: 0, totalFiles: 0, totalBytes: 0, known: false, finished: false };
  let samples = [];     // { t, w }, the first one kept as the start of the phase
  const work = (files, bytes) => p.totalBytes > 0 ? bytes + files * cost : files;
  p.done = () => Math.min(work(p.files, p.bytes), p.total());
  p.total = () => work(p.totalFiles, p.totalBytes);
  p.left = () => p.finished ? 0 : Math.max(0, p.total() - p.done());
  p.plan = (files, bytes) => {
    p.totalFiles = files; p.totalBytes = bytes; p.known = true;
    samples = [];       // the unit of work may just have changed
  };
  p.sample = (t) => {
    const w = p.done();
    if (!samples.length) { if (w > 0) samples.push({ t, w }); return; }
    // A fast transfer reports far more often than the estimate needs: the newest sample is
    // moved forward until it is a quarter second past the one before it.
    const n = samples.length;
    if (n >= 2 && t - samples[n - 2].t < SAMPLE_MS) samples[n - 1] = { t, w };
    else samples.push({ t, w });
    // Thin out: the start of the phase, and the recent window.
    while (samples.length > 2 && samples[1].t < t - WINDOW_MS) samples.splice(1, 1);
  };
  // A new transfer of the same kind (`fetch --all` receives one pack per remote).
  p.restart = () => { p.files = p.bytes = 0; p.finished = false; samples = []; };
  // Work per ms: the overall average pulled toward the recent speed, so one slow file does
  // not double the estimate and a connection that changed speed is still noticed.
  p.rate = () => {
    const first = samples[0], last = samples[samples.length - 1];
    if (!first || last.t - first.t < MIN_MEASURE_MS || last.w <= first.w) return 0;
    const avg = (last.w - first.w) / (last.t - first.t);
    const from = samples.length > 2 ? samples[1] : first;
    const recent = last.t - from.t >= MIN_MEASURE_MS ? (last.w - from.w) / (last.t - from.t) : avg;
    return recent > 0 ? 0.6 * recent + 0.4 * avg : avg;
  };
  return p;
}

// The whole operation. `now` is passed in everywhere, so the tests own the clock.
//   push:            lfs upload, then pack
//   pull/fetch:      pack (no total size exists), then — pull only — lfs download
//   lfs-push/pull:   lfs alone
//   checkout:        files written ("Updating files"), with the LFS downloads git-lfs
//                    delayed running beside them; "Filtering content" waits for the last
function createTransfer(kind, startedAt) {
  const lfs = createPhase('lfs');
  const pack = createPhase('pack');
  const files = createPhase('files');
  const pushing = kind === 'push' || kind === 'lfs-push';
  let stage = '';             // what to call the current moment, for the bar's label
  let stagePct = null;        // git's own percentage for it
  let planned = false;
  let shownEta = null, shownAt = 0, shownFor = '', lastPct = 0;
  const uploads = new Map();  // name → bytes sent
  let upBytes = 0, upFiles = 0;

  const t = {
    lfs, pack, files,

    // What will be moved. Any part may be absent (unknown).
    setPlan(plan) {
      if (plan.lfs) lfs.plan(plan.lfs.files, plan.lfs.bytes);
      if (plan.pack) pack.plan(plan.pack.objects, plan.pack.bytes);
      planned = true;
    },

    onGitLine(line, now) {
      const p = parseProgressLine(line);
      if (!p) return;
      stage = p.stage;
      stagePct = p.pct;
      if (!p.remote && (p.stage === 'writing' || p.stage === 'receiving')) {
        // git-lfs uploads in the pre-push hook, before the pack: nothing of it is left.
        if (p.stage === 'writing') lfs.finished = true;
        if (p.done < pack.files || (p.stage === 'receiving' && pack.known && pack.totalFiles !== p.total)) pack.restart();
        if (p.bytes != null) pack.bytes = Math.max(pack.bytes, p.bytes);
        pack.files = p.done;
        // Receiving has no size to plan from; count objects, as git does.
        if (pack.totalFiles !== p.total) pack.totalFiles = p.total;
        if (p.stage === 'receiving') pack.totalBytes = 0;
        pack.known = true;
        if (p.done >= p.total) pack.finished = true;
        pack.sample(now);
      } else if (p.stage === 'filtering' && p.done >= p.total) {
        lfs.finished = true;
      } else if (p.stage === 'updating') {
        // A count, not bytes: git says nothing about sizes while it writes the tree.
        if (p.done < files.files) files.restart();
        files.files = p.done;
        files.totalFiles = p.total;
        files.known = true;
        if (p.done >= p.total) files.finished = true;
        files.sample(now);
      }
    },

    onLfsUploadLine(line, now) {
      const p = parseLfsProgressLine(line);
      if (!p || p.op !== 'upload') return;
      stage = 'lfs';
      stagePct = null;
      // One line per 32 KB of every file, so the totals are kept running, not re-added.
      const was = uploads.get(p.name) || 0;
      if (p.bytes > was || !uploads.has(p.name)) {
        if (p.bytes >= p.size && (was < p.size || !uploads.has(p.name))) upFiles++;
        upBytes += p.bytes - was;
        uploads.set(p.name, p.bytes);
      }
      t.onLfsState(upFiles, upBytes, now);
    },

    // Absolute state of the LFS phase (downloads are measured in the local store).
    onLfsState(files, bytes, now) {
      lfs.files = files;
      lfs.bytes = bytes;
      if (lfs.known && lfs.totalFiles > 0 && files >= lfs.totalFiles) lfs.finished = true;
      lfs.sample(now);
    },

    // LFS bytes are being downloaded right now, so that is what the bar should be called.
    setStage(s) { stage = s; stagePct = null; },

    snapshot(now) {
      const elapsedMs = Math.max(0, now - startedAt);
      const lfsActive = !lfs.finished && lfs.known && lfs.totalFiles > 0;
      // LFS goes before the pack on the way out and after it on the way in.
      const receiving = !pushing && pack.known && !pack.finished;
      let phase = lfsActive && !receiving ? lfs : pack;

      // Time left, phase by phase. A phase not started yet borrows the other one's speed —
      // same connection — which only makes sense while both count bytes.
      let eta = null, partial = false;
      const lr = lfs.rate(), pr = pack.rate();
      const both = lfs.totalBytes > 0 && pack.totalBytes > 0;
      if (kind === 'checkout') {
        // The two run side by side, so the operation ends with the slower of them. Until a
        // download has been measured the files' time is all there is, and it says so.
        const fr = files.rate();
        const filesEta = files.known && !files.finished && fr ? files.left() / fr : null;
        if (lfsActive) {
          phase = files.known && !files.finished && !lfs.bytes ? files : lfs;
          if (lr) eta = Math.max(lfs.left() / lr, filesEta || 0);
          else if (filesEta != null) { eta = filesEta; partial = true; }
        } else {
          phase = files;
          eta = filesEta;
        }
      } else if (phase === lfs) {
        if (lr) eta = lfs.left() / lr;
        if (eta != null && pushing && pack.known && !pack.finished) {
          if (pr || both) eta += pack.left() / (pr || lr); else partial = true;
        }
      } else if (pack.known && !pack.finished) {
        if (pr) eta = pack.left() / pr;
        if (kind === 'pull' && !planned) partial = true;   // assets not counted yet
      }
      // Count down between measurements instead of jumping with each one. A new phase starts
      // over: what was left of the last one says nothing about this one.
      if (eta == null) shownEta = null;
      else if (shownEta == null || shownFor !== phase.name) shownEta = eta;
      else shownEta = 0.7 * Math.max(0, shownEta - (now - shownAt)) + 0.3 * eta;
      shownAt = now;
      shownFor = phase.name;

      // One bar for the whole operation when all of it was measured; git's own percentage of
      // the current stage otherwise.
      let pct = null;
      if (kind === 'push' && planned && pack.totalBytes > 0) {
        const total = lfs.total() + pack.total();
        const done = (lfs.finished ? lfs.total() : lfs.done()) + (pack.finished ? pack.total() : pack.done());
        pct = lastPct = Math.max(lastPct, Math.floor(100 * done / total));
      } else if (phase === lfs && lfs.total() > 0) pct = Math.floor(100 * lfs.done() / lfs.total());
      else if (stagePct != null) pct = stagePct;

      const rate = phase.totalBytes > 0 ? phase.rate() * 1000 : 0;
      return {
        stage, pct, elapsedMs, etaMs: shownEta, partial,
        unit: phase === pack ? 'objects' : 'files',
        files: phase.files, totalFiles: phase.totalFiles,
        bytes: phase.bytes, totalBytes: phase.totalBytes,
        bytesPerSec: rate,
        measured: phase.known && !phase.finished && phase.totalFiles > 0
      };
    }
  };
  return t;
}

function formatDuration(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${s % 60}s`;
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

function formatBytes(n) {
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = Math.max(0, n);
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${i === 0 ? Math.round(v) : v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
}

// An estimate is not worth more digits than it has: 5 s steps, 30 s steps past ten minutes.
function formatEta(ms) {
  const s = ms / 1000;
  if (s < 3) return 'a few seconds left';
  const step = s < 10 ? 1 : s < 600 ? 5 : 30;
  return `~${formatDuration(Math.ceil(s / step) * step * 1000)} left`;
}

// The line beside the bar and its tooltip. Most important first: a narrow window cuts the end.
function describeTransfer(s) {
  const parts = [], tip = [];
  if (s.etaMs != null) parts.push(formatEta(s.etaMs) + (s.partial ? '*' : ''));
  if (s.measured) {
    parts.push(`${Math.min(s.files, s.totalFiles)}/${s.totalFiles} ${s.unit}`);
    if (s.totalBytes > 0) parts.push(`${formatBytes(Math.min(s.bytes, s.totalBytes))} of ${formatBytes(s.totalBytes)}`);
    else if (s.bytes > 0) parts.push(formatBytes(s.bytes));
  }
  parts.push(`${formatDuration(s.elapsedMs)} elapsed`);
  if (s.bytesPerSec > 0) tip.push(`${formatBytes(s.bytesPerSec)}/s`);
  if (s.etaMs != null) tip.push(`Estimated from what is left to ${s.what || 'transfer'} and the speed so far.`);
  if (s.partial) tip.push('* This step only — how much comes after it is not known yet.');
  return { text: parts.join(' · '), title: [parts.join(' · '), ...tip].join('\n') };
}

module.exports = {
  parseProgressLine, parseLfsProgressLine, lineSplitter, parsePointerBatch, parseObjectSizes,
  isPointerSize, parseRawDiffBlobs, fetchHeadCommit, createTransfer, formatDuration, formatBytes,
  formatEta, describeTransfer
};

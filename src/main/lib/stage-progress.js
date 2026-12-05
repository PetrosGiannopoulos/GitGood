// How far along a large `git add` is and how long is left (pure half; the process half is
// addWithProgress in main.js). No Electron and no app state.
//
// `git add` prints no progress at all, with or without a terminal. So a large one is run in
// pieces, sized by work, and progress is the pieces finished — plus, inside a piece, how much
// git-lfs's clean filter has copied into <lfs>/tmp, which it writes as it hashes. That second
// part is what keeps one 2 GB asset from sitting at 0% until it is done.
const { PATHSPEC_BUDGET } = require('./pathspec');

// What one file costs on top of its bytes: opening it, a loose object written for it, and
// on Windows a virus scan of that new file. 5000 small files are not 5000 × nothing.
const FILE_COST = 64 * 1024;
// Below this the whole add is quick: one command (per command line), no pieces, no estimate.
const SMALL_WORK = 32 * 1024 * 1024;
// The first piece, before any speed is known; after it, pieces aim at this long. Each piece
// is a new git process that reads and writes the whole index, so they must not be tiny.
const FIRST_CHUNK_WORK = 32 * 1024 * 1024;
const CHUNK_TARGET_MS = 2500;
const MIN_MEASURE_MS = 500;

const workOf = (files, bytes) => bytes + files * FILE_COST;

// items: [{ path, size }]. Whether it is worth showing progress for at all.
function isSmallAdd(items) {
  return workOf(items.length, items.reduce((n, i) => n + i.size, 0)) < SMALL_WORK;
}

// The next piece starting at `from`: until `maxWork` is reached or the paths would no longer
// fit one command line (see pathspec.js). Always at least one item.
function nextChunk(items, from, maxWork, budget = PATHSPEC_BUDGET) {
  let end = from, files = 0, bytes = 0, chars = 0;
  while (end < items.length) {
    const it = items[end];
    const cost = String(it.path).length + 3;
    if (files && (chars + cost > budget || workOf(files + 1, bytes + it.size) > maxWork)) break;
    files++; bytes += it.size; chars += cost; end++;
  }
  return { end, files, bytes };
}

// `now` is passed in everywhere, so the tests own the clock.
function createStageProgress(totalFiles, totalBytes, startedAt) {
  const total = workOf(totalFiles, totalBytes);
  let doneFiles = 0, doneBytes = 0;     // pieces finished
  let pieceBytes = 0, inPiece = 0;      // the running piece: its size, and how much is measured
  let work = 0, workAt = startedAt;     // the last time the work done moved

  const moved = (now) => {
    const w = Math.min(total, workOf(doneFiles, doneBytes) + inPiece);
    if (w > work) { work = w; workAt = now; }
  };

  const p = {
    // Work per ms over the whole add: per-piece costs are part of the speed, so they are in it.
    rate() {
      const ms = workAt - startedAt;
      return ms >= MIN_MEASURE_MS && work > 0 ? work / ms : 0;
    },
    // How much the next piece should hold.
    chunkBudget() {
      const r = p.rate();
      return r ? Math.max(FILE_COST, r * CHUNK_TARGET_MS) : FIRST_CHUNK_WORK;
    },
    startPiece(bytes) { pieceBytes = bytes; inPiece = 0; },
    // Bytes the clean filter has written for this piece so far; never goes back.
    inPiece(bytes, now) {
      inPiece = Math.max(inPiece, Math.min(bytes, pieceBytes));
      moved(now);
    },
    finishPiece(files, bytes, now) {
      doneFiles += files; doneBytes += bytes;
      pieceBytes = 0; inPiece = 0;
      moved(now);
    },
    snapshot(now) {
      const r = p.rate();
      // Counted down from the last measurement, so it moves between pieces as well.
      const etaMs = r ? Math.max(0, (total - work) / r - (now - workAt)) : null;
      const elapsedMs = Math.max(0, now - startedAt);
      const bytes = Math.min(totalBytes, doneBytes + inPiece);
      return {
        stage: '', pct: total ? Math.floor(100 * work / total) : null,
        elapsedMs, etaMs: work >= total ? null : etaMs, partial: false,
        unit: 'files', files: doneFiles, totalFiles, bytes, totalBytes,
        bytesPerSec: elapsedMs >= MIN_MEASURE_MS ? bytes / elapsedMs * 1000 : 0,
        measured: totalFiles > 0, what: 'stage'
      };
    }
  };
  return p;
}

// git-lfs's clean filter copies each file into <lfs>/tmp under a random name while hashing it,
// then moves it into the store. `seen` (name → largest size seen) is kept across polls for
// one piece, so a file already moved away still counts what it had reached. `entries` are
// { name, size, mtimeMs } of the directory now; anything older than the piece is a leftover.
function lfsTmpBytes(seen, entries, pieceStartedAt) {
  for (const e of entries) {
    if (e.mtimeMs < pieceStartedAt - 1000) continue;
    seen.set(e.name, Math.max(seen.get(e.name) || 0, e.size));
  }
  let n = 0;
  for (const v of seen.values()) n += v;
  return n;
}

module.exports = {
  FILE_COST, SMALL_WORK, FIRST_CHUNK_WORK, CHUNK_TARGET_MS,
  workOf, isSmallAdd, nextChunk, createStageProgress, lfsTmpBytes
};

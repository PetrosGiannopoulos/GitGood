const { test } = require('node:test');
const assert = require('node:assert');
const S = require('../src/main/lib/stage-progress');
const { describeTransfer } = require('../src/main/lib/transfer-progress');

const MB = 1024 * 1024;
const files = (n, size, prefix = 'Assets/f') => Array.from({ length: n }, (_, i) => ({ path: `${prefix}${i}.bin`, size }));

test('a quick add is left alone: no pieces, no estimate', () => {
  assert.equal(S.isSmallAdd(files(10, 1000)), true);
  assert.equal(S.isSmallAdd(files(1, 200 * MB)), false);      // one big asset is worth a bar
  assert.equal(S.isSmallAdd(files(2000, 100)), false);        // and so are many small files
});

test('pieces: sized by work, never past the command line, never empty', () => {
  const items = files(10, 10 * MB);
  assert.deepEqual(S.nextChunk(items, 0, 32 * MB), { end: 3, files: 3, bytes: 30 * MB });
  // One file larger than the whole budget still goes, alone.
  assert.deepEqual(S.nextChunk(files(3, 500 * MB), 1, 32 * MB), { end: 2, files: 1, bytes: 500 * MB });
  // Long Unity paths: the command-line budget wins over a generous work budget.
  const long = files(500, 10, 'Assets/' + 'Deep/'.repeat(38) + 'f');
  const c = S.nextChunk(long, 0, 1e15);
  assert.ok(c.files > 1 && c.files < 500, String(c.files));
  assert.ok(long.slice(0, c.end).reduce((n, i) => n + i.path.length + 3, 0) <= 24000);
  assert.equal(S.nextChunk(items, 10, 32 * MB).files, 0);     // nothing left
});

test('the next piece aims at a few seconds once the speed is known', () => {
  const p = S.createStageProgress(10, 1000 * MB, 0);
  assert.equal(p.chunkBudget(), S.FIRST_CHUNK_WORK);
  p.startPiece(100 * MB);
  p.finishPiece(1, 100 * MB, 1000);                           // ~100 MB/s
  const b = p.chunkBudget();
  const expect = S.workOf(1, 100 * MB) / 1000 * S.CHUNK_TARGET_MS;
  assert.ok(Math.abs(b - expect) < 1, String(b));
});

test('time left counts down between pieces, and the clean filter moves it inside one', () => {
  const p = S.createStageProgress(2, 200 * MB, 0);
  assert.equal(p.snapshot(400).etaMs, null);                  // nothing measured yet
  p.startPiece(100 * MB);
  p.inPiece(50 * MB, 1000);                                   // half of the first file, 1 s in
  let s = p.snapshot(1000);
  assert.ok(s.pct > 20 && s.pct < 30, String(s.pct));
  const eta = s.etaMs;
  assert.ok(eta > 2500 && eta < 3500, String(eta));
  assert.ok(Math.abs(p.snapshot(1500).etaMs - (eta - 500)) < 1);   // counting down
  p.inPiece(20 * MB, 1600);                                   // a smaller reading never goes back
  assert.equal(p.snapshot(1600).bytes, 50 * MB);
  p.inPiece(500 * MB, 1800);                                  // and never past the piece
  assert.equal(p.snapshot(1800).bytes, 100 * MB);
  p.finishPiece(1, 100 * MB, 2000);
  p.startPiece(100 * MB);
  p.finishPiece(1, 100 * MB, 4000);
  s = p.snapshot(4000);
  assert.equal(s.pct, 100);
  assert.equal(s.etaMs, null);
});

test('the line beside the bar says files and size, and what the estimate is of', () => {
  const p = S.createStageProgress(120, 300 * MB, 0);
  p.startPiece(30 * MB);
  p.finishPiece(12, 30 * MB, 2000);
  const d = describeTransfer(p.snapshot(2000));
  assert.match(d.text, /left · 12\/120 files · 30 MB of 300 MB · 2s elapsed$/);
  assert.match(d.title, /left to stage/);
});

test('LFS tmp: a file moved into the store keeps what it reached; leftovers are ignored', () => {
  const seen = new Map();
  assert.equal(S.lfsTmpBytes(seen, [
    { name: '111', size: 4 * MB, mtimeMs: 10000 },
    { name: 'old', size: 900 * MB, mtimeMs: 1000 }             // from a crashed add long ago
  ], 9500), 4 * MB);
  // 111 finished and was renamed away; 222 is being written now.
  assert.equal(S.lfsTmpBytes(seen, [{ name: '222', size: 1 * MB, mtimeMs: 11000 }], 9500), 5 * MB);
});

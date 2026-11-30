const { test } = require('node:test');
const assert = require('node:assert');
const T = require('../src/main/lib/transfer-progress');

test('git progress lines, with and without a size', () => {
  assert.deepEqual(T.parseProgressLine('Writing objects:  85% (34/40), 5.38 MiB | 970.00 KiB/s'),
    { remote: false, stage: 'writing', pct: 85, done: 34, total: 40, bytes: Math.round(5.38 * 1024 * 1024) });
  assert.deepEqual(T.parseProgressLine('remote: Counting objects:  51% (21/41)        '),
    { remote: true, stage: 'counting', pct: 51, done: 21, total: 41, bytes: null });
  assert.equal(T.parseProgressLine('Filtering content: 100% (24/24), 19.45 MiB | 2.43 MiB/s, done.').stage, 'filtering');
  assert.equal(T.parseProgressLine('   115a772..58da10f  main -> main'), null);
  assert.equal(T.parseProgressLine('Enumerating objects: 41, done.'), null);
});

test('GIT_LFS_PROGRESS lines: a name with spaces', () => {
  assert.deepEqual(T.parseLfsProgressLine('upload 3/24 524288/5000000 Assets/big 3.bin'),
    { op: 'upload', index: 3, count: 24, bytes: 524288, size: 5000000, name: 'Assets/big 3.bin' });
  assert.equal(T.parseLfsProgressLine('upload 3/24 5242'), null);
});

test('lines split across chunks, on \\r as well as \\n', () => {
  const got = [];
  const feed = T.lineSplitter(l => got.push(l));
  feed('Writing objects:  8'); feed('5% (34/40)\rWriting'); feed(' objects: 100% (40/40)\n');
  assert.deepEqual(got, ['Writing objects:  85% (34/40)', 'Writing objects: 100% (40/40)']);
});

test('LFS pointers out of cat-file --batch: sizes are bytes, other blobs are skipped', () => {
  const oid = 'a'.repeat(64);
  const ptr = `version https://git-lfs.github.com/spec/v1\noid sha256:${oid}\nsize 5000000\n`;
  const other = 'αβγ not a pointer\n';
  const rec = (b) => Buffer.concat([Buffer.from(`${'1'.repeat(40)} blob ${Buffer.byteLength(b)}\n`), Buffer.from(b), Buffer.from('\n')]);
  const buf = Buffer.concat([rec(other), Buffer.from('2'.repeat(40) + ' missing\n'), rec(ptr), rec(ptr)]);
  assert.deepEqual(T.parsePointerBatch(buf), [{ oid, size: 5000000 }]);
});

test('object sizes: totals as stored on disk, small blobs as pointer candidates', () => {
  const r = T.parseObjectSizes('aa commit 250 180\nbb blob 130 90\ncc blob 900000 880000\ndd missing\n');
  assert.deepEqual(r, { objects: 3, bytes: 880270, small: ['bb'] });
});

test('raw diff: new side of added and changed files only, no deletions or submodules', () => {
  const z = '0'.repeat(40), n = (c) => c.repeat(40);
  const raw = [`:000000 100644 ${z} ${n('a')} A`, 'a b.bin', `:100644 100755 ${n('1')} ${n('b')} M`, 'b',
    `:100644 000000 ${n('2')} ${z} D`, 'gone', `:160000 160000 ${n('3')} ${n('4')} M`, 'sub', ''].join('\0');
  assert.deepEqual(T.parseRawDiffBlobs(raw), [n('a'), n('b')]);
});

test('FETCH_HEAD: the merge line, not the not-for-merge ones; null while still empty', () => {
  const a = 'a'.repeat(40), b = 'b'.repeat(40);
  assert.equal(T.fetchHeadCommit(''), null);
  assert.equal(T.fetchHeadCommit(`${a}\tnot-for-merge\tbranch 'x' of y\n${b}\t\tbranch 'main' of y\n`), b);
  assert.equal(T.fetchHeadCommit(`${a}\tnot-for-merge\tbranch 'x' of y\n`), null);
});

// 40 MB of LFS at 2 MB/s, then a 10 MB pack: the estimate covers both.
test('push: time left covers the LFS upload and the pack after it', () => {
  const MB = 1e6, t = T.createTransfer('push', 0);
  t.setPlan({ lfs: { files: 4, bytes: 40 * MB }, pack: { objects: 20, bytes: 10 * MB } });
  let s;
  for (let sec = 1; sec <= 10; sec++) {
    t.onLfsUploadLine(`upload ${1 + Math.floor(sec / 5.01)}/4 ${(sec <= 5 ? sec : sec - 5) * 2 * MB}/${10 * MB} f${sec <= 5 ? 1 : 2}.bin`, sec * 1000);
    s = t.snapshot(sec * 1000);
  }
  assert.equal(s.files, 2);
  assert.equal(s.unit, 'files');
  assert.ok(s.etaMs > 14000 && s.etaMs < 18000, `30 MB left at 2 MB/s is 15 s, got ${s.etaMs}`);
  assert.ok(s.pct >= 38 && s.pct <= 42, `20 of 50 MB, got ${s.pct}`);
  assert.equal(s.partial, false);

  t.onGitLine('Counting objects: 100% (20/20), done.', 20500);
  assert.ok(t.snapshot(20500).pct >= 38, 'a later stage never moves the overall bar back');
  t.onGitLine('Writing objects:  50% (10/20), 4.77 MiB | 2.00 MiB/s', 23000);
  s = t.snapshot(23000);
  assert.equal(s.unit, 'objects');
  assert.ok(s.pct >= 88 && s.pct <= 92, `45 of 50 MB, got ${s.pct}`);
});

test('many small files are slower than their bytes say', () => {
  // Same bytes left, same byte rate so far; one has 1000 requests to go, the other one.
  const run = (filesLeft) => {
    const t = T.createTransfer('lfs-push', 0);
    t.setPlan({ lfs: { files: 1 + filesLeft, bytes: 20e6 } });
    let s;
    for (let i = 1; i <= 5; i++) { t.onLfsState(i === 5 ? 1 : 0, i * 2e6, i * 1000); s = t.snapshot(i * 1000); }
    return s.etaMs;
  };
  assert.ok(run(1000) > run(1) * 3);
});

test('no estimate before there is something to measure', () => {
  const t = T.createTransfer('push', 0);
  assert.equal(t.snapshot(5000).etaMs, null);
  t.setPlan({ lfs: { files: 4, bytes: 40e6 }, pack: { objects: 20, bytes: 1e6 } });
  t.onLfsState(0, 1e6, 6000);
  assert.equal(t.snapshot(6000).etaMs, null);
  assert.equal(T.describeTransfer(t.snapshot(6000)).text, '0/4 files · 977 KB of 38 MB · 6s elapsed');
});

test('a stall makes the estimate grow instead of freezing or dividing by zero', () => {
  const t = T.createTransfer('lfs-push', 0);
  t.setPlan({ lfs: { files: 1, bytes: 100e6 } });
  for (let i = 1; i <= 10; i++) { t.onLfsState(0, i * 1e6, i * 1000); t.snapshot(i * 1000); }
  const before = t.snapshot(10000).etaMs;
  for (let i = 11; i <= 60; i++) { t.onLfsState(0, 10e6, i * 1000); t.snapshot(i * 1000); }
  const after = t.snapshot(60000).etaMs;
  assert.ok(Number.isFinite(after) && after > before * 2, `${before} → ${after}`);
});

test('pull: receiving is marked partial until the assets are counted', () => {
  const t = T.createTransfer('pull', 0);
  for (let i = 1; i <= 4; i++) t.onGitLine(`Receiving objects:  ${i * 10}% (${i * 100}/1000), ${i}.00 MiB | 1.00 MiB/s`, i * 1000);
  let s = t.snapshot(4000);
  assert.equal(s.partial, true);
  assert.ok(s.etaMs > 5000 && s.etaMs < 7000, String(s.etaMs));
  assert.match(T.describeTransfer(s).text, /^~6s left\* · 400\/1000 objects · 4\.0 MB · 4s elapsed$/);

  t.onGitLine('Receiving objects: 100% (1000/1000), 10.00 MiB | 1.00 MiB/s, done.', 10000);
  t.setPlan({ lfs: { files: 2, bytes: 20e6 } });
  for (let i = 1; i <= 4; i++) t.onLfsState(0, i * 2e6, 10000 + i * 1000);
  s = t.snapshot(14000);
  assert.equal(s.unit, 'files');
  assert.equal(s.partial, false);
  assert.ok(s.etaMs > 5500 && s.etaMs < 7000, String(s.etaMs));
});

test('durations and estimates are not more precise than they deserve', () => {
  assert.equal(T.formatDuration(59400), '59s');
  assert.equal(T.formatDuration(134000), '2m 14s');
  assert.equal(T.formatDuration(3900000), '1h 5m');
  assert.equal(T.formatEta(1000), 'a few seconds left');
  assert.equal(T.formatEta(6200), '~7s left');
  assert.equal(T.formatEta(131000), '~2m 15s left');
});

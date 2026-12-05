// Watches one running push/pull/fetch and reports its progress and time left (the process
// and filesystem half; the arithmetic is transfer-progress.js). No Electron and no app state.
//
// Nothing here may affect the operation itself: every command it runs is read-only, runs
// beside the transfer, and may fail — the estimate is then simply less complete.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const tp = require('./transfer-progress');

const TICK_MS = 500;
const EMIT_MS = 1000;               // at least this often, so the elapsed time keeps moving
const MAX_PLAN_BLOBS = 300000;      // pointer candidates worth reading
const MAX_STAT_PER_TICK = 2000;     // LFS objects looked for in the store per tick

// kind: push | pull | fetch | lfs-push | lfs-pull | lfs-fetch | checkout
// opts: { cwd, kind, rev, remote, all, target (checkout), emit(snapshot + { text, title }) }
// Returns { onStderr(chunk), env (null or { GIT_LFS_PROGRESS }), begin(), stop() }.
function createTransferMonitor(opts) {
  const { cwd, kind, emit } = opts;
  const pushing = kind === 'push' || kind === 'lfs-push';
  const startedAt = Date.now();
  const transfer = tp.createTransfer(kind, startedAt);
  const children = new Set();
  let stopped = false, timer = null, ticking = false, lastEmit = 0, dirty = false;

  // ---- read-only git, killed with the operation

  function run(args, input) {
    return new Promise((resolve) => {
      if (stopped) return resolve(Buffer.alloc(0));
      const p = spawn('git', args, {
        cwd, windowsHide: true,
        // Never let counting objects download them (a partial clone), take a lock, or prompt.
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_NO_LAZY_FETCH: '1' }
      });
      const bufs = [];
      children.add(p);
      p.stdout.on('data', d => bufs.push(d));
      p.stderr.on('data', () => {});
      p.stdin.on('error', () => {});          // killed while still being written to
      p.on('error', () => { children.delete(p); resolve(Buffer.alloc(0)); });
      p.on('close', () => { children.delete(p); resolve(Buffer.concat(bufs)); });
      p.stdin.end(input || '');
    });
  }
  const text = async (args, input) => (await run(args, input)).toString('utf8').trim();

  let config = null;                          // [[key, value]] of what decides the plan
  async function readConfig() {
    const out = (await run(['config', '-z', '--get-regexp',
      '^(lfs\\.(storage|fetchinclude|fetchexclude)|filter\\.lfs\\.(smudge|process)|remote\\..*\\.promisor)$'])).toString('utf8');
    config = out.split('\0').filter(Boolean).map(e => {
      const nl = e.indexOf('\n');
      return nl < 0 ? [e, ''] : [e.slice(0, nl), e.slice(nl + 1)];
    });
  }
  const configHas = (re, valueRe) => config.some(([k, v]) => re.test(k) && (!valueRe || valueRe.test(v)));
  // Partial clone: listing objects would mean fetching them.
  const isPartialClone = () => configHas(/\.promisor$/, /^(true|1|yes|on)$/i);

  let lfsDir;                                 // <common git dir>/lfs, or lfs.storage
  async function lfsStore() {
    if (lfsDir === undefined) {
      const common = path.resolve(cwd, await text(['rev-parse', '--git-common-dir']));
      const set = config.find(([k]) => k === 'lfs.storage');
      lfsDir = set && set[1] ? path.resolve(common, set[1]) : path.join(common, 'lfs');
      if (!fs.existsSync(lfsDir)) lfsDir = null;
    }
    return lfsDir;
  }

  async function pointersIn(blobs) {
    if (!blobs.length || blobs.length > MAX_PLAN_BLOBS) return [];
    return tp.parsePointerBatch(await run(['cat-file', '--batch'], blobs.join('\n') + '\n'));
  }
  async function sizesOf(oids) {
    return tp.parseObjectSizes((await run(
      ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize) %(objectsize:disk)'], oids)).toString('latin1'));
  }
  const sum = (list) => list.reduce((n, p) => n + p.size, 0);

  // ---- push: the objects no remote-tracking ref can reach, and the LFS files among them

  async function planPush() {
    const rev = opts.rev || 'HEAD';
    if (opts.all || isPartialClone() || rev.startsWith('-')) return;
    let remote = opts.remote;
    if (!remote) {
      const branch = await text(['symbolic-ref', '-q', '--short', 'HEAD']);
      remote = branch && await text(['config', '--get', `branch.${branch}.remote`]);
    }
    const oids = await run(['rev-list', '--objects', '--no-object-names', rev, '--not', `--remotes=${remote || 'origin'}`, '--']);
    if (!oids.length || stopped) return;
    const sizes = await sizesOf(oids);
    const pointers = await lfsStore() ? await pointersIn(sizes.small) : [];
    if (stopped) return;
    transfer.setPlan({
      lfs: { files: pointers.length, bytes: sum(pointers) },
      pack: kind === 'push' ? { objects: sizes.objects, bytes: sizes.bytes } : undefined
    });
    dirty = true;
  }

  // Uploads: git-lfs appends a line per chunk to the file GIT_LFS_PROGRESS names. Nothing it
  // prints is any use — with no terminal it prints nothing.
  let progressFile = null, readFrom = 0;
  if (pushing) progressFile = path.join(os.tmpdir(), `gitgood-lfs-${process.pid}-${startedAt}-${Math.random().toString(36).slice(2)}.txt`);
  const feedUpload = tp.lineSplitter(line => { transfer.onLfsUploadLine(line, Date.now()); dirty = true; });
  async function tailUploads() {
    let fh;
    try { fh = await fs.promises.open(progressFile, 'r'); } catch (e) { return; }   // no LFS file yet
    try {
      const buf = Buffer.alloc(256 * 1024);
      for (;;) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, readFrom);
        if (!bytesRead || stopped) break;
        readFrom += bytesRead;
        feedUpload(buf.toString('latin1', 0, bytesRead));   // names are only keys; never split a character
      }
    } finally { await fh.close(); }
  }

  // ---- pull: what it is about to check out, known once FETCH_HEAD is written

  let headBefore = '', fetchHeadPath = '', pullPlanned = false;
  async function planPull() {
    let st, body;
    try {
      st = await fs.promises.stat(fetchHeadPath);
      if (st.mtimeMs < startedAt - 50) return;             // the previous fetch's
      body = await fs.promises.readFile(fetchHeadPath, 'utf8');
    } catch (e) { return; }
    const target = tp.fetchHeadCommit(body);
    if (!target) return;
    pullPlanned = true;
    const base = (await text(['merge-base', headBefore, target])).split('\n')[0];
    if (!base) return;
    await planChanged(base, target);
  }

  // The LFS files that moving the work tree from `base` to `target` writes.
  async function planChanged(base, target) {
    const raw = (await run(['diff-tree', '-r', '--raw', '-z', '--no-renames', base, target])).toString('utf8');
    const blobs = [...new Set(tp.parseRawDiffBlobs(raw))];
    const small = blobs.length ? (await sizesOf(blobs.join('\n') + '\n')).small : [];
    await planDownloads(await pointersIn(small));
  }

  // ---- checkout: the commit it is going to, read before it starts (HEAD moves after)

  let checkoutTarget = '';
  async function resolveCheckout() {
    const name = String(opts.target || '');
    if (!name || name.startsWith('-')) return;
    headBefore = (await text(['rev-parse', '--verify', '--quiet', 'HEAD'])).split('\n')[0];
    checkoutTarget = (await text(['rev-parse', '--verify', '--quiet', name + '^{commit}'])).split('\n')[0];
    if (!checkoutTarget) {
      // `git checkout foo` with only origin/foo creates foo from it; so does this guess, and
      // only when exactly one remote has that branch — as git requires.
      const tips = new Set((await text(['for-each-ref', '--format=%(objectname)', `refs/remotes/*/${name}`]))
        .split('\n').filter(Boolean));
      if (tips.size === 1) checkoutTarget = [...tips][0];
    }
  }

  // lfs pull / lfs fetch: every LFS file of the current commit that is not here yet.
  async function planCheckedOut() {
    if (opts.all) return;
    const out = (await run(['ls-tree', '-r', '-l', '-z', 'HEAD'])).toString('utf8');
    const small = [];
    for (const e of out.split('\0')) {
      const m = /^100(?:644|755) blob ([0-9a-f]+)\s+(\d+)\t/.exec(e);
      if (m && tp.isPointerSize(Number(m[2]))) small.push(m[1]);
    }
    await planDownloads(await pointersIn([...new Set(small)]));
  }

  // Downloads are measured where they land. git-lfs reports nothing for the files a checkout
  // asks for, and git's "Filtering content" only speaks once they are all down.
  const waiting = new Map();                  // oid → size, not in the store yet
  let gotFiles = 0, gotBytes = 0;
  const objectPath = (oid) => path.join(lfsDir, 'objects', oid.slice(0, 2), oid.slice(2, 4), oid);
  async function planDownloads(pointers) {
    if (stopped) return;
    const dir = await lfsStore();
    const expected = [];
    if (dir) {
      for (const p of pointers) {
        let st = null;
        try { st = await fs.promises.stat(objectPath(p.oid)); } catch (e) {}
        if (st && st.mtimeMs < startedAt - 2000) continue;      // had it before this started
        expected.push(p);
        if (st) { gotFiles++; gotBytes += p.size; } else waiting.set(p.oid, p.size);
      }
    }
    if (stopped) return;
    transfer.setPlan({ lfs: { files: expected.length, bytes: sum(expected) } });
    if (gotFiles) transfer.onLfsState(gotFiles, gotBytes, Date.now());
    dirty = true;
  }
  async function pollDownloads() {
    if (!waiting.size) return;
    // Half-downloaded files: <store>/incomplete/<oid>… (older git-lfs: tmp/).
    const partial = new Map();
    for (const sub of ['incomplete', 'tmp']) {
      let names = [];
      try { names = await fs.promises.readdir(path.join(lfsDir, sub)); } catch (e) { continue; }
      for (const n of names) {
        const oid = n.slice(0, 64);
        if (!waiting.has(oid)) continue;
        try {
          const st = await fs.promises.stat(path.join(lfsDir, sub, n));
          partial.set(oid, Math.max(partial.get(oid) || 0, Math.min(st.size, waiting.get(oid))));
        } catch (e) { /* finished between the two calls */ }
      }
    }
    let looked = 0;
    for (const [oid, size] of [...waiting]) {
      if (looked++ >= MAX_STAT_PER_TICK) break;
      let here = false;
      try { await fs.promises.access(objectPath(oid)); here = true; } catch (e) {}
      waiting.delete(oid);
      if (here) { gotFiles++; gotBytes += size; partial.delete(oid); }
      else waiting.set(oid, size);            // to the back, so each tick looks at others
    }
    let bytes = gotBytes;
    for (const n of partial.values()) bytes += n;
    if (bytes > 0) {
      transfer.onLfsState(gotFiles, bytes, Date.now());
      if (waiting.size) transfer.setStage('lfs');
    }
    dirty = true;
  }

  // ---- the clock

  async function tick() {
    if (ticking || stopped) return;
    ticking = true;
    try {
      if (pushing) await tailUploads();
      else {
        if (kind === 'pull' && config && !pullPlanned && fetchHeadPath) await planPull();
        await pollDownloads();
      }
    } catch (e) { /* the estimate is best effort */ }
    ticking = false;
    const now = Date.now();
    if (stopped || (!dirty && now - lastEmit < EMIT_MS)) return;
    dirty = false;
    lastEmit = now;
    const s = transfer.snapshot(now);
    emit({ ...s, ...tp.describeTransfer(s) });
  }

  return {
    env: progressFile ? { GIT_LFS_PROGRESS: progressFile } : null,
    onStderr: tp.lineSplitter(line => { transfer.onGitLine(line, Date.now()); dirty = true; }),

    // Awaited before the operation starts, so it only does what must be read first: where a
    // pull started from. Everything slow runs beside the operation.
    async begin() {
      if (kind === 'pull') {
        [headBefore, fetchHeadPath] = (await text(['rev-parse', 'HEAD', '--git-path', 'FETCH_HEAD'])).split('\n');
        fetchHeadPath = headBefore && fetchHeadPath ? path.resolve(cwd, fetchHeadPath) : '';
      } else if (kind === 'checkout') {
        await resolveCheckout();
      }
      timer = setInterval(tick, TICK_MS);
      (async () => {
        await readConfig();
        // Files git-lfs was told not to download are not coming; then there is no total.
        const smudges = kind === 'pull' || kind === 'checkout';
        const partialDownloads = process.env.GIT_LFS_SKIP_SMUDGE === '1' || configHas(/^lfs\.fetch(include|exclude)$/)
          || (smudges && (!configHas(/^filter\.lfs\./) || configHas(/^filter\.lfs\./, /--skip/)));
        if (!pushing && (partialDownloads || isPartialClone())) pullPlanned = true;
        else if (pushing) await planPush();
        else if (kind === 'lfs-pull' || kind === 'lfs-fetch') await planCheckedOut();
        else if (kind === 'checkout' && headBefore && checkoutTarget) await planChanged(headBefore, checkoutTarget);
      })().catch(() => {});
    },

    stop() {
      stopped = true;
      clearInterval(timer);
      for (const p of children) { try { p.kill(); } catch (e) {} }
      if (progressFile) fs.promises.unlink(progressFile).catch(() => {});
    }
  };
}

module.exports = { createTransferMonitor };

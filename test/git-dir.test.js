const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveGitDir, commonGitDir, externalGitWatches, operationInProgress, rebaseInProgress } = require('../src/main/lib/git-dir');

function scratch(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgood git-dir '));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}

// The three shapes of checkout, each with its real git directory.
const SHAPES = {
  repository: (root) => ({ repo: root, dir: path.join(root, '.git') }),
  'linked worktree': (root) => {
    const dir = path.join(root, 'main repo', '.git', 'worktrees', 'wt');
    const repo = path.join(root, 'wt');
    fs.mkdirSync(repo);
    fs.writeFileSync(path.join(repo, '.git'), 'gitdir: ' + dir.replace(/\\/g, '/') + '\n');
    return { repo, dir };
  },
  submodule: (root) => {
    const repo = path.join(root, 'libs', 'sub');
    fs.mkdirSync(repo, { recursive: true });
    fs.writeFileSync(path.join(repo, '.git'), 'gitdir: ../../.git/modules/libs/sub\r\n');
    return { repo, dir: path.join(root, '.git', 'modules', 'libs', 'sub') };
  }
};

for (const [name, make] of Object.entries(SHAPES)) {
  test(`${name}: every paused operation is found`, (t) => {
    const { repo, dir } = make(scratch(t));
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(resolveGitDir(repo), dir);
    assert.equal(operationInProgress(repo), null);
    for (const [file, op] of [['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert']]) {
      fs.writeFileSync(path.join(dir, file), 'x');
      assert.equal(operationInProgress(repo), op);
      assert.equal(rebaseInProgress(repo), false);
      fs.unlinkSync(path.join(dir, file));
    }
    for (const d of ['rebase-merge', 'rebase-apply']) {
      fs.mkdirSync(path.join(dir, d));
      assert.equal(operationInProgress(repo), 'rebase');
      assert.equal(rebaseInProgress(repo), true);
      fs.rmdirSync(path.join(dir, d));
    }
  });
}

test('an operation in the main repository is not the worktree\'s', (t) => {
  const { repo, dir } = SHAPES['linked worktree'](scratch(t));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '..', '..', 'MERGE_HEAD'), 'x');
  assert.equal(operationInProgress(repo), null);
});

test('the shared directory: a worktree\'s is the main repository\'s, others share with nobody', (t) => {
  const wt = SHAPES['linked worktree'](scratch(t));
  fs.mkdirSync(wt.dir, { recursive: true });
  fs.writeFileSync(path.join(wt.dir, 'commondir'), '../..\n');
  assert.equal(commonGitDir(wt.repo), path.resolve(wt.dir, '../..'));
  for (const s of ['repository', 'submodule']) {
    const { repo, dir } = SHAPES[s](scratch(t));
    fs.mkdirSync(dir, { recursive: true });
    assert.equal(commonGitDir(repo), dir);
  }
});

test('what is watched outside the working tree', (t) => {
  const plain = SHAPES.repository(scratch(t));
  fs.mkdirSync(plain.dir, { recursive: true });
  assert.deepEqual(externalGitWatches(plain.repo), []);

  const sub = SHAPES.submodule(scratch(t));
  fs.mkdirSync(sub.dir, { recursive: true });
  assert.deepEqual(externalGitWatches(sub.repo).map(w => w.dir), [sub.dir]);

  const wt = SHAPES['linked worktree'](scratch(t));
  fs.mkdirSync(wt.dir, { recursive: true });
  fs.writeFileSync(path.join(wt.dir, 'commondir'), '../..\n');
  const common = path.resolve(wt.dir, '../..');
  const [own, refs, top] = externalGitWatches(wt.repo);
  assert.deepEqual([own.dir, refs.dir, top.dir], [wt.dir, path.join(common, 'refs'), common]);
  assert.equal(own.toGitPath('rebase-merge\\done'), '.git/rebase-merge/done');
  assert.equal(refs.toGitPath('heads\\feature\\x'), '.git/refs/heads/feature/x');
  assert.equal(top.toGitPath('packed-refs'), '.git/packed-refs');
  // The main checkout's own HEAD and index are not this worktree's.
  assert.equal(top.toGitPath('HEAD'), null);
  assert.equal(top.toGitPath('index'), null);
  assert.equal(own.toGitPath(null), null);
});

test('no .git, or one that is not understood, means no operation', (t) => {
  const root = scratch(t);
  assert.equal(operationInProgress(root), null);
  fs.writeFileSync(path.join(root, '.git'), 'nonsense');
  assert.equal(operationInProgress(root), null);
});

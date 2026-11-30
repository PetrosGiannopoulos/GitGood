// Where a checkout's own git directory is, and what operation is paused in it.
//
// Never join '.git' to look inside it: in a linked worktree and in a submodule `.git` is a
// *file* ("gitdir: <path>"), so every existsSync below it says no and an unfinished merge
// reads as none. Read from disk rather than asked of git, because this runs on every refresh.
const fs = require('fs');
const path = require('path');

function resolveGitDir(repoPath) {
  const dotGit = path.join(repoPath, '.git');
  let st;
  try { st = fs.statSync(dotGit); } catch (e) { return dotGit; }
  if (st.isDirectory()) return dotGit;
  try {
    // Relative in a submodule, absolute in a worktree (either way round with newer git).
    const m = /^gitdir: ([^\r\n]+)/.exec(fs.readFileSync(dotGit, 'utf8'));
    if (m) return path.resolve(repoPath, m[1]);
  } catch (e) { /* unreadable: fall through */ }
  return dotGit;
}

// The repository's shared directory: objects, refs, config, LFS. A linked worktree's own git
// directory names it in a `commondir` file; everywhere else they are the same.
function commonGitDir(repoPath) {
  const dir = resolveGitDir(repoPath);
  try {
    const rel = fs.readFileSync(path.join(dir, 'commondir'), 'utf8').trim();
    if (rel) return path.resolve(dir, rel);
  } catch (e) { /* not a linked worktree */ }
  return dir;
}

// What to watch besides the working tree, when the git directory is not inside it:
// [{ dir, recursive, toGitPath(filename) → '.git/…' or null }]. The paths read as they would in
// an ordinary repository, so one rule decides which of them matter. In a shared directory only
// the refs are this worktree's business — HEAD and the index there are another checkout's —
// and watching all of it would mean every object written.
function externalGitWatches(repoPath) {
  const dir = resolveGitDir(repoPath);
  if (dir === path.join(repoPath, '.git')) return [];
  const slash = (name) => String(name || '').replace(/\\/g, '/');
  const under = (prefix) => (name) => name ? '.git/' + prefix + slash(name) : null;
  const common = commonGitDir(repoPath);
  const own = { dir, recursive: true, toGitPath: under('') };
  if (common === dir) return [own];
  return [own,
    { dir: path.join(common, 'refs'), recursive: true, toGitPath: under('refs/') },
    { dir: common, recursive: false, toGitPath: (name) => name === 'packed-refs' ? '.git/packed-refs' : null }];
}

function rebaseInProgress(repoPath) {
  const dir = resolveGitDir(repoPath);
  return fs.existsSync(path.join(dir, 'rebase-merge')) || fs.existsSync(path.join(dir, 'rebase-apply'));
}

// 'merge' | 'cherry-pick' | 'revert' | 'rebase' | null
function operationInProgress(repoPath) {
  const dir = resolveGitDir(repoPath);
  const has = (name) => fs.existsSync(path.join(dir, name));
  if (has('MERGE_HEAD')) return 'merge';
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (has('REVERT_HEAD')) return 'revert';
  return rebaseInProgress(repoPath) ? 'rebase' : null;
}

module.exports = { resolveGitDir, commonGitDir, externalGitWatches, operationInProgress, rebaseInProgress };

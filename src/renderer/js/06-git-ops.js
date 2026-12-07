// GIT OPERATIONS — Wrappers
// ============================================
// Every stage/unstage goes through here, so each shows in the progress bar from the press
// until the list has been redrawn. The status refresh is inside the operation on purpose: on
// a large repo it is half the wait, and a bar that ends before the file moves reads as a
// press that did nothing.
//
// They run one at a time: two `git add`s at once fail on index.lock. A press identical to
// the newest one still running is ignored — it is somebody making sure, and staging the same
// deletion twice is an error ("pathspec did not match any files").
let _indexOpTail = Promise.resolve();
let _indexOpLast = null;

async function runIndexOp({ label, command, key, run, done, clearSelection }) {
  const repo = state.repo;
  if (_indexOpLast && _indexOpLast.key === key && _indexOpLast.repo === repo) return;
  const me = _indexOpLast = { key, repo };
  const previous = _indexOpTail;
  let release;
  _indexOpTail = new Promise(resolve => { release = resolve; });
  let status = null;
  try {
    const r = await withLoading(label, async (step) => {
      step(label, command);
      await previous;
      // The main process holds one repository; a queued press must not land in another.
      if (state.repo !== repo) {
        return { ok: false, error: `${label} was cancelled: the repository was switched before it could start.` };
      }
      const result = await run();
      if (result && result.ok) {
        if (clearSelection) clearMultiSelection();
        if (state.repo === repo) status = await refreshStatus();
      }
      return result;
    }, { local: true });
    // withLoading ends on "Ready", which would hide a failed refresh.
    if (status && !status.ok) setStatus('Status failed: ' + status.error);
    handleResult(r, done);
  } finally {
    if (_indexOpLast === me) _indexOpLast = null;
    release();
  }
}

function indexOpOnFiles(verb, git, files, run, done) {
  const list = Array.isArray(files) ? files : [files];
  const n = list.length;
  return runIndexOp({
    label: n === 1 ? `${verb} file` : `${verb} ${n} files`,
    command: `${git} ${n === 1 ? list[0] : `(${n} files)`}`,
    key: [git, ...list].join('\0'),
    run: () => run(list),
    done,
    clearSelection: true
  });
}

function stageFiles(files, done) {
  return indexOpOnFiles('Staging', 'git add', files, list => gs.stage(list), done);
}

function unstageFiles(files, done) {
  return indexOpOnFiles('Unstaging', 'git reset HEAD --', files, list => gs.unstage(list), done);
}

async function discardFiles(files) {
  const list = Array.isArray(files) ? files : [files];
  if (!list.length) return;

  // Detect if any are untracked — for those, "discard" means delete from disk
  const untrackedPaths = new Set();
  state.unstagedFiles.forEach(f => {
    if (f.status === 'untracked' && list.includes(f.path)) untrackedPaths.add(f.path);
  });
  const hasUntracked = untrackedPaths.size > 0;
  const hasTracked = list.some(p => !untrackedPaths.has(p));

  let title, message;
  if (list.length === 1) {
    title = hasUntracked ? 'Delete Untracked File' : 'Discard Changes';
    message = hasUntracked
      ? `Permanently delete "${list[0]}" from disk? This cannot be undone.`
      : `Permanently discard changes to "${list[0]}"? This cannot be undone.`;
  } else {
    title = `Discard / Delete (${list.length} files)`;
    const preview = list.slice(0, 8).join('\n') + (list.length > 8 ? `\n…and ${list.length - 8} more` : '');
    if (hasUntracked && hasTracked) {
      message = `${untrackedPaths.size} untracked file(s) will be deleted from disk, and changes to ${list.length - untrackedPaths.size} tracked file(s) will be discarded. This cannot be undone.\n\n${preview}`;
    } else if (hasUntracked) {
      message = `${list.length} untracked files will be deleted from disk. This cannot be undone.\n\n${preview}`;
    } else {
      message = `Permanently discard changes to ${list.length} files? This cannot be undone.\n\n${preview}`;
    }
  }

  const confirmed = await modal.confirm({
    title,
    message,
    danger: true,
    confirmText: hasUntracked && !hasTracked ? 'Delete' : 'Discard'
  });
  if (!confirmed) return;
  const busyLabel = hasUntracked && !hasTracked
    ? (list.length === 1 ? 'Deleting file' : `Deleting ${list.length} files`)
    : (list.length === 1 ? 'Discarding changes' : `Discarding ${list.length} files`);
  const r = await withLoading(busyLabel, () => gs.discard(list));
  if (handleResult(r, list.length === 1 ? 'Done' : `Done — ${list.length} files`)) {
    clearMultiSelection();
    await refreshStatus();
  }
}

async function commitChanges() {
  const summary = $('#commit-summary').value.trim();
  const description = $('#commit-description').value.trim();
  const amend = isAmendMode();
  // What the "Sign this commit" tick says, or undefined when signing isn't set up at all —
  // in which case repo:commit passes no signing flag and git's own config decides.
  const sign = typeof commitSignChoice === 'function' ? commitSignChoice() : undefined;

  if (!summary) {
    showToast('Summary required', 'error');
    $('#commit-summary').focus();
    return;
  }

  const stagedCount = $$('#staged-files .file-item').length;
  // A normal commit needs something staged. An amend does not — rewording the previous
  // commit without touching its content is a perfectly ordinary thing to want.
  if (stagedCount === 0 && !amend) {
    showToast('Nothing staged. Stage changes first.', 'error');
    return;
  }

  if (amend) {
    await amendAndPublish({ summary, description, sign, stagedCount });
    return;
  }

  const r = await withLoading('Committing', () => gs.commit({ message: summary, description, sign }));
  if (handleResult(r, 'Deed inscribed')) {
    $('#commit-summary').value = '';
    $('#commit-description').value = '';
    await refreshAll();
  }
}

// ============================================
// AMEND → FORCE-PUSH → FETCH
// ============================================
// The Amend button rewrites HEAD, publishes it over the old one, and fetches, as one
// operation on the progress bar — which names each git command as it runs and stays up
// until the fetch is done.
//
// The force is a lease pinned to the remote tip checked *before* amending, never a bare
// --force or an unpinned --force-with-lease: the background fetch keeps moving the
// remote-tracking ref, so either of those would happily delete a teammate's commit that
// arrived a minute ago. A branch that is behind its upstream is not force-pushed at all —
// that is exactly the case where forcing deletes someone's work — and the user is asked
// first. A branch with no upstream is published with -u (nothing there to force over).

// What the push after the amend will be, decided before anything is rewritten.
async function amendPushPlan() {
  if (!(state.remotes || []).length) return { push: false, why: 'this repository has no remote' };
  const r = await gs.upstreamInfo();
  if (!r.ok) return { push: false, why: r.error || 'the upstream could not be read' };
  const u = r.data;
  if (u.detached) return { push: false, why: 'HEAD is detached, so there is no branch to push' };
  if (u.none) {
    const remote = preferredRemote();
    if (!remote) return { push: false, why: 'there is no remote to push to' };
    return { push: true, setUpstream: true, remote, branch: u.branch, command: `git push -u ${remote} ${u.branch}` };
  }
  const name = u.remoteRef.replace(/^refs\/heads\//, '');
  if (u.behind > 0) return { push: false, behind: u.behind, upstream: u.upstream };
  return {
    push: true, remote: u.remote, upstream: u.upstream,
    lease: { ref: u.remoteRef, expect: u.upstreamSha || '' },
    refspec: 'HEAD:' + u.remoteRef,
    command: `git push --force-with-lease=${name}:${(u.upstreamSha || '').slice(0, 7)} ${u.remote} HEAD:${name}`
  };
}

async function amendAndPublish({ summary, description, sign, stagedCount }) {
  const head = _amendState.head;
  const plan = await amendPushPlan();

  if (plan.behind) {
    // Forcing now would delete the commits only the remote has. Offer the amend alone.
    const ok = await modal.confirm({
      title: 'Remote Has Newer Commits',
      message:
        `${plan.upstream} has ${plan.behind} commit${plan.behind === 1 ? '' : 's'} this branch does not. ` +
        `Force-pushing the amended commit would delete ${plan.behind === 1 ? 'it' : 'them'} from the remote.\n\n` +
        `Amend locally without pushing? (Pull first if you want to publish the amend.)`,
      confirmText: 'Amend Only'
    });
    if (!ok) return;
  } else if (plan.push && plan.lease && head && head.pushed) {
    const ok = await modal.confirm({
      title: 'Amend and Force-Push',
      message:
        `Commit ${head.hash.slice(0, 7)} is already on ${plan.upstream}. Amending rewrites it, and GitGood will then ` +
        `force-push the new commit over it and fetch.\n\n` +
        `The push is refused if anyone pushed to ${plan.upstream} since GitGood checked it, so nobody's work is ` +
        `overwritten — but anyone who already pulled ${head.hash.slice(0, 7)} will need to reconcile their history.\n\nContinue?`,
      danger: true,
      confirmText: 'Amend & Force-Push'
    });
    if (!ok) return;
  }

  const commitCmd = 'git commit --amend' + (sign === true ? ' -S' : sign === false ? ' --no-gpg-sign' : '');
  const fetchCmd = 'git fetch --all --prune --tags';
  let failedAt = null;
  const label = stagedCount === 0 ? 'Rewording last commit' : 'Amending last commit';
  const r = await withLoading(label, async (step) => {
    step('Amending...', commitCmd);
    const c = await gs.commit({ message: summary, description, amend: true, sign });
    if (!c.ok) { failedAt = 'commit'; return c; }
    if (!plan.push) return c;

    step(plan.setUpstream ? 'Pushing...' : 'Safe Force-Pushing...', plan.command);
    const p = await gs.push(plan.setUpstream
      ? { setUpstream: true, remote: plan.remote, branch: plan.branch }
      : { remote: plan.remote, refspec: plan.refspec, lease: plan.lease });
    if (!p.ok) { failedAt = 'push'; return p; }

    step('Fetching...', fetchCmd);
    const f = await gs.fetch();
    if (!f.ok) { failedAt = 'fetch'; return f; }
    return f;
  });

  if (failedAt === 'commit') { handleResult(r); return; }

  // The amend itself happened from here on, whatever the push and fetch did.
  setAmendMode(false, { clearFields: true });
  await refreshAll();
  const what = stagedCount === 0 ? 'Message rewritten' : 'Last deed amended';
  if (failedAt === 'push') {
    const err = r.error || '';
    const stale = /stale info|fetch first|non-fast-forward|\[rejected\]/i.test(err);
    showToast(stale
      ? `${what}, but the push was refused: ${plan.upstream || 'the remote branch'} moved since GitGood checked it, ` +
        `so someone else pushed. Nothing on the remote was overwritten — pull, then push again.`
      : `${what}, but the push failed: ${err}`, 'error', 10000);
  } else if (failedAt === 'fetch') {
    showToast(`${what} and pushed, but the fetch failed: ${r.error || ''}`, 'error', 8000);
  } else if (!plan.push) {
    showToast(plan.behind ? `${what} — not pushed, the remote has newer commits` : `${what} — not pushed: ${plan.why}`, 'info', 6000);
  } else {
    showToast(`${what}, ${plan.setUpstream ? 'pushed' : 'force-pushed'} and fetched`, 'success');
    refreshRemoteTags();
  }
}

// ============================================
// AMEND MODE
// ============================================
// Toggling Amend swaps the commit box over to rewriting HEAD: the previous message is
// loaded in, and whatever the user had typed is parked so unticking restores it rather
// than silently discarding work.
const _amendState = {
  head: null,        // details of HEAD, from repo:headCommit
  saved: null        // { summary, description } typed before amend was turned on
};

function isAmendMode() {
  const cb = document.getElementById('commit-amend');
  return !!(cb && cb.checked);
}

async function setAmendMode(on, opts) {
  opts = opts || {};
  const cb = document.getElementById('commit-amend');
  const note = document.getElementById('commit-amend-note');
  const btn = document.getElementById('commit-btn');
  const summaryEl = $('#commit-summary');
  const descEl = $('#commit-description');
  if (!cb || !summaryEl || !descEl) return;

  cb.checked = !!on;

  if (on) {
    const r = await gs.headCommit();
    const head = (r && r.ok) ? r.data : null;
    if (!head || !head.exists) {
      cb.checked = false;
      showToast('There is no commit to amend yet.', 'error');
      return;
    }
    _amendState.head = head;
    // Park whatever was typed so unticking can restore it.
    _amendState.saved = { summary: summaryEl.value, description: descEl.value };
    summaryEl.value = head.subject || '';
    descEl.value = head.body || '';
    if (note) {
      note.innerHTML = head.pushed
        ? `⚠ <strong>${escapeHtml(head.hash.slice(0, 7))}</strong> is already on a remote — Amend will force-push over it, then fetch.`
        : `Rewriting <strong>${escapeHtml(head.hash.slice(0, 7))}</strong>. Anything staged is folded into it; then it is pushed and fetched.`;
      note.classList.add('visible');
      note.classList.toggle('warn', !!head.pushed);
    }
    if (btn) btn.innerHTML = '<span class="btn-icon">✎</span> Amend &amp; Push';
  } else {
    _amendState.head = null;
    if (opts.clearFields) {
      summaryEl.value = '';
      descEl.value = '';
      _amendState.saved = null;
    } else if (_amendState.saved) {
      summaryEl.value = _amendState.saved.summary;
      descEl.value = _amendState.saved.description;
      _amendState.saved = null;
    }
    if (note) { note.textContent = ''; note.classList.remove('visible', 'warn'); }
    if (btn) btn.innerHTML = '<span class="btn-icon">✠</span> Commit';
  }
}

(() => {
  const cb = document.getElementById('commit-amend');
  if (cb) cb.addEventListener('change', () => setAmendMode(cb.checked));
})();

// Marker used in stash messages so we can find auto-stashes bound to a branch.
// Format: "[GitGood auto] on <branch-name>"
const AUTO_STASH_MARKER = '[GitGood auto] on ';
// Legacy marker from when the app was named GitSouls — still matched on restore so
// existing auto-stashes aren't orphaned after the rename.
const AUTO_STASH_MARKER_LEGACY = '[GitSouls auto] on ';
function autoStashMarkerFor(branch) { return AUTO_STASH_MARKER + branch; }

// Safe checkout for a local branch. If the working tree has uncommitted changes,
// prompts the user to: Stash & Switch / Discard & Switch / Cancel.
// After successful switch, looks for auto-stashes bound to the new branch and
// offers to restore them.
async function checkoutBranch(name) {
  if (!name) return;
  // A branch can only be checked out in one worktree at a time, and git's refusal ("is
  // already used by worktree at …") arrives after the attempt. Offer the useful move —
  // opening the worktree that holds it — before spending the failure.
  const holder = typeof worktreeHoldingBranch === 'function' ? worktreeHoldingBranch(name) : null;
  if (holder) {
    const go = await modal.confirm({
      title: 'Checked Out Elsewhere',
      message: `"${name}" is checked out in another worktree:\n${holder.path}\n\n` +
        `Git will not check the same branch out twice. Open that worktree instead?`,
      confirmText: 'Open That Worktree',
      cancelText: 'Cancel'
    });
    if (go) await openWorktree(holder);
    return;
  }
  // Checking out a named branch is a deliberate move onto a branch — forget any
  // remembered detached-HEAD origin so a stale "return to" target doesn't linger.
  state.detachedFrom = null;
  // Don't bother prompting if there are no changes
  const hasChanges = state.status && (state.status.files || []).length > 0;
  if (!hasChanges) {
    const r = await withLoading('Checking out ' + name, () => gs.checkoutSafe({ branch: name }));
    if (!r.ok) { showToast(r.error, 'error', 6000); return; }
    if (r.data && r.data.switched) {
      showToast(`Checked out ${name}`, 'success');
      await refreshAll();
      await maybeOfferAutoStashRestore(name);
    }
    return;
  }
  // Has changes — go through the safe flow
  await promptCheckoutWithDirty(name, /*isRemoteSetup*/ null);
}

// Checkout a specific commit (detached HEAD). Remembers the branch we left so the
// user can return to it with one click via the detached-HEAD banner.
async function checkoutCommit(hash) {
  if (!hash) return;
  const shortHash = hash.slice(0, 7);

  // Remember where we came from. Read a FRESH status so we never rely on a stale
  // state.status. Prefer the branch reported by status; if that's unavailable, fall
  // back to the local branches' current. Only record when we're NOT already detached.
  let originBranch = null;
  let freshHasChanges = false;
  try {
    const freshStatus = await gs.status();
    if (freshStatus.ok) {
      const st = freshStatus.data;
      freshHasChanges = (st.files || []).length > 0;
      const onBranch = st && !st.detached && st.current && st.current !== 'HEAD';
      if (onBranch) originBranch = st.current;
    }
  } catch (e) { /* ignore */ }
  // Secondary source: the local branch list's current marker.
  if (!originBranch) {
    const lc = state.branches && state.branches.local && state.branches.local.current;
    if (lc && lc !== 'HEAD') originBranch = lc;
  }
  if (originBranch) {
    state.detachedFrom = originBranch;
  }

  const hasChanges = freshHasChanges || (state.status && (state.status.files || []).length > 0);
  if (hasChanges) {
    const choice = await modal.confirm({
      title: 'Uncommitted Changes',
      message: `You have uncommitted changes. Checking out ${shortHash} will move HEAD. Auto-stash your changes first?`,
      confirmText: 'Stash & Checkout',
      cancelText: 'Cancel'
    });
    if (!choice) return;
    const r = await withLoading(`Checking out ${shortHash}`, () => gs.checkoutSafe({ branch: hash, autoStashAll: true }));
    if (!r.ok) { showToast(r.error, 'error', 6000); return; }
  } else {
    const r = await withLoading(`Checking out ${shortHash}`, () => gs.checkoutSafe({ branch: hash }));
    if (!r.ok) { showToast(r.error, 'error', 6000); return; }
  }
  showToast(`Checked out commit ${shortHash} (detached HEAD)`, 'success');
  await refreshAll();
}

// Return from a detached HEAD back to the branch we started on (or a default branch).
async function returnToBranch() {
  const target = state.detachedFrom || guessDefaultBranch();
  if (!target) {
    showToast('No branch to return to', 'error');
    return;
  }
  const hasChanges = state.status && (state.status.files || []).length > 0;
  if (hasChanges) {
    const choice = await modal.confirm({
      title: 'Uncommitted Changes',
      message: `You have uncommitted changes at this commit. Auto-stash them and return to “${target}”?`,
      confirmText: 'Stash & Return',
      cancelText: 'Cancel'
    });
    if (!choice) return;
    const r = await withLoading(`Returning to ${target}`, () => gs.checkoutSafe({ branch: target, autoStashAll: true }));
    if (!r.ok) { showToast(r.error, 'error', 6000); return; }
  } else {
    const r = await withLoading(`Returning to ${target}`, () => gs.checkoutSafe({ branch: target }));
    if (!r.ok) { showToast(r.error, 'error', 6000); return; }
  }
  state.detachedFrom = null;
  showToast(`Returned to ${target}`, 'success');
  await refreshAll();
  await maybeOfferAutoStashRestore(target);
}

// Same logic but for a remote branch: creates a local tracking branch.
async function checkoutRemoteBranch(remoteBranch, localName) {
  const hasChanges = state.status && (state.status.files || []).length > 0;
  if (!hasChanges) {
    const r = await withLoading('Checking out ' + localName, () => gs.checkoutTracking({ localName, remoteBranch }));
    if (!handleResult(r, `Checked out ${localName}`)) return;
    await refreshAll();
    await maybeOfferAutoStashRestore(localName);
    return;
  }
  // Dirty tree — use the same prompt but route to the remote-checkout flow on confirm
  await promptCheckoutWithDirty(localName, { remoteBranch, localName });
}

// Show the stash-or-discard prompt. Routes to the appropriate checkout backend on confirm.
async function promptCheckoutWithDirty(targetBranch, remoteSetup) {
  const status = state.status;
  const fromBranch = (status && status.current) || 'current branch';
  const fileCount = (status && status.files) ? status.files.length : 0;
  const filesPreview = (status && status.files) ? status.files.slice(0, 10).map(f => f.path) : [];

  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">Switching from <strong>${escapeHtml(fromBranch)}</strong> to <strong class="text-red">${escapeHtml(targetBranch)}</strong>, but thy working tree hath <strong>${fileCount}</strong> uncommitted change${fileCount === 1 ? '' : 's'}.</p>
    <div style="font-family:var(--font-mono);font-size:12px;color:var(--text-dim);background:var(--bg);border:1px solid var(--border);padding:8px;max-height:140px;overflow-y:auto;margin-bottom:14px">
      ${filesPreview.map(p => escapeHtml(p)).join('<br>')}
      ${fileCount > filesPreview.length ? `<br><span class="text-muted">…and ${fileCount - filesPreview.length} more</span>` : ''}
    </div>
    <p class="modal-text">Choose thy course:</p>
    <div class="merge-strategies">
      <label class="merge-strategy selected">
        <input type="radio" name="checkout-mode" value="stash" checked />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">⚿ Stash & Switch (recommended)</div>
          <div class="merge-strategy-desc">Save thy changes to a stash bound to <strong>${escapeHtml(fromBranch)}</strong> (including untracked files). When thou returnest to this banner, the stash shall be offered for restoration.</div>
        </div>
      </label>
      <label class="merge-strategy">
        <input type="radio" name="checkout-mode" value="discard" />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">✕ Discard & Switch ⚠</div>
          <div class="merge-strategy-desc">Permanently abandon all uncommitted changes (including untracked files) before switching. <strong>Cannot be undone.</strong></div>
        </div>
      </label>
    </div>
  `;

  body.querySelectorAll('.merge-strategy').forEach(card => {
    card.onclick = () => {
      const radio = card.querySelector('input[type="radio"]');
      if (radio) radio.checked = true;
      body.querySelectorAll('.merge-strategy').forEach(c => c.classList.remove('selected'));
      card.classList.add('selected');
    };
  });

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();

  const okBtn = document.createElement('button');
  okBtn.className = 'btn-medieval primary';
  okBtn.innerHTML = '<span class="btn-icon">⑂</span> Switch';
  okBtn.onclick = async () => {
    const mode = body.querySelector('input[name="checkout-mode"]:checked').value;
    modal.hide();

    if (mode === 'discard') {
      const sure = await modal.confirm({
        title: 'Confirm Discard',
        message: 'All uncommitted changes (including untracked files) will be permanently lost. Continue?',
        danger: true, confirmText: 'Yes, discard'
      });
      if (!sure) return;
    }

    if (remoteSetup) {
      // For remote-branch checkout we need to handle stash/discard manually,
      // then run our remote checkout (-b localName remoteBranch).
      if (mode === 'stash') {
        const stashMsg = autoStashMarkerFor(fromBranch);
        // Drop any existing auto-stash bound to this branch first so repeated
        // checkouts don't accumulate duplicate stashes.
        try { await gs.dropAutoStashFor(fromBranch); } catch (e) { /* non-fatal */ }
        const sr = await withLoading('Stashing', () => gs.stash({ message: stashMsg, includeUntracked: true }));
        if (!sr.ok) { showToast('Stash failed: ' + sr.error, 'error', 6000); return; }
      } else if (mode === 'discard') {
        const dr = await gs.rawCommand(['reset', '--hard', 'HEAD']);
        if (!dr.ok) { showToast('Reset failed: ' + dr.error, 'error', 6000); return; }
        const cr = await gs.rawCommand(['clean', '-fd']);
        if (!cr.ok) { showToast('Clean failed: ' + cr.error, 'error', 6000); return; }
      }
      const r = await withLoading('Checking out ' + remoteSetup.localName, () => gs.checkoutTracking(remoteSetup));
      if (!handleResult(r, `Checked out ${remoteSetup.localName}`)) return;
      await refreshAll();
      if (mode === 'stash') showToast('Stashed and switched', 'success');
      await maybeOfferAutoStashRestore(remoteSetup.localName);
    } else {
      // Regular local branch — use the safe-checkout backend with the right flag
      const opts = { branch: targetBranch };
      if (mode === 'stash') opts.autoStashAll = true;
      else if (mode === 'discard') opts.discardAll = true;
      const r = await withLoading(`Switching to ${targetBranch}`, () => gs.checkoutSafe(opts));
      if (!r.ok) { showToast(r.error, 'error', 6000); return; }
      if (r.data && r.data.switched) {
        showToast(mode === 'stash' ? 'Stashed and switched' : 'Switched', 'success');
        await refreshAll();
        await maybeOfferAutoStashRestore(targetBranch);
      }
    }
  };

  modal.show({ title: 'Uncommitted Changes', body, footer: [cancelBtn, okBtn] });
}

// After arriving at a branch, look for auto-stashes bound to it and offer restore.
async function maybeOfferAutoStashRestore(branch) {
  if (!branch) return;
  // Search the current marker, then fall back to the legacy GitSouls marker.
  let r = await gs.stashFindByPrefix(autoStashMarkerFor(branch));
  let stashes = (r.ok && r.data) ? r.data : [];
  if (!stashes.length) {
    const legacy = await gs.stashFindByPrefix(AUTO_STASH_MARKER_LEGACY + branch);
    if (legacy.ok && legacy.data && legacy.data.length) stashes = legacy.data;
  }
  if (!stashes.length) return;
  // Show the most recent (lowest index) and offer restore-all
  const body = document.createElement('div');
  const rowsHtml = stashes.map(s => `
    <div class="merge-incoming-row">
      <span class="text-red text-mono">${escapeHtml(s.ref)}</span>
      <span>${escapeHtml(s.message)}</span>
      <span class="text-muted text-mono">${escapeHtml(s.date ? new Date(s.date).toLocaleString() : '')}</span>
    </div>
  `).join('');

  body.innerHTML = `
    <p class="modal-text">${stashes.length} auto-stash${stashes.length === 1 ? '' : 'es'} bound to <strong class="text-red">${escapeHtml(branch)}</strong> ${stashes.length === 1 ? 'was' : 'were'} found. Restore?</p>
    <div class="merge-incoming">${rowsHtml}</div>
    <p class="modal-text text-muted" style="font-size:12px">"Pop" applies the most recent stash and removes it from the stash list. "Apply" keeps the stash entry around.</p>
  `;

  const laterBtn = document.createElement('button');
  laterBtn.className = 'btn-medieval'; laterBtn.textContent = 'Not Now';
  laterBtn.onclick = () => modal.hide();

  const applyBtn = document.createElement('button');
  applyBtn.className = 'btn-medieval'; applyBtn.innerHTML = '<span class="btn-icon">⌥</span> Apply Latest';
  applyBtn.onclick = async () => {
    modal.hide();
    // Apply the newest auto-stash (lowest index)
    const target = stashes[0];
    const r = await withLoading('Applying auto-stash', () => gs.stashApply(target.index));
    if (handleResult(r, 'Auto-stash applied')) await refreshAll();
  };

  const popBtn = document.createElement('button');
  popBtn.className = 'btn-medieval primary'; popBtn.innerHTML = '<span class="btn-icon">⌃</span> Pop Latest';
  popBtn.onclick = async () => {
    modal.hide();
    const target = stashes[0];
    const r = await withLoading('Popping auto-stash', () => gs.stashPop(target.index));
    if (handleResult(r, 'Auto-stash restored')) await refreshAll();
  };

  modal.show({ title: 'Restore Auto-Stash', body, footer: [laterBtn, applyBtn, popBtn] });
}

async function mergeBranch(name) {
  // Use the smart merge dialog
  await showSmartMergeDialog(name);
}

async function deleteBranch(name, force) {
  const confirmed = await modal.confirm({
    title: force ? 'Force Delete Branch' : 'Delete Branch',
    message: force
      ? `Force delete branch "${name}"? Unmerged commits will be lost.`
      : `Delete branch "${name}"?`,
    danger: true,
    confirmText: force ? 'Force Delete' : 'Delete'
  });
  if (!confirmed) return;
  const r = await gs.deleteBranch({ name, force });
  if (handleResult(r, `Deleted ${name}`)) {
    await refreshBranches();
  }
}

// Delete a branch on the remote (e.g. "origin/feature"). This runs
// `git push <remote> --delete <branch>` and removes the local tracking ref.
async function deleteRemoteBranch(ref) {
  const confirmed = await modal.confirm({
    title: 'Delete Remote Branch',
    message: `Delete "${ref}" from the remote? This removes the branch on the server for everyone — it cannot be undone from here.`,
    danger: true,
    confirmText: 'Delete on Remote'
  });
  if (!confirmed) return;
  const r = await withLoading(`Deleting ${ref}`, () => gs.deleteRemoteBranch(ref));
  if (handleResult(r, `Deleted ${ref} on remote`)) {
    await refreshAll();
  }
}

async function removeRemote(name) {
  const confirmed = await modal.confirm({
    title: 'Remove Remote',
    message: `Remove the remote "${name}"?`,
    danger: true,
    confirmText: 'Remove'
  });
  if (!confirmed) return;
  const r = await gs.removeRemote(name);
  if (handleResult(r, `Removed ${name}`)) {
    await refreshRemotes();
  }
}

async function stashApply(i) {
  const r = await gs.stashApply(i);
  if (handleResult(r, 'Stash applied')) {
    await refreshAll();
  }
}

async function stashPop(i) {
  const r = await gs.stashPop(i);
  if (handleResult(r, 'Stash popped')) {
    await refreshAll();
  }
}

async function stashDrop(i) {
  const confirmed = await modal.confirm({
    title: 'Drop Stash',
    message: `Permanently drop stash@{${i}}? This cannot be undone.`,
    danger: true,
    confirmText: 'Drop'
  });
  if (!confirmed) return false;
  const r = await gs.stashDrop(i);
  if (handleResult(r, 'Stash dropped')) {
    await refreshStashes();
    return true;
  }
  return false;
}

// ============================================
// STASH BROWSER — selective unstash per file
// ============================================
async function showStashBrowser(stashIndex) {
  // Fetch file list of this stash
  const stash = state.stashes.find(s => s.index === stashIndex) || state.stashes[stashIndex];
  const listResult = await withLoading('Reading stash', () => gs.stashFiles(stashIndex));
  if (!listResult.ok) {
    showToast('Failed to read stash: ' + listResult.error, 'error', 6000);
    return;
  }
  const { tracked, untracked } = listResult.data;
  const allFiles = [
    ...tracked.map(f => ({ ...f })),
    ...untracked.map(f => ({ ...f }))
  ];

  if (!allFiles.length) {
    showToast('Stash is empty (no file changes)', 'error');
    return;
  }

  // Track selected file paths in a Set
  const selected = new Set(allFiles.map(f => f.path)); // default: all selected

  // Status letter map
  const letterFor = (status) => ({
    'A': 'A', 'M': 'M', 'D': 'D', 'R': 'R', 'C': 'R', 'T': 'T', '?': 'U'
  })[status] || 'M';
  const statusClass = (status) => ({
    'A': 'added', 'M': 'modified', 'D': 'deleted', 'R': 'renamed',
    'C': 'renamed', 'T': 'modified', '?': 'untracked'
  })[status] || 'modified';

  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">
      <strong class="text-red">${escapeHtml(stash ? stash.ref : `stash@{${stashIndex}}`)}</strong>
      &nbsp;·&nbsp; ${escapeHtml(stash ? stash.message : '')}
    </p>
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;gap:8px">
      <span class="branches-label" style="margin:0">⚜ Files in this stash (<span id="sb-count">${selected.size}</span>/${allFiles.length} selected)</span>
      <div style="display:flex;gap:6px">
        <button class="mini-btn" id="sb-all">Select All</button>
        <button class="mini-btn" id="sb-none">Select None</button>
      </div>
    </div>
    <ul class="file-list" id="sb-files" style="max-height:340px;overflow-y:auto;border:1px solid var(--border)">
      ${allFiles.map(f => `
        <li class="file-item multi-selected" data-path="${escapeHtml(f.path)}">
          <div class="file-checkbox" title="Select"></div>
          <div class="file-status ${statusClass(f.status)}">${letterFor(f.status)}</div>
          <div class="file-path" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</div>
          <div class="file-actions">
            ${f.kind === 'untracked' ? '<span style="font-size:10px;color:var(--muted-text);font-family:var(--font-mono)">untracked</span>' : ''}
          </div>
        </li>
      `).join('')}
    </ul>
    <label class="modal-checkbox" style="margin-top:14px">
      <input type="checkbox" id="sb-drop-after" />
      Drop the stash after restoring (only if restoring all files)
    </label>
  `;

  // Wire up row selection (click = toggle)
  body.querySelectorAll('#sb-files .file-item').forEach(li => {
    const path = li.dataset.path;
    li.onclick = () => {
      if (selected.has(path)) {
        selected.delete(path);
        li.classList.remove('multi-selected');
      } else {
        selected.add(path);
        li.classList.add('multi-selected');
      }
      body.querySelector('#sb-count').textContent = selected.size;
      syncDropCheckbox();
    };
  });

  // Select all / none
  body.querySelector('#sb-all').onclick = () => {
    allFiles.forEach(f => selected.add(f.path));
    body.querySelectorAll('#sb-files .file-item').forEach(li => li.classList.add('multi-selected'));
    body.querySelector('#sb-count').textContent = selected.size;
    syncDropCheckbox();
  };
  body.querySelector('#sb-none').onclick = () => {
    selected.clear();
    body.querySelectorAll('#sb-files .file-item').forEach(li => li.classList.remove('multi-selected'));
    body.querySelector('#sb-count').textContent = selected.size;
    syncDropCheckbox();
  };

  function syncDropCheckbox() {
    const cb = body.querySelector('#sb-drop-after');
    if (selected.size < allFiles.length) {
      cb.checked = false;
      cb.disabled = true;
      cb.parentElement.style.opacity = '0.4';
    } else {
      cb.disabled = false;
      cb.parentElement.style.opacity = '1';
    }
  }
  syncDropCheckbox();

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval';
  cancelBtn.textContent = 'Close';
  cancelBtn.onclick = () => modal.hide();

  const popAllBtn = document.createElement('button');
  popAllBtn.className = 'btn-medieval';
  popAllBtn.innerHTML = '<span class="btn-icon">⌃</span> Pop All';
  popAllBtn.title = 'Apply all files and remove the stash';
  popAllBtn.onclick = async () => {
    modal.hide();
    const r = await withLoading('Popping stash', () => gs.stashPop(stashIndex));
    if (handleResult(r, 'Stash popped')) await refreshAll();
  };

  const applyBtn = document.createElement('button');
  applyBtn.className = 'btn-medieval primary';
  applyBtn.innerHTML = '<span class="btn-icon">⌥</span> Restore Selected';
  applyBtn.onclick = async () => {
    const paths = [...selected];
    if (!paths.length) { showToast('No files selected', 'error'); return; }
    const drop = body.querySelector('#sb-drop-after').checked && paths.length === allFiles.length;
    modal.hide();
    const r = await withLoading(`Restoring ${paths.length} file${paths.length === 1 ? '' : 's'}`,
      () => gs.stashApplyFiles({ index: stashIndex, paths, drop }));
    if (handleResult(r, drop ? 'Restored and dropped stash' : `Restored ${paths.length} file${paths.length === 1 ? '' : 's'}`)) {
      await refreshAll();
    }
  };

  modal.show({
    title: 'Stash Browser',
    body,
    footer: [cancelBtn, popAllBtn, applyBtn]
  });
}

// ============================================
// TOOLBAR ACTIONS
// ============================================
// Sync split-button: the dropdown reveals Fetch / Pull / Push.
const syncDropdown = $('#sync-dropdown');
const syncMenu = $('#sync-menu');
function closeSyncMenu() { if (syncMenu) syncMenu.classList.add('hidden'); }
function toggleSyncMenu() { if (syncMenu) syncMenu.classList.toggle('hidden'); }
if ($('#btn-sync')) $('#btn-sync').onclick = (e) => { e.stopPropagation(); toggleSyncMenu(); };
// Close the menu when clicking elsewhere or pressing Esc
document.addEventListener('click', (e) => {
  if (syncDropdown && !syncDropdown.contains(e.target)) closeSyncMenu();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeSyncMenu(); });

$('#btn-fetch').onclick = async () => {
  closeSyncMenu();
  const r = await withLoading('Fetching', () => gs.fetch());
  if (handleResult(r, 'Fetched from remote')) {
    await refreshAll();
    refreshRemoteTags();
  }
};

// The remote a push should target: "origin" if it exists, else the first configured one.
function preferredRemote() {
  const list = state.remotes || [];
  return ((list.find(r => r.name === 'origin') || list[0] || {}).name) || null;
}

// Ask the remote which tags it has, so the graph can mark the ones that only exist locally.
// There is no local record of this — fetched tags land in the same refs/tags namespace as
// your own — so it takes a network round trip, and we only make it off the back of a fetch
// the user already asked for. Until it succeeds `state.remoteTags` stays null and no tag is
// marked either way, because "unknown" and "unpublished" are not the same thing.
async function refreshRemoteTags() {
  if (!state.repo || !(state.remotes || []).length) return;
  const r = await gs.remoteTags();
  if (!r.ok) return;                     // offline or no access — leave the state unknown
  state.remoteTags = new Set(r.data.tags.map(t => t.name));
  state.remoteTagsRemote = r.data.remote;
  if (state.currentTab === 'graph' && (state.graph.commits || []).length) renderGraph();
}

$('#btn-pull').onclick = async () => {
  closeSyncMenu();
  const repo = state.repo;
  const r = await withLoading('Pulling', () => gs.pull());
  const conflicted = (r.ok && r.data && r.data.conflicted) || [];
  // The pull brought conflicting changes. It is not done until they are resolved, so go
  // straight to the resolver, as a conflicted merge or rebase does.
  if (conflicted.length) {
    const n = `${conflicted.length} file${conflicted.length === 1 ? '' : 's'}`;
    if (state.repo !== repo) {
      showToast(`The pull in ${repo ? repo.name : 'the other repository'} stopped on conflicts in ${n}.`, 'info', 8000);
      return;
    }
    await refreshAll();
    // An autostash that did not reapply leaves conflicts but nothing to Continue.
    showToast(`Pulled, but ${n} conflict${conflicted.length === 1 ? 's' : ''} — resolve ${conflicted.length === 1 ? 'it' : 'them'}` +
      `${state.conflicts.operation ? ', then Continue' : ''}.`, 'info', 8000);
    openConflictResolver();
    return;
  }
  if (handleResult(r, 'Pulled from remote')) {
    await refreshAll();
  }
};

const _btnPullRebase = $('#btn-pull-rebase');
if (_btnPullRebase) _btnPullRebase.onclick = async () => {
  closeSyncMenu();
  await pullRebase();
};

$('#btn-push').onclick = async () => {
  closeSyncMenu();
  await doPush();
};

const _btnPushTags = $('#btn-push-tags');
if (_btnPushTags) _btnPushTags.onclick = async () => {
  closeSyncMenu();
  await doPush(true);
};

// Push with full handling for: no remote configured, a remote not named "origin",
// and a branch with no upstream set. `withTags` adds --follow-tags, which carries the
// annotated tags reachable from these commits (lightweight tags need pushTag instead).
async function doPush(withTags) {
  const remotes = state.remotes || [];
  const branch = (state.status && state.status.current) || null;

  // 1) No remote at all → offer to add one.
  if (!remotes.length) {
    const added = await promptAddRemote();
    if (!added) return;
    await refreshAll();
  }

  // Re-read remotes (may have just been added). Prefer "origin", else the first remote.
  const remoteName = preferredRemote();
  if (!remoteName) { showToast('No remote configured to push to.', 'error', 6000); return; }

  // 2) Try a normal push first.
  let r = await withLoading('Pushing', () => gs.push(withTags ? { followTags: true } : undefined));

  // 3) No upstream → offer to push and set upstream to the chosen remote.
  if (!r.ok && /no upstream|has no upstream branch|set-upstream|no configured push destination/i.test(r.error || '')) {
    const confirmed = await modal.confirm({
      title: 'Set Upstream Branch',
      message: `Branch "${branch}" isn't tracking a remote yet. Push it to "${remoteName}/${branch}" and set it as the upstream?`,
      confirmText: 'Push & Set Upstream'
    });
    if (!confirmed) return;
    r = await withLoading('Pushing',
      () => gs.push({ setUpstream: true, remote: remoteName, branch, followTags: !!withTags }));
    if (handleResult(r, `Pushed and set upstream to ${remoteName}/${branch}`)) {
      await refreshAll();
      if (withTags) refreshRemoteTags();
    }
    return;
  }

  // 3b) Upstream name mismatch. `git branch -m` keeps the upstream config, so a branch
  // renamed after it was published still tracks the old remote branch and git refuses to
  // guess (push.default=simple). Offer to publish under the current name instead. The old
  // remote branch is left alone — deleting it is the rename dialog's explicit option.
  if (!r.ok && /upstream branch of your current branch does not match/i.test(r.error || '')) {
    const confirmed = await modal.confirm({
      title: 'Upstream Name Differs',
      message: `"${branch}" tracks a remote branch of a different name, which happens after a branch is renamed.

Push it to "${remoteName}/${branch}" and track that from now on? The old remote branch stays where it is — delete it from the Branches list if you no longer want it.`,
      confirmText: 'Push & Set Upstream'
    });
    if (!confirmed) return;
    r = await withLoading('Pushing',
      () => gs.push({ setUpstream: true, remote: remoteName, branch, followTags: !!withTags }));
    if (handleResult(r, `Pushed and set upstream to ${remoteName}/${branch}`)) {
      await refreshAll();
      if (withTags) refreshRemoteTags();
    }
    return;
  }

  // 4) Remote missing/unreachable.
  if (!r.ok && /does not appear to be a git repository|Could not read from remote|repository not found|unable to access/i.test(r.error || '')) {
    const fix = await modal.confirm({
      title: 'Remote Not Reachable',
      message: `Couldn't reach the remote "${remoteName}". The remote may be misconfigured or you may not have access.\n\nWould you like to review/update the remote URL?`,
      confirmText: 'Manage Remotes'
    });
    if (fix) openRemoteManager();
    return;
  }

  if (handleResult(r, withTags ? 'Pushed commits and tags' : 'Pushed to remote')) {
    await refreshAll();
    if (withTags) refreshRemoteTags();
  }
}

// Prompt for a new remote (name + URL). Returns true if one was added.
async function promptAddRemote(defaultName) {
  return new Promise((resolve) => {
    const body = document.createElement('div');
    body.innerHTML = `
      <p class="modal-text">This repository has no remote configured. Add one to push your work (e.g. a GitHub/GitLab URL).</p>
      <div class="modal-field"><label>Remote name</label>
        <input type="text" id="add-remote-name" value="${escapeHtml(defaultName || 'origin')}" placeholder="origin" /></div>
      <div class="modal-field"><label>Remote URL</label>
        <input type="text" id="add-remote-url" placeholder="git@github.com:user/repo.git  or  https://github.com/user/repo.git" /></div>
    `;
    const cancel = document.createElement('button');
    cancel.className = 'btn-medieval'; cancel.textContent = 'Cancel';
    cancel.onclick = () => { modal.hide(); resolve(false); };
    const ok = document.createElement('button');
    ok.className = 'btn-medieval primary'; ok.innerHTML = '<span class="btn-icon">➕</span> Add Remote';
    ok.onclick = async () => {
      const name = body.querySelector('#add-remote-name').value.trim() || 'origin';
      const url = body.querySelector('#add-remote-url').value.trim();
      if (!url) { showToast('Enter a remote URL', 'error'); return; }
      const res = await gs.addRemote({ name, url });
      if (!res.ok) { showToast('Could not add remote: ' + res.error, 'error', 6000); return; }
      modal.hide();
      showToast(`Added remote "${name}"`, 'success');
      resolve(true);
    };
    modal.show({ title: 'Add Remote', body, footer: [cancel, ok] });
  });
}

// Jump to the Branches tab where the remotes section lives.
function openRemoteManager() {
  const tab = document.querySelector('.tab[data-tab="branches"]');
  if (tab) tab.click();
  setTimeout(() => {
    const sec = document.querySelector('.sidebar-section .sidebar-header');
    const remotesPanel = document.getElementById('remote-list') || document.querySelector('.remotes-section');
    if (remotesPanel) remotesPanel.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }, 120);
}

$('#btn-refresh').onclick = async () => {
  await refreshAll();
  showToast('Refreshed', 'success', 1500);
};

$('#btn-terminal').onclick = () => openTerminal();

if ($('#btn-squash')) $('#btn-squash').onclick = () => showSquashDialog();

// ============================================
// SQUASH / COMBINE COMMITS — fold the current feature branch into a single commit.
// Non-destructive: a backup branch is stamped at the current HEAD before any reset, so
// every original commit stays recoverable. Handles the "already pushed" case by offering
// a safe force-push (--force-with-lease) afterwards.
// ============================================
async function showSquashDialog() {
  if (!state.repo) { showToast('Open a repository first', 'error'); return; }

  const pr = await withLoading('Reading branch history', () => gs.squashPreview());
  if (!pr.ok) { showToast(pr.error || 'Could not read history', 'error', 6000); return; }
  const info = pr.data;
  const recent = info.recent || [];
  if (recent.length < 2) {
    showToast('Need at least two commits on this branch to combine', 'info', 4000);
    return;
  }

  // Live state for the dialog.
  const maxN = recent.length;
  let mode = (info.base && info.sinceBaseCount >= 2) ? 'base' : 'count';
  let count = info.sinceBaseCount >= 2 ? info.sinceBaseCount : Math.min(2, maxN);
  let summaryEdited = false;
  let descEdited = false;

  // How many commits the current selection folds together.
  const selectedCount = () => mode === 'base' ? (info.sinceBaseCount || 0) : count;
  // The commits (newest first) that will be combined, for the preview + suggestion.
  const selectedCommits = () => recent.slice(0, Math.min(selectedCount(), recent.length));

  // Build a suggested message from the selected range: the OLDEST commit's subject as the
  // summary, and a bullet list of all folded subjects (oldest→newest) as the description,
  // so nothing in the original messages is silently lost.
  function suggestion() {
    const range = selectedCommits();
    if (!range.length) return { summary: '', description: '' };
    const oldest = range[range.length - 1];
    const bullets = range.slice().reverse().map(c => `- ${c.subject}`).join('\n');
    return { summary: oldest.subject || '', description: bullets };
  }

  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">Combine the commits on <strong class="text-red">${escapeHtml(info.branch)}</strong> into a single commit. Your changes are kept — only the commits are folded together.</p>
    <div class="merge-strategies" id="sq-modes">
      <label class="merge-strategy ${mode === 'base' ? 'selected' : ''}" data-mode="base" ${info.base ? '' : 'style="opacity:.45;pointer-events:none"'}>
        <input type="radio" name="sq-mode" value="base" ${mode === 'base' ? 'checked' : ''} ${info.base ? '' : 'disabled'} />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">⚔ Whole feature branch ${info.base ? '(recommended)' : '(no base branch found)'}</div>
          <div class="merge-strategy-desc">${info.base
            ? `Fold every commit made since this branch diverged from <strong>${escapeHtml(info.base)}</strong> — <strong id="sq-base-n">${info.sinceBaseCount}</strong> commit(s).`
            : 'No main/master/develop branch was found to measure against.'}</div>
        </div>
      </label>
      <label class="merge-strategy ${mode === 'count' ? 'selected' : ''}" data-mode="count">
        <input type="radio" name="sq-mode" value="count" ${mode === 'count' ? 'checked' : ''} />
        <div class="merge-strategy-body">
          <div class="merge-strategy-title">⚒ Last N commits</div>
          <div class="merge-strategy-desc">Fold the
            <input type="number" id="sq-count" min="2" max="${maxN}" value="${count}" style="width:64px" />
            most recent commits (HEAD~N).</div>
        </div>
      </label>
    </div>

    <div class="branches-label" style="margin:14px 0 6px">⚜ Commits to combine (<span id="sq-count-label">${selectedCount()}</span>)</div>
    <div id="sq-preview" style="font-family:var(--font-mono);font-size:12px;color:var(--text-dim);background:var(--bg);border:1px solid var(--border);padding:8px;max-height:150px;overflow-y:auto"></div>

    <div class="modal-field" style="margin-top:14px">
      <label>New commit summary</label>
      <input class="modal-input" id="sq-summary" maxlength="80" placeholder="Summary (required)" />
    </div>
    <div class="modal-field">
      <label>Description (optional)</label>
      <textarea class="modal-input" id="sq-desc" rows="4" style="resize:vertical"></textarea>
    </div>

    ${info.dirty ? `
    <label class="modal-checkbox">
      <input type="checkbox" id="sq-include-wt" />
      Also include current uncommitted changes in the single commit
    </label>` : ''}
    <label class="modal-checkbox">
      <input type="checkbox" id="sq-backup" checked />
      Create a backup branch first (recommended — lets you undo)
    </label>
    <p class="modal-text text-muted" id="sq-pushnote" style="font-size:12px;margin-top:10px"></p>
  `;

  const summaryEl = body.querySelector('#sq-summary');
  const descEl = body.querySelector('#sq-desc');
  const previewEl = body.querySelector('#sq-preview');
  const countInput = body.querySelector('#sq-count');
  const countLabel = body.querySelector('#sq-count-label');
  const pushNote = body.querySelector('#sq-pushnote');

  function renderPreview() {
    const range = selectedCommits();
    previewEl.innerHTML = range.length
      ? range.map(c => `<div><span class="text-red">${escapeHtml(c.short)}</span> ${escapeHtml(c.subject)}</div>`).join('')
      : '<span class="text-muted">Nothing selected.</span>';
    countLabel.textContent = selectedCount();
    // Apply the suggested message unless the user has typed their own.
    const sug = suggestion();
    if (!summaryEdited) summaryEl.value = sug.summary;
    if (!descEdited) descEl.value = sug.description;
    // Already-pushed warning: if we'd fold more commits than sit ahead of the upstream,
    // some were already pushed and the remote will need a (safe) force-push afterwards.
    if (info.tracking && selectedCount() > (info.aheadOfUpstream || 0)) {
      pushNote.innerHTML = `⚠ Some of these commits are already on <strong>${escapeHtml(info.tracking)}</strong>. After combining, GitGood will offer a safe force-push (<code>--force-with-lease</code>) to update the remote.`;
    } else if (info.tracking) {
      pushNote.textContent = 'These commits are not yet on the remote — a normal push will work afterwards.';
    } else {
      pushNote.textContent = 'This branch has no upstream yet — you can push it normally afterwards.';
    }
  }

  // Mode selection (radio cards).
  body.querySelectorAll('#sq-modes .merge-strategy').forEach(card => {
    card.onclick = () => {
      if (card.dataset.mode === 'base' && !info.base) return;
      mode = card.dataset.mode;
      const radio = card.querySelector('input[type="radio"]');
      if (radio) radio.checked = true;
      body.querySelectorAll('#sq-modes .merge-strategy').forEach(c => c.classList.toggle('selected', c === card));
      renderPreview();
    };
  });
  if (countInput) {
    countInput.onclick = (e) => e.stopPropagation();
    countInput.oninput = () => {
      let n = parseInt(countInput.value, 10);
      if (isNaN(n)) return;
      n = Math.max(1, Math.min(maxN, n));
      count = n;
      if (mode !== 'count') {
        mode = 'count';
        body.querySelectorAll('#sq-modes .merge-strategy').forEach(c => c.classList.toggle('selected', c.dataset.mode === 'count'));
        const r = body.querySelector('input[name="sq-mode"][value="count"]'); if (r) r.checked = true;
      }
      renderPreview();
    };
  }
  summaryEl.addEventListener('input', () => { summaryEdited = true; });
  descEl.addEventListener('input', () => { descEdited = true; });

  renderPreview();

  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();

  const okBtn = document.createElement('button');
  okBtn.className = 'btn-medieval primary';
  okBtn.innerHTML = '<span class="btn-icon">⚒</span> Combine';
  okBtn.onclick = async () => {
    const summary = summaryEl.value.trim();
    if (!summary) { showToast('A summary is required', 'error'); summaryEl.focus(); return; }
    const n = selectedCount();
    if (n < 2) { showToast('Select at least two commits to combine', 'error'); return; }
    const opts = {
      summary,
      description: descEl.value.trim(),
      backup: body.querySelector('#sq-backup').checked,
      includeWorkingTree: !!(body.querySelector('#sq-include-wt') && body.querySelector('#sq-include-wt').checked),
      aheadOfUpstream: info.aheadOfUpstream,
    };
    if (mode === 'base') opts.target = info.mergeBase;
    else opts.count = count;

    modal.hide();
    const r = await withLoading('Combining commits', () => gs.squash(opts));
    if (!r.ok) { showToast(r.error || 'Combine failed', 'error', 7000); return; }
    await refreshAll();

    const res = r.data || {};
    const needForce = !!info.tracking && (res.combined || 0) > (info.aheadOfUpstream || 0);
    showToast(`Combined ${res.combined} commits into one`, 'success');
    await offerPushAfterSquash(needForce, res.backupRef);
  };

  modal.show({ title: 'Combine Commits', body, footer: [cancelBtn, okBtn] });
}

// After a squash, offer to update the remote. If the rewritten commits were already
// pushed, the remote has diverged, so a safe force-push (--force-with-lease) is required;
// otherwise a normal push suffices.
async function offerPushAfterSquash(needForce, backupRef) {
  const backupLine = backupRef ? `\n\nA backup branch "${backupRef}" was created — delete it once you're happy, or check it out to undo.` : '';
  if (needForce) {
    const ok = await modal.confirm({
      title: 'Push the Single Commit',
      message: `Some combined commits were already on the remote, so the remote must be rewritten with a force-push using --force-with-lease (the safe force — it refuses if a teammate pushed in the meantime).${backupLine}\n\nForce-push now?`,
      confirmText: 'Force-Push (lease)',
    });
    if (!ok) return;
    const r = await withLoading('Force-pushing', () => gs.push({ force: true }));
    if (handleResult(r, 'Pushed the single commit')) await refreshAll();
  } else {
    const ok = await modal.confirm({
      title: 'Push the Single Commit',
      message: `The branch now has one commit.${backupLine}\n\nPush it to the remote now?`,
      confirmText: 'Push',
    });
    if (!ok) return;
    await doPush();
  }
}

$('#btn-open-folder').onclick = () => {
  if (state.repo) gs.openInExplorer(state.repo.path);
};

// The toolbar's ✕ goes back to the start screen and keeps every tab open — closing a tab
// is the tab's own ✕, middle-click or Ctrl+W. Opening a repository from the start screen
// then adds a tab. Both live in 19-tabs.js (returnToWelcome / closeRepoTab).
$('#btn-close-repo').onclick = async () => {
  if (typeof returnToWelcome === 'function') {
    await returnToWelcome();
    return;
  }
  await closeCurrentRepo();
};

// ============================================
// BRANCH & STASH MENUS (modals)
// ============================================
function showBranchMenu() {
  const body = document.createElement('div');
  body.innerHTML = `
    <div class="modal-field">
      <label>New Branch Name</label>
      <input class="modal-input" id="new-branch-name" placeholder="feature/holy-grail" />
    </div>
    <div class="modal-checkbox">
      <input type="checkbox" id="checkout-after" checked />
      <label for="checkout-after">Checkout after creation</label>
    </div>
  `;
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();
  const createBtn = document.createElement('button');
  createBtn.className = 'btn-medieval primary';
  createBtn.innerHTML = '<span class="btn-icon">⑂</span> Create';
  createBtn.onclick = async () => {
    const name = $('#new-branch-name').value.trim();
    const checkout = $('#checkout-after').checked;
    if (!name) { showToast('Name required', 'error'); return; }
    modal.hide();
    const r = await gs.createBranch({ name, checkout });
    if (handleResult(r, `Branch ${name} forged`)) {
      await refreshAll();
    }
  };
  modal.show({ title: 'New Branch', body, footer: [cancelBtn, createBtn] });
}

function showCreateBranchDialog(fromHash) {
  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">Create a new branch from commit <code class="text-mono text-red">${escapeHtml(fromHash.slice(0,7))}</code></p>
    <div class="modal-field">
      <label>Branch Name</label>
      <input class="modal-input" id="new-branch-name" placeholder="branch-name" />
    </div>
  `;
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();
  const createBtn = document.createElement('button');
  createBtn.className = 'btn-medieval primary';
  createBtn.textContent = 'Create';
  createBtn.onclick = async () => {
    const name = $('#new-branch-name').value.trim();
    if (!name) { showToast('Name required', 'error'); return; }
    modal.hide();
    const r = await gs.rawCommand(['branch', name, fromHash]);
    if (handleResult(r, `Branch ${name} created`)) {
      await refreshBranches();
    }
  };
  modal.show({ title: 'Create Branch', body, footer: [cancelBtn, createBtn] });
}

// Show the stash creation dialog. opts.paths = optional array of paths to stash (else: all).
function showStashMenu(opts) {
  opts = opts || {};
  const paths = Array.isArray(opts.paths) ? opts.paths : null;
  const scope = paths
    ? (paths.length === 1 ? `1 file (${paths[0]})` : `${paths.length} files`)
    : 'all changes (staged + unstaged + untracked)';

  // Detect whether untracked files exist among the targeted paths
  const willStashUntracked = (() => {
    if (paths) {
      const untrackedSet = new Set(state.unstagedFiles.filter(f => f.status === 'untracked').map(f => f.path));
      return paths.some(p => untrackedSet.has(p));
    }
    return state.unstagedFiles.some(f => f.status === 'untracked');
  })();

  const pathsPreview = paths
    ? `<div class="modal-field"><label>Files</label><div style="font-family:var(--font-mono);font-size:12px;color:var(--text-dim);background:var(--bg);border:1px solid var(--border);padding:8px;max-height:120px;overflow-y:auto">${paths.slice(0, 30).map(p => escapeHtml(p)).join('<br>')}${paths.length > 30 ? `<br><span class="text-muted">…and ${paths.length - 30} more</span>` : ''}</div></div>`
    : '';

  const body = document.createElement('div');
  body.innerHTML = `
    <p class="modal-text">Stash <strong class="text-red">${escapeHtml(scope)}</strong> for safekeeping.</p>
    ${pathsPreview}
    <div class="modal-field">
      <label>Stash Message (optional)</label>
      <input class="modal-input" id="stash-msg" placeholder="WIP on feature" />
    </div>
    <label class="modal-checkbox">
      <input type="checkbox" id="stash-untracked" ${willStashUntracked ? 'checked' : ''} />
      Include untracked files
    </label>
  `;
  const cancelBtn = document.createElement('button');
  cancelBtn.className = 'btn-medieval';
  cancelBtn.textContent = 'Cancel';
  cancelBtn.onclick = () => modal.hide();
  const stashBtn = document.createElement('button');
  stashBtn.className = 'btn-medieval primary';
  stashBtn.innerHTML = '<span class="btn-icon">⚿</span> Stash';
  stashBtn.onclick = async () => {
    const msg = $('#stash-msg').value.trim();
    const includeUntracked = $('#stash-untracked').checked;
    modal.hide();
    const r = await withLoading('Stashing', () => gs.stash({
      message: msg || undefined,
      paths: paths || undefined,
      includeUntracked
    }));
    if (handleResult(r, paths ? `Stashed ${paths.length} file${paths.length === 1 ? '' : 's'}` : 'Stashed')) {
      clearMultiSelection();
      await refreshAll();
    }
  };
  modal.show({ title: paths ? 'Stash Selected Files' : 'Stash All Changes', body, footer: [cancelBtn, stashBtn] });
}

// ============================================
// COMMIT BUTTON & STAGE/UNSTAGE ALL
// ============================================
$('#commit-btn').onclick = () => commitChanges();
$('#commit-summary').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) commitChanges();
});

$('#stage-all-btn').onclick = () => runIndexOp({
  label: 'Staging all', command: 'git add .', key: 'stageAll',
  // The list only sizes the work (progress on a large add); main still runs `git add .`.
  run: () => gs.stageAll((state.unstagedFiles || []).map(f => f.path))
});

$('#unstage-all-btn').onclick = () => runIndexOp({
  label: 'Unstaging all', command: 'git reset HEAD', key: 'unstageAll', run: () => gs.unstageAll()
});

// ============================================
// CHANGES SEARCH
// ============================================
(() => {
  const input = $('#changes-search');
  const clearBtn = $('#changes-search-clear');
  if (!input) return;
  let debounceTimer = null;
  input.addEventListener('input', () => {
    clearBtn.classList.toggle('visible', !!input.value);
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      state.searchQuery = input.value;
      renderChanges();
    }, 100);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      input.value = '';
      state.searchQuery = '';
      clearBtn.classList.remove('visible');
      renderChanges();
    }
  });
  clearBtn.onclick = () => {
    input.value = '';
    state.searchQuery = '';
    clearBtn.classList.remove('visible');
    renderChanges();
    input.focus();
  };
})();

// ============================================
// SELECTION BAR ACTIONS
// ============================================
function getSelectedPaths(filterPrefix) {
  return [...state.multiSelected]
    .filter(k => !filterPrefix || k.startsWith(filterPrefix))
    .map(k => k.split(':').slice(1).join(':'));
}

$('#sel-stage').onclick = () => {
  const paths = getSelectedPaths('unstaged:');
  if (paths.length) stageFiles(paths);
};
$('#sel-unstage').onclick = () => {
  const paths = getSelectedPaths('staged:');
  if (paths.length) unstageFiles(paths);
};
const _selStashBtn = $('#sel-stash');
if (_selStashBtn) _selStashBtn.onclick = () => {
  const paths = getSelectedPaths('unstaged:');
  if (paths.length) showStashMenu({ paths });
};
$('#sel-discard').onclick = () => {
  const paths = getSelectedPaths('unstaged:');
  if (paths.length) discardFiles(paths);
};
const _selIgnoreBtn = $('#sel-ignore');
if (_selIgnoreBtn) _selIgnoreBtn.onclick = () => {
  // Ignore every selected path, regardless of staged/unstaged (a path can be in both).
  const paths = getSelectedPaths();
  if (paths.length) addPathsToGitignore(paths);
};
$('#sel-clear').onclick = () => {
  clearMultiSelection();
  renderChanges();
};

// Append the given working-tree paths to .gitignore (deduped), then refresh so newly
// ignored untracked files drop out of the list and the .gitignore edit appears.
async function addPathsToGitignore(paths) {
  const unique = [...new Set((paths || []).filter(Boolean))];
  if (!unique.length) return;
  const r = await withLoading('Updating .gitignore', () => gs.addToGitignore(unique));
  if (!r.ok) { showToast(r.error || 'Failed to update .gitignore', 'error', 6000); return; }
  const added = (r.data && r.data.added) || [];
  if (!added.length) showToast('Already in .gitignore', 'info');
  else showToast(`Added ${added.length} ${added.length === 1 ? 'entry' : 'entries'} to .gitignore`, 'success');
  await refreshAll();
}

// Section header "Stash All Unstaged" button
const _stashUnstagedBtn = $('#stash-unstaged-btn');
if (_stashUnstagedBtn) _stashUnstagedBtn.onclick = () => {
  // Stash all unstaged file paths
  const paths = state.unstagedFiles.map(f => f.path);
  if (!paths.length) { showToast('No unstaged changes', 'error'); return; }
  showStashMenu({ paths });
};

// ============================================
// AUTO-REFRESH ON WINDOW FOCUS
// ============================================
(() => {
  let focusRefreshTimer = null;
  let lastRefresh = 0;
  function scheduleFocusRefresh() {
    // Only refresh if a repo is open
    if (!state.repo) return;
    // Don't refresh if a modal is open (could disrupt user input)
    if (!$('#modal-overlay').classList.contains('hidden')) return;
    // Don't yank focus or interrupt active typing in the commit fields or search
    const active = document.activeElement;
    if (active && (active.id === 'commit-summary' || active.id === 'commit-description' || active.id === 'changes-search')) {
      // Still refresh, but only the lists/log — we skip nothing, since renderChanges preserves the input
      // The render functions don't touch input values, so this is actually fine.
    }
    // Throttle: at most one auto-refresh every 1.5 seconds
    const now = Date.now();
    if (now - lastRefresh < 1500) return;
    lastRefresh = now;
    // Debounce slightly so we coalesce rapid focus/blur cycles
    clearTimeout(focusRefreshTimer);
    focusRefreshTimer = setTimeout(() => {
      refreshAll().catch(err => console.error('Auto-refresh failed:', err));
    }, 150);
  }
  // Listen to main-process event (window focused)
  if (gs.onWindowFocus) gs.onWindowFocus(scheduleFocusRefresh);
  // Fallback DOM event for in-window focus return
  window.addEventListener('focus', scheduleFocusRefresh);
  // Also when the tab/document becomes visible (e.g., after being hidden)
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) scheduleFocusRefresh();
  });
})();

// ============================================
// TABS
// ============================================
$$('.tab').forEach(tab => {
  tab.onclick = () => {
    const target = tab.dataset.tab;
    state.currentTab = target;
    $$('.tab').forEach(t => t.classList.toggle('active', t === tab));
    $$('.tab-panel').forEach(p => p.classList.toggle('active', p.dataset.panel === target));
    // Lazy-load tab data on first visit and on switch
    if (target === 'graph') refreshGraph();
    else if (target === 'branches') renderBranchesTab();
    else if (target === 'history') renderHistory();
    // The forge tab is network-backed, so it loads on visit and never on a plain refresh.
    else if (target === 'forge' && typeof openForgeTab === 'function') openForgeTab();
  };
});

// ============================================
// DIFF VIEW MODE TOGGLE (unified / split) — applies everywhere the diff is shown
// ============================================
// Restore saved mode before any diff renders.
try {
  const saved = localStorage.getItem('gitgood:diff-mode');
  if (saved === 'split' || saved === 'unified') state.diffMode = saved;
} catch (err) {}

function setDiffMode(mode) {
  if (mode !== 'unified' && mode !== 'split') return;
  if (mode === state.diffMode) return;
  state.diffMode = mode;
  try { localStorage.setItem('gitgood:diff-mode', mode); } catch (err) {}
  // Reflect on every toggle currently on screen.
  document.querySelectorAll('.diff-view-toggle .diff-view-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.diffmode === mode));

  // Re-render the Changes-tab diff for ITS currently-selected file. We deliberately do
  // NOT use the shared _lastDiff here — that global is overwritten by commit diffs in
  // the Graph/History tabs, which previously caused the Changes tab to show a commit's
  // diff after viewing one. selectFile re-fetches the correct file in the new mode.
  const changesDiffEl = document.getElementById('diff-content');
  if (changesDiffEl) {
    if (state.selectedFile) {
      const prev = changesDiffEl.scrollTop;
      // selectFile is async (re-fetches the diff); restore scroll once it settles.
      Promise.resolve(selectFile(state.selectedFile, state.selectedFileStaged))
        .then(() => { try { changesDiffEl.scrollTop = prev; } catch (e) {} });
    }
    // If no file is selected in the Changes tab, leave its empty-state as-is.
  }

  // For the Graph/History commit previews, re-render ONLY the currently-selected file's
  // diff in place — this preserves the selected file and the scroll positions instead of
  // rebuilding the whole detail pane (which reset to the first file).
  const graphDiff = document.getElementById('graph-diff-content');
  if (graphDiff && !rerenderActiveCommitFile(graphDiff) && state.selectedGraphHash) {
    const c = ((state.graph && state.graph.commits) || []).find(x => x.hash === state.selectedGraphHash);
    if (c) renderGraphDetail(c);
  }
  const histDiff = document.getElementById('hist-diff-content');
  if (histDiff && !rerenderActiveCommitFile(histDiff) && state.selectedCommit) {
    const d = (_historyDetailDiff && _historyDetailDiff.hash === state.selectedCommit.hash)
      ? _historyDetailDiff.details : null;
    renderHistoryDetail(state.selectedCommit, d);
  }

  // The Forge tab's Files pane renders a request's changes through this same pipeline,
  // and already holds the patches, so it re-renders in place without another API call.
  if (typeof rerenderForgeFiles === 'function') rerenderForgeFiles();

  // Keep the pop-out window in sync if it's open.
  refreshPopoutDiff();
}

// One delegated listener handles every diff-view toggle (Changes pane + Graph/History
// detail headers + the popout header), since those headers are re-created dynamically.
document.addEventListener('click', (e) => {
  // The whitespace toggle also appears on the notice inside the diff body, which is a
  // .dhunk-btn rather than a .diff-view-btn — match on the data attribute so one handler
  // covers both.
  const wsBtn = e.target.closest('[data-diffws]');
  if (wsBtn) { e.preventDefault(); e.stopPropagation(); toggleDiffWhitespace(); return; }
  const btn = e.target.closest('.diff-view-btn');
  if (!btn) return;
  if (btn.dataset.diffpopout) { openDiffPopout(); return; }
  if (btn.dataset.diffprops) { if (typeof toggleFileProps === 'function') toggleFileProps(); return; }
  setDiffMode(btn.dataset.diffmode);
});

// Restore the persisted whitespace preference before the first diff renders.
try {
  if (localStorage.getItem('gitgood:diff-ws') === '1') state.diffIgnoreWhitespace = true;
} catch (err) {}

// Flip -w on or off. Every diff has to be REFETCHED (not just re-rendered) because the
// flag changes what git emits, so this reuses the same repaint paths as setDiffMode.
function toggleDiffWhitespace() {
  state.diffIgnoreWhitespace = !state.diffIgnoreWhitespace;
  try { localStorage.setItem('gitgood:diff-ws', state.diffIgnoreWhitespace ? '1' : '0'); } catch (err) {}
  document.querySelectorAll('.diff-view-toggle .diff-view-btn[data-diffws]').forEach(b =>
    b.classList.toggle('active', state.diffIgnoreWhitespace));

  // Turning it on invalidates any line selection — those indices belong to the other diff.
  if (typeof partialStagingReset === 'function') partialStagingReset();

  repaintAllDiffs();
  showToast(state.diffIgnoreWhitespace
    ? 'Ignoring whitespace-only changes'
    : 'Showing whitespace changes', 'info', 2500);
}

// Refetch and repaint every diff currently on screen. Shared by the whitespace toggle and
// the syntax-highlighting preference.
function repaintAllDiffs() {
  const changesDiffEl = document.getElementById('diff-content');
  if (changesDiffEl && state.selectedFile) {
    const prev = changesDiffEl.scrollTop;
    Promise.resolve(selectFile(state.selectedFile, state.selectedFileStaged))
      .then(() => { try { changesDiffEl.scrollTop = prev; } catch (e) {} });
  }

  // Commit previews cache their diff per whitespace mode, so re-selecting refetches.
  const graphDiff = document.getElementById('graph-diff-content');
  if (graphDiff && state.selectedGraphHash) {
    const c = ((state.graph && state.graph.commits) || []).find(x => x.hash === state.selectedGraphHash);
    if (c && typeof renderGraphDetail === 'function') {
      getCommitDetails(c.hash).then(d => renderGraphDetail(c, d)).catch(() => {});
    }
  }
  if (document.getElementById('hist-diff-content') && state.selectedCommit) {
    const sel = state.selectedCommit;
    getCommitDetails(sel.hash).then(d => renderHistoryDetail(sel, d)).catch(() => {});
  }

  // The blame overlay's file-history pane, if it's open on a commit.
  if (typeof blameView !== 'undefined' && blameView.selectedHash &&
      document.getElementById('fh-diff')) {
    if (typeof selectFileHistoryCommit === 'function') selectFileHistoryCommit(blameView.selectedHash);
  }

  refreshPopoutDiff();
}

// ============================================
// POP-OUT DIFF VIEWER — a large overlay with its own file list + filter + diff area,
// independent of the panel grid. Works for the Changes tab and for commit previews.
// ============================================
// Build the popout's model: a list of files and a way to render each one's diff.
// The model is chosen by the ACTIVE TAB, not by whatever diff DOM happens to exist —
// otherwise a previously-viewed commit (whose .cfile-browser stays in the hidden
// Graph/History panel) would hijack the Changes tab's pop-out.
function buildPopoutModel() {
  const tab = state.currentTab || 'graph';

  // Changes tab → working-tree files (staged + unstaged), diff fetched on demand.
  if (tab === 'changes') {
    const staged = (state.stagedFiles || []).map(f => ({ ...f, staged: true }));
    const unstaged = (state.unstagedFiles || []).map(f => ({ ...f, staged: false }));
    const files = staged.concat(unstaged);
    if (!files.length) return null;
    return {
      kind: 'changes',
      label: 'Working tree changes',
      files: files.map(f => ({ path: f.path, status: f.status, staged: f.staged })),
      render: async (file, into) => {
        into.innerHTML = '<div class="empty-state"><span class="loading"></span></div>';
        const wsOpts = { ignoreWhitespace: !!state.diffIgnoreWhitespace };
        const result = file.staged ? await gs.diffStaged(file.path, wsOpts) : await gs.diffUnstaged(file.path, wsOpts);
        if (!result.ok) { into.innerHTML = `<div class="empty-state"><p class="text-red">${escapeHtml(result.error)}</p></div>`; return; }
        if (!result.data || !result.data.trim()) {
          if (!file.staged) {
            const html = await untrackedFileHtml(file.path);
            if (html !== null) { into.innerHTML = html; return; }
          }
          into.innerHTML = '<div class="empty-state"><p>No textual differences (binary or empty).</p></div>';
          return;
        }
        const full = file.staged
          ? await popoutFullFile('INDEX', 'HEAD', file.path)
          : await popoutFullFile('WORKTREE', 'INDEX', file.path);
        into.innerHTML = full.notice + renderDiff(result.data, {
          filePath: file.path,
          imageRevs: file.staged ? { oldRev: 'HEAD', newRev: 'INDEX' } : { oldRev: 'INDEX', newRev: 'WORKTREE' },
          fullFileLines: full.lines,
          fullFileOldLines: full.oldLines,
          fullFile: _popoutFullFile
        });
        hydrateImageDiffs(into);
        if (full.lines) popoutScrollToFirstChange(into);
      }
    };
  }

  // Graph / History tab → reuse the active commit file browser's in-memory diffs.
  const detailId = tab === 'history' ? 'history-detail' : 'graph-detail';
  const detail = document.getElementById(detailId);
  let owner = detail ? detail.querySelector('.cfile-browser') : null;
  while (owner && !owner._cfiles) owner = owner.parentElement;
  if (owner && owner._cfiles && owner._cfiles.length) {
    const opts = owner._cfileOpts || {};
    return {
      kind: 'commit',
      hash: opts.hash,
      label: opts.hash ? `Commit ${String(opts.hash).slice(0,7)}` : 'Commit changes',
      // `_cf` is the browser's own file object: in a commit too large to load at once, a
      // file may not have its diff yet, and fetching it fills the browser's copy as well.
      files: owner._cfiles.map(f => ({ path: f.path, status: f.status, _cf: f })),
      render: async (file, into) => {
        try {
          if (file._cf.lazy) into.innerHTML = '<div class="empty-state"><span class="loading"></span></div>';
          await ensureCommitFileDiff(file._cf, opts.hash);
          const full = opts.hash
            ? await popoutFullFile(opts.hash, opts.hash + '^', file.path)
            : { lines: null, oldLines: null, notice: '' };
          into.innerHTML = full.notice + renderDiff(file._cf.diff, Object.assign(commitFileRenderOpts(opts, file._cf), {
            fullFileLines: full.lines,
            fullFileOldLines: full.oldLines,
            fullFile: _popoutFullFile
          }));
          hydrateImageDiffs(into);
          if (full.lines) popoutScrollToFirstChange(into);
        }
        catch (e) { into.innerHTML = `<div class="empty-state"><p class="text-red">${escapeHtml(e.message||String(e))}</p></div>`; }
      }
    };
  }
  return null;
}

let _popoutModel = null;
let _popoutActivePath = null;
// "Full file": draw the rest of the file, ghosted, around the hunks — in unified view from
// the new side, in split view each side from its own file. It stays on across files until
// clicked again.
let _popoutFullFile = false;

// One side of the file at `rev`, as lines, or a reason it can't be shown.
async function popoutFileLines(rev, filePath) {
  const r = await gs.fileText({ rev, path: filePath });
  if (!r.ok) return { why: r.error };
  const d = r.data || {};
  if (!d.exists) return { why: 'the file does not exist on this side (deleted).' };
  if (d.binary) return { why: 'binary content.' };
  if (d.tooLarge) return { why: 'the file is too large.' };
  if (d.lfsMissing) return { why: 'the LFS object has not been downloaded.' };
  const lines = String(d.text).split(/\r?\n/);
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return { lines };
}

// The diff options full-file mode adds: the new side's lines (which place the gaps) and, in
// split view, the old side's. Anything that can't be shown (deleted, binary, too large, LFS
// object not downloaded) yields a notice and the plain diff instead. A missing old side
// (a root commit's parent) only costs the left column its own text — it falls back to the
// new side's, which outside the hunks is the same line.
async function popoutFullFile(rev, oldRev, filePath) {
  if (!_popoutFullFile) return { lines: null, oldLines: null, notice: '' };
  const split = state.diffMode === 'split';
  const [nw, old] = await Promise.all([
    popoutFileLines(rev, filePath),
    split && oldRev ? popoutFileLines(oldRev, filePath) : Promise.resolve({})
  ]);
  if (!nw.lines) {
    return { lines: null, oldLines: null,
      notice: `<div class="diff-notice">${escapeHtml('Full file unavailable: ' + nw.why)}</div>` };
  }
  return { lines: nw.lines, oldLines: old.lines || null, notice: '' };
}

// With the whole file drawn, the change may be thousands of lines down — land on it.
function popoutScrollToFirstChange(into) {
  const first = into.querySelector(
    '.diff-line.hunk, .diff-line.add, .diff-line.del, .dsplit-meta, .dsplit-side.add, .dsplit-side.del');
  if (first) {
    into.scrollTop += first.getBoundingClientRect().top - into.getBoundingClientRect().top - 60;
  }
}

function syncPopoutFullFileBtn() {
  const btn = document.getElementById('diff-popout-fullfile');
  if (!btn) return;
  btn.classList.toggle('active', _popoutFullFile);
  btn.title = _popoutFullFile
    ? 'Hide the rest of the file'
    : 'Show the rest of the file around the changes (ghosted)';
}

function renderPopoutFileList() {
  const listEl = document.getElementById('diff-popout-filelist');
  const filterEl = document.getElementById('diff-popout-filter');
  if (!listEl || !_popoutModel) return;
  const q = (filterEl && filterEl.value.trim().toLowerCase()) || '';
  const terms = q.split(/\s+/).filter(Boolean);
  const matches = (p) => terms.every(t => p.toLowerCase().includes(t));
  listEl.innerHTML = '';
  const shown = _popoutModel.files.filter(f => !terms.length || matches(f.path));
  if (!shown.length) {
    listEl.innerHTML = `<li class="file-empty">${q ? 'No matches for "'+escapeHtml(q)+'"' : 'No files'}</li>`;
    return;
  }
  const letterFor = (s) => ({ added:'A', modified:'M', deleted:'D', renamed:'R', conflicted:'!', untracked:'U' })[s] || 'M';
  shown.forEach(f => {
    const li = document.createElement('li');
    li.className = 'file-item' + (f.path === _popoutActivePath ? ' selected' : '');
    li.innerHTML = `
      <div class="file-status ${f.status || 'modified'}">${letterFor(f.status)}</div>
      <div class="file-path" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</div>`;
    li.onclick = () => selectPopoutFile(f);
    // Same menu as the commit preview's file list. The popout selects one file at a time,
    // so the menu always targets just the row that was right-clicked.
    if (_popoutModel.kind === 'commit' && _popoutModel.hash) {
      const hash = _popoutModel.hash;
      li.oncontextmenu = (e) => {
        e.preventDefault();
        e.stopPropagation();
        showCommitFileContextMenu(hash, [f.path], f.path, e.pageX, e.pageY,
                                  { beforeDialog: closeDiffPopout });
      };
    }
    listEl.appendChild(li);
  });
}

async function selectPopoutFile(file) {
  _popoutActivePath = file.path;
  const content = document.getElementById('diff-popout-content');
  const label = document.getElementById('diff-popout-label');
  if (label) label.textContent = file.path;
  // Update selected visual without a full re-render
  document.querySelectorAll('#diff-popout-filelist .file-item').forEach(el =>
    el.classList.toggle('selected', el.querySelector('.file-path')?.getAttribute('title') === file.path));
  if (content && _popoutModel) await _popoutModel.render(file, content);
}

function openDiffPopout() {
  const model = buildPopoutModel();
  if (!model) { showToast('No changes to view', 'info', 2500); return; }
  _popoutModel = model;
  // Pick the currently-selected file if we can identify it, else the first file.
  let initial = model.files[0];
  if (model.kind === 'changes' && state.selectedFile) {
    const found = model.files.find(f => f.path === state.selectedFile);
    if (found) initial = found;
  } else {
    // commit: try the active cfile-item
    const active = document.querySelector('.cfile-item.active .cfile-path, .cfile-item.active');
    if (active) {
      const path = (active.textContent || '').trim();
      const found = model.files.find(f => path.includes(f.path));
      if (found) initial = found;
    }
  }
  _popoutActivePath = initial ? initial.path : null;

  const filterEl = document.getElementById('diff-popout-filter');
  if (filterEl) {
    filterEl.value = '';
    filterEl.oninput = () => renderPopoutFileList();
    filterEl.onkeydown = (e) => { if (e.key === 'Escape') { e.stopPropagation(); filterEl.value=''; renderPopoutFileList(); } };
  }
  // Sync mode buttons
  document.querySelectorAll('#diff-popout-toggle .diff-view-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.diffmode === state.diffMode));
  syncPopoutFullFileBtn();

  renderPopoutFileList();
  if (initial) selectPopoutFile(initial);

  const overlay = document.getElementById('diff-popout-overlay');
  if (overlay) overlay.classList.remove('hidden');
  document.body.classList.add('diff-popout-open');
  setTimeout(() => { const f = document.getElementById('diff-popout-filter'); if (f) f.focus(); }, 40);
}

function closeDiffPopout() {
  const overlay = document.getElementById('diff-popout-overlay');
  if (overlay) overlay.classList.add('hidden');
  document.body.classList.remove('diff-popout-open');
  _popoutModel = null;
  _popoutActivePath = null;
}

// Re-render the currently shown popout file (e.g. after a Unified/Split change).
function refreshPopoutDiff() {
  if (!_popoutModel || !_popoutActivePath) return;
  const overlay = document.getElementById('diff-popout-overlay');
  if (!overlay || overlay.classList.contains('hidden')) return;
  const file = _popoutModel.files.find(f => f.path === _popoutActivePath);
  const content = document.getElementById('diff-popout-content');
  if (file && content) _popoutModel.render(file, content);
  document.querySelectorAll('#diff-popout-toggle .diff-view-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.diffmode === state.diffMode));
  syncPopoutFullFileBtn();
}

(() => {
  const closeBtn = document.getElementById('diff-popout-close');
  if (closeBtn) closeBtn.onclick = () => closeDiffPopout();
  const fullBtn = document.getElementById('diff-popout-fullfile');
  if (fullBtn) fullBtn.onclick = () => {
    _popoutFullFile = !_popoutFullFile;
    syncPopoutFullFileBtn();
    refreshPopoutDiff();
  };
  const overlay = document.getElementById('diff-popout-overlay');
  // Note: intentionally NOT closing on backdrop click — only the Close button or Esc.
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const ov = document.getElementById('diff-popout-overlay');
      if (ov && !ov.classList.contains('hidden')) { e.preventDefault(); closeDiffPopout(); }
    }
  });
})();

// Clean up the persistence key from the earlier Expand build.
try { localStorage.removeItem('gitgood:diff-focus'); } catch (e) {}

// Reflect the restored mode on any static toggle present at load (the Changes header).
(() => {
  document.querySelectorAll('.diff-view-toggle .diff-view-btn').forEach(b =>
    b.classList.toggle('active', b.dataset.diffmode === state.diffMode));
})();


// ============================================
// SIDEBAR TOGGLE (whole panel, horizontal) — frees width for the main content
// ============================================
const SIDEBAR_COLLAPSE_KEY = 'gitgood:sidebar-collapsed';
function setSidebarCollapsed(collapsed) {
  const workspace = document.querySelector('.workspace');
  if (!workspace) return;
  workspace.classList.toggle('sidebar-collapsed', collapsed);
  document.body.classList.toggle('sidebar-is-collapsed', collapsed);
  const btn = document.getElementById('sidebar-toggle');
  if (btn) btn.title = collapsed ? 'Expand sidebar (Ctrl+B)' : 'Collapse sidebar (Ctrl+B)';
  try { localStorage.setItem(SIDEBAR_COLLAPSE_KEY, collapsed ? '1' : '0'); } catch (e) {}
}
function toggleSidebar() {
  const workspace = document.querySelector('.workspace');
  if (!workspace) return;
  setSidebarCollapsed(!workspace.classList.contains('sidebar-collapsed'));
}
(() => {
  const btn = document.getElementById('sidebar-toggle');
  if (btn) btn.onclick = toggleSidebar;
  // Restore persisted state
  let collapsed = false;
  try { collapsed = localStorage.getItem(SIDEBAR_COLLAPSE_KEY) === '1'; } catch (e) {}
  if (collapsed) setSidebarCollapsed(true);
  // Keyboard shortcut: Ctrl/Cmd + B
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === 'b' || e.key === 'B')) {
      e.preventDefault();
      toggleSidebar();
    }
  });
})();


const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const simpleGit = require('simple-git');

// Pure helpers live in ./lib so they can be unit-tested without Electron (`npm test`).
// Everything here keeps its original name, so call sites read exactly as they did.
const { pathspecFits, forEachPathChunk, withPathspecFile } = require('./lib/pathspec');
const { partialPickMessage, applyFailureHelp, rewritePlan } = require('./lib/partial-pick');
const { parsePushPorcelain } = require('./lib/push-porcelain');
const { parseWorktreeList } = require('./lib/worktree-list');
const { templateList: gitignoreTemplateList, buildGitignore, findUnityProjects } = require('./lib/gitignore-templates');
const { FORGE_PAGE_SIZE, forgePageInfo } = require('./lib/forge-paging');
const { smartKind, parseLfsPointer, parseUnityYaml, referencedGuids, changedValueGuids, diffUnity, hierarchyNodeOf } = require('./lib/smart-diff');
const { parseTextureImport, diffTextureImport, applyTextureChanges } = require('./lib/texture-import');
const { setUnityValues, objectDocs, docLabel, multiAssetRows, multiAllProps, hasDocs, fileObjectList, metaComponents } = require('./lib/unity-edit');
const fprops = require('./lib/file-props');
const { mergeUnityYaml } = require('./lib/unity-merge');
const { lfsOptOutPattern, appendLfsOptOuts } = require('./lib/lfs-optout');
const { trimDiffForPrompt, buildCommitSuggestPrompt, parseCommitSuggestion } = require('./lib/commit-suggest');
const { lastPushFromReflog, recentPushedBranches, parseMergeTargets, mergedIntoTarget } = require('./lib/recent-pushes');
const ce = require('./lib/change-export');
const { createTransferMonitor } = require('./lib/transfer-monitor');
const { parseProgressLine, describeTransfer } = require('./lib/transfer-progress');
const stageProgress = require('./lib/stage-progress');
const { parseUnmergedPaths } = require('./lib/unmerged');
const { operationInProgress, rebaseInProgress, resolveGitDir, commonGitDir, externalGitWatches } = require('./lib/git-dir');
const { planRebase, lastDoneHash, dropSkipped, rebaseEditorScript, MESSAGES_FILE } = require('./lib/rebase-messages');

// Disable hardware acceleration issues on some systems
app.commandLine.appendSwitch('disable-features', 'OutOfBlinkCors');

let mainWindow;
let currentRepoPath = null;
let git = null;

// Persist last opened repo
const settingsPath = path.join(app.getPath('userData'), 'gitgood-settings.json');

function loadSettings() {
  try {
    if (fs.existsSync(settingsPath)) {
      return JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
    }
  } catch (e) {
    console.error('Failed to load settings:', e);
  }
  return { recentRepos: [] };
}

function saveSettings(settings) {
  try {
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  } catch (e) {
    console.error('Failed to save settings:', e);
  }
}

function addRecentRepo(repoPath) {
  const settings = loadSettings();
  settings.recentRepos = settings.recentRepos || [];
  settings.recentRepos = settings.recentRepos.filter(p => p !== repoPath);
  settings.recentRepos.unshift(repoPath);
  settings.recentRepos = settings.recentRepos.slice(0, 10);
  saveSettings(settings);
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1400,
    height: 880,
    minWidth: 1100,
    minHeight: 680,
    backgroundColor: '#0a0606',
    title: 'GitGood',
    icon: path.join(__dirname, '..', 'assets', 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    },
    show: false
  });

  mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'index.html'));

  // Allow the Local Font Access API (used to list installed fonts for the font picker);
  // deny everything else by default. The renderer falls back to canvas detection if
  // this is unavailable, so denial is harmless.
  try {
    const ses = mainWindow.webContents.session;
    ses.setPermissionRequestHandler((wc, permission, callback) => {
      callback(permission === 'local-fonts');
    });
    if (ses.setPermissionCheckHandler) {
      ses.setPermissionCheckHandler((wc, permission) => permission === 'local-fonts');
    }
  } catch (e) { /* non-fatal */ }

  // Open DevTools when launched with --dev flag, or if env var is set
  if (process.argv.includes('--dev') || process.env.GITGOOD_DEBUG) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }

  // Also log preload errors so we can see them in the terminal
  mainWindow.webContents.on('preload-error', (event, preloadPath, error) => {
    console.error('[PRELOAD ERROR]', preloadPath, error);
  });

  mainWindow.webContents.on('render-process-gone', (event, details) => {
    console.error('[RENDERER CRASHED]', details);
    // If the renderer was killed (usually OOM from a huge diff), try to recover
    // by reloading. The user loses unsaved input but at least gets a working window
    // back instead of a black screen.
    if (details && (details.reason === 'crashed' || details.reason === 'oom' || details.reason === 'killed')) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.reload(); } catch (e) { /* nothing else to do */ }
      }
    }
  });

  mainWindow.webContents.on('unresponsive', () => {
    console.warn('[RENDERER UNRESPONSIVE] — will recover when idle');
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow.show();
  });

  // Notify renderer when the app regains focus so it can auto-refresh
  mainWindow.on('focus', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('window-focused');
    }
  });

  // Remove the default menu but keep a minimal one
  const menu = Menu.buildFromTemplate([
    {
      label: 'File',
      submenu: [
        {
          label: 'Open Repository',
          accelerator: 'CmdOrCtrl+O',
          click: () => mainWindow.webContents.send('menu-open-repo')
        },
        {
          label: 'Clone Repository',
          accelerator: 'CmdOrCtrl+Shift+O',
          click: () => mainWindow.webContents.send('menu-clone-repo')
        },
        { type: 'separator' },
        { role: 'quit' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' }
      ]
    },
    {
      label: 'Help',
      submenu: [
        {
          label: 'About GitGood',
          click: () => mainWindow.webContents.send('menu-about')
        }
      ]
    }
  ]);
  Menu.setApplicationMenu(menu);
}

app.whenReady().then(createWindow);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// ============================================
// IPC HANDLERS — Git operations
// ============================================

// simple-git blocks GIT_SSH_COMMAND by default for safety. Since our SSH key path comes
// from the user's own file picker (not an untrusted source), we opt-in to allow it.
//
// core.quotePath=false: by default git prints any path with a byte over 0x7f as a quoted
// octal escape ("\316\261.txt" for "α.txt"), in every listing and diff header, so a Greek
// or accented file name reaches the UI as gibberish — and as a path no other git command
// accepts back. Only those bytes are affected: a path with a quote, tab or newline is still
// quoted. Passed as `-c`, which simple-git allows; GIT_CONFIG_COUNT in the env is guarded.
const SG_CONFIG = ['core.quotePath=false'];
const SG_OPTS = { config: SG_CONFIG, unsafe: { allowUnsafeSshCommand: true } };

// Environment variables simple-git refuses to be handed through `.env()` — an editor,
// pager, askpass or ssh command taken from the environment is arbitrary code execution —
// failing with 'Use of "EDITOR" is not permitted without enabling allowUnsafeEditor'.
// Any that merely happen to be set on the user's machine (Git Bash sets several, and
// EDITOR is common) would abort every command given a copied process.env. The list
// mirrors @simple-git/argv-parser, which matches names case-insensitively, and grew in
// 3.3x: plain EDITOR, PAGER, PREFIX and GIT_EXEC_PATH are all on it. The inherited
// process.env (no `.env()` call) is not checked, so ordinary commands never hit this.
const SIMPLE_GIT_GUARDED_ENV = new Set([
  'editor', 'git_editor', 'git_sequence_editor',
  'pager', 'git_pager',
  'git_askpass', 'ssh_askpass',
  'git_ssh', 'git_ssh_command', 'git_proxy_command',
  'git_external_diff', 'git_template_dir', 'git_exec_path', 'prefix',
  'git_config', 'git_config_global', 'git_config_system', 'git_config_count'
]);

// A copy of `env` without the guarded variables (and the GIT_CONFIG_KEY_n/VALUE_n pairs
// GIT_CONFIG_COUNT would have pointed at). `keep` exempts names the instance has been
// explicitly allowed, such as GIT_SSH_COMMAND under SG_OPTS.
function withoutGuardedEnv(env, keep) {
  const kept = new Set((keep || []).map(k => k.toLowerCase()));
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    const lk = k.toLowerCase().trim();
    if (!kept.has(lk) && (SIMPLE_GIT_GUARDED_ENV.has(lk) || /^git_config_(key|value)_\d+$/.test(lk))) continue;
    out[k] = v;
  }
  return out;
}

function makeGit(dir) {
  return simpleGit({ baseDir: dir, ...SG_OPTS });
}

// Emit a git operation progress event to the renderer. simple-git's progress
// callback fires with { method, stage, progress, processed, total } where progress
// is 0-100. We forward a normalized payload the renderer can render as a bar.
function emitOpProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('op:progress', payload); } catch (e) {}
  }
}

// Build a git instance that reports transfer progress for the current repo.
// Used for clone/pull/push/fetch where git emits "Receiving objects: NN%" etc.
function makeProgressGit(dir) {
  return simpleGit({
    baseDir: dir,
    ...SG_OPTS,
    progress({ method, stage, progress, processed, total }) {
      emitOpProgress({ method, stage, progress, processed, total, active: true });
    }
  });
}

// What setting GIT_LFS_PROGRESS for a push requires: simple-git can only add a variable by
// being handed the whole environment, and it vets one it was handed (see
// SIMPLE_GIT_GUARDED_ENV) where it ignores the inherited one. These allow the user's own
// askpass/editor/pager/proxy through, exactly as they reach git when inherited. The guards
// on *arguments* (--receive-pack and friends) are separate flags and stay on.
const TRANSFER_UNSAFE = {
  allowUnsafeSshCommand: true, allowUnsafeAskPass: true, allowUnsafeEditor: true,
  allowUnsafePager: true, allowUnsafeGitProxy: true, allowUnsafeConfigPaths: true,
  allowUnsafeDiffExternal: true, allowUnsafeTemplateDir: true
};

// Run a push/pull/fetch with its progress and time left streamed to the status bar (see
// lib/transfer-monitor.js). `run` gets a git instance bound to the current repository and
// must pass --progress itself, since simple-git's own progress plugin is not used: it
// reports object counts only, drops the sizes, and knows nothing of LFS.
// A git error with the progress meter's lines taken out ("Updating files:  40% (…)" repeated
// up to the failure). Anything that is not a meter line stays, in order.
function withoutProgressLines(error) {
  const text = Buffer.isBuffer(error) ? error.toString('utf8') : String((error && error.message) || error);
  const lines = text.split(/\r\n|\r|\n/);
  const kept = lines.filter(l => !parseProgressLine(l.trim()));
  // Nothing to take out, or nothing but the meter: leave the error exactly as it was.
  if (kept.length === lines.length || !kept.join('').trim()) return error;
  return Buffer.from(kept.join('\n').trim());
}

// opts.keepLabel: the bar keeps the caller's label ("Checking out main") and only gains the
// percentage and time left, instead of being renamed after git's stage.
async function runTransfer(method, kind, opts, run) {
  const cwd = currentRepoPath;
  const keepLabel = !!(opts && opts.keepLabel);
  const monitor = createTransferMonitor({
    cwd, kind, ...opts,
    emit: s => emitOpProgress({
      method, stage: s.stage, progress: s.pct == null ? undefined : s.pct, active: true, keepLabel,
      transfer: { text: s.text, title: s.title }
    })
  });
  const g = simpleGit({
    baseDir: cwd, config: SG_CONFIG, unsafe: TRANSFER_UNSAFE,
    // simple-git only sees a failure when git exits non-zero *and* wrote to stderr, so one
    // explained on stdout (a conflicted pull, a hook that refuses quietly) reads as success.
    // --progress puts git's meter into stderr too; it is no part of the reason for a failure.
    errors: (error, r) => error ? withoutProgressLines(error)
      : (r.exitCode
        ? new Error(Buffer.concat(r.stdOut).toString('utf8').trim() || `git exited with code ${r.exitCode}`)
        : undefined)
  });
  g.outputHandler((_cmd, _stdout, stderr) => stderr.on('data', monitor.onStderr));
  // Config passed through the environment is vetted key by key; leave that case inherited
  // and go without upload progress rather than risk refusing the push.
  if (monitor.env && !process.env.GIT_CONFIG_COUNT) g.env({ ...process.env, ...monitor.env });
  try {
    await monitor.begin();
    return await run(g);
  } finally {
    monitor.stop();
    emitOpProgress({ active: false, done: true });
  }
}

function ensureGit() {
  if (!git || !currentRepoPath) {
    throw new Error('No repository opened. Open or clone a repository first.');
  }
  return git;
}

// simple-git returns rich class instances (StatusSummary, BranchSummaryResult, etc.)
// that have methods on their prototype. Electron's IPC structured clone cannot
// serialize methods, so we round-trip through JSON to get a plain serializable object.
function serialize(value) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  try {
    return JSON.parse(JSON.stringify(value));
  } catch (e) {
    return String(value);
  }
}

function wrap(fn) {
  return async (...args) => {
    try {
      const result = await fn(...args);
      return { ok: true, data: serialize(result) };
    } catch (err) {
      // Provide friendlier error messages for common SSH/auth issues
      let msg = err.message || String(err);
      if (/Host key verification failed/i.test(msg)) {
        msg = 'SSH host key verification failed. Run `ssh -T git@<host>` once in a terminal to accept the host key, then try again.\n\nOriginal error: ' + msg;
      } else if (/Permission denied \(publickey\)/i.test(msg)) {
        msg = 'SSH authentication failed (publickey).\n• Ensure your SSH key is added to your ssh-agent (`ssh-add ~/.ssh/id_rsa`) or registered with your git host.\n• On Windows, make sure the OpenSSH Agent service is running.\n\nOriginal error: ' + msg;
      } else if (/could not read Username|Authentication failed/i.test(msg)) {
        msg = 'HTTPS authentication failed.\n• Use a Personal Access Token as the password (not your account password).\n• Or set up a git credential helper.\n\nOriginal error: ' + msg;
      } else if (/Could not resolve host|unable to access/i.test(msg)) {
        msg = 'Network error: could not reach the remote host. Check your internet connection and the URL.\n\nOriginal error: ' + msg;
      } else if (/gpg failed to sign|failed to write commit object|error: cannot run gpg|Inappropriate ioctl for device/i.test(msg)) {
        // Signing failures reach here from commit, tag, merge and rebase alike. The usual
        // cause is a passphrase prompt with nowhere to appear — see signingErrorHelp.
        const help = typeof signingErrorHelp === 'function' ? signingErrorHelp(msg) : '';
        msg = 'The commit could not be signed.\n\n' + (help ? help + '\n\n' : '') + 'Original error: ' + msg;
      } else if (/spawn[^\n]*ENOENT/i.test(msg)) {
        // Node could not start the process at all. Matched on the message rather than
        // err.code because simple-git rethrows as a GitError whose `code` is undefined —
        // the errno survives only in the text. "spawn" is what separates this from git
        // itself reporting a missing file, which never uses that word.
        msg = 'Git could not be started — it is either not installed or not on your PATH.\n'
            + '• Check with `git --version` in a terminal.\n'
            + '• Install it from https://git-scm.com/downloads, then restart GitGood.\n\nOriginal error: ' + msg;
      } else if (/spawn[^\n]*ENAMETOOLONG/i.test(msg)) {
        // The command line passed the OS limit (32767 characters on Windows) before git
        // ran, so nothing happened. Handlers that take a path list route it through
        // forEachPathChunk/withPathspecFile to prevent this; reaching here means either a
        // handler that does not, or one single path of extraordinary length.
        msg = 'That operation needed a longer command line than the system allows, so Git '
            + 'was never run and nothing was changed. Selecting fewer files at once will '
            + 'work around it.\n\nOriginal error: ' + msg;
      }
      return { ok: false, error: msg };
    }
  };
}

ipcMain.handle('dialog:openDirectory', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory'],
    title: 'Choose a repository folder'
  });
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
  return { ok: true, data: result.filePaths[0] };
});

ipcMain.handle('dialog:selectFolder', async (_, title) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openDirectory', 'createDirectory'],
    title: title || 'Select folder'
  });
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
  return { ok: true, data: result.filePaths[0] };
});

ipcMain.handle('dialog:selectFile', async (_, title) => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'showHiddenFiles'],
    title: title || 'Select file'
  });
  if (result.canceled || !result.filePaths[0]) return { ok: false, canceled: true };
  return { ok: true, data: result.filePaths[0] };
});

ipcMain.handle('app:getRecentRepos', () => {
  const settings = loadSettings();
  return { ok: true, data: (settings.recentRepos || []).filter(p => fs.existsSync(p)) };
});

ipcMain.handle('app:removeRecentRepo', (_, repoPath) => {
  const settings = loadSettings();
  settings.recentRepos = (settings.recentRepos || []).filter(p => p !== repoPath);
  saveSettings(settings);
  return { ok: true, data: settings.recentRepos };
});

ipcMain.handle('app:clearRecentRepos', () => {
  const settings = loadSettings();
  settings.recentRepos = [];
  saveSettings(settings);
  return { ok: true };
});

ipcMain.handle('app:getHome', () => {
  return { ok: true, data: os.homedir() };
});

// Copy text via the native clipboard. The renderer's navigator.clipboard is denied
// when called from a context-menu handler (document not focused), so we route through
// the main process where Electron's clipboard module always works.
ipcMain.handle('app:copyText', (_, text) => {
  clipboard.writeText(text == null ? '' : String(text));
  return { ok: true };
});

// Read side of the same: the text context menu's Paste. navigator.clipboard.readText
// needs a permission the renderer doesn't have, and a menu click isn't a paste gesture.
ipcMain.handle('app:readClipboard', () => ({ ok: true, data: clipboard.readText() }));

ipcMain.handle('repo:open', wrap(async (_, repoPath) => {
  if (!fs.existsSync(repoPath)) throw new Error('Path does not exist: ' + repoPath);
  const gitDir = path.join(repoPath, '.git');
  if (!fs.existsSync(gitDir)) throw new Error('Not a git repository: ' + repoPath);
  git = makeGit(repoPath);
  currentRepoPath = repoPath;
  addRecentRepo(repoPath);
  return { path: repoPath, name: path.basename(repoPath) };
}));

// What the Initialize dialog needs to know about a folder before anything is written:
// whether it is already a repository (init would only re-initialize it), whether a
// .gitignore is there to be extended, and where its Unity projects are, so the Unity
// template anchors Library/ etc. to the right folder.
ipcMain.handle('repo:initInspect', wrap(async (_, folderPath) => {
  const exists = !!folderPath && fs.existsSync(folderPath);
  return {
    isRepo: exists && fs.existsSync(path.join(folderPath, '.git')),
    hasGitignore: exists && fs.existsSync(path.join(folderPath, '.gitignore')),
    unityRoots: exists ? findUnityProjects(folderPath) : [],
    templates: gitignoreTemplateList()
  };
}));

function readGitignoreIn(folderPath) {
  try { return fs.readFileSync(path.join(folderPath, '.gitignore'), 'utf8'); } catch (e) { return ''; }
}

ipcMain.handle('repo:gitignorePreview', wrap(async (_, { folder, base, addons }) => {
  const existing = folder ? readGitignoreIn(folder) : '';
  const unityRoots = folder && fs.existsSync(folder) ? findUnityProjects(folder) : [];
  return buildGitignore({ base, addons, unityRoots, existing });
}));

// opts (all optional; a bare string is the old call shape):
//   branch        name for the first branch — HEAD is pointed at it before anything else
//   initialCommit make a commit, so the branch actually exists (git has no branches until
//                 the first commit). It holds the generated .gitignore, or nothing.
//   gitignore     { base, addons } template ids, written (or appended) to .gitignore
// A folder that is already a repository is opened as it is: re-running init there would
// leave its branches alone anyway, and a new commit or .gitignore is not what was asked.
ipcMain.handle('repo:init', wrap(async (_, arg) => {
  const opts = typeof arg === 'string' ? { path: arg } : (arg || {});
  const folderPath = opts.path;
  if (!folderPath) throw new Error('Folder required');
  if (!fs.existsSync(folderPath)) fs.mkdirSync(folderPath, { recursive: true });
  const alreadyRepo = fs.existsSync(path.join(folderPath, '.git'));
  const g = makeGit(folderPath);
  const out = { path: folderPath, name: path.basename(folderPath), alreadyRepo };

  if (!alreadyRepo) {
    await g.init();
    const branch = String(opts.branch || '').trim();
    if (branch) {
      // check-ref-format answers on stdout, so simple-git rejecting is a real refusal.
      try { await g.raw(['check-ref-format', '--branch', branch]); }
      catch (e) { throw new Error(`"${branch}" is not a valid branch name.`); }
      // symbolic-ref rather than `init -b`, which needs git 2.28.
      await g.raw(['symbolic-ref', 'HEAD', `refs/heads/${branch}`]);
    }
  }
  git = g;
  currentRepoPath = folderPath;
  addRecentRepo(folderPath);
  if (alreadyRepo) return out;

  const gi = opts.gitignore;
  if (gi && ((gi.base && gi.base !== 'none') || (gi.addons && gi.addons.length))) {
    const built = buildGitignore({
      base: gi.base, addons: gi.addons,
      unityRoots: findUnityProjects(folderPath), existing: readGitignoreIn(folderPath)
    });
    if (built.added) {
      fs.writeFileSync(path.join(folderPath, '.gitignore'), built.text);
      out.gitignoreAdded = built.added;
    }
  }

  if (opts.initialCommit) {
    try {
      if (fs.existsSync(path.join(folderPath, '.gitignore'))) await g.raw(['add', '--', '.gitignore']);
      // Through gitWithEnv for its timeout: commit.gpgsign with a passphrase and no
      // graphical pinentry would otherwise hang the dialog forever.
      await gitWithEnv(['commit', '--allow-empty', '-m', 'Initial commit'], null, 60000);
      out.committed = true;
    } catch (e) {
      const msg = String(e.message || e);
      out.commitError = /Author identity unknown|Please tell me who you are|empty ident/i.test(msg)
        ? 'git does not know who you are yet (user.name / user.email). Set them in Settings → Git Identity, then make the first commit.'
        : msg;
    }
  }
  return out;
}));

ipcMain.handle('repo:clone', wrap(async (_, { url, destination, sshKeyPath }) => {
  if (!url) throw new Error('Repository URL required');
  if (!destination) throw new Error('Destination folder required');
  if (!fs.existsSync(destination)) fs.mkdirSync(destination, { recursive: true });

  // Derive a sensible repo folder name from the URL
  // Supports: https://host/user/repo.git, git@host:user/repo.git, ssh://git@host/user/repo.git
  let repoName = url
    .replace(/\.git$/, '')
    .replace(/\/$/, '')
    .split(/[\/:]/)
    .pop() || 'repo';
  const targetPath = path.join(destination, repoName);

  if (fs.existsSync(targetPath)) {
    throw new Error(`A folder named "${repoName}" already exists in the destination.`);
  }

  // Build environment for the git child process.
  // For SSH URLs we want to make sure git can find the user's SSH key.
  // GIT_SSH/GIT_SSH_COMMAND are kept: SG_OPTS allows them and a user's own ssh setup
  // must still work. The rest simple-git would refuse outright.
  const cloneEnv = withoutGuardedEnv(process.env, ['GIT_SSH_COMMAND', 'GIT_SSH']);

  if (sshKeyPath && fs.existsSync(sshKeyPath)) {
    // Use a specific SSH key for this clone. -o IdentitiesOnly=yes forces ssh
    // to use only this key. StrictHostKeyChecking=accept-new auto-trusts new hosts
    // (much friendlier than asking the user to ssh into the host first).
    const keyArg = sshKeyPath.replace(/\\/g, '/');
    cloneEnv.GIT_SSH_COMMAND = `ssh -i "${keyArg}" -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new`;
  } else if (/^(git@|ssh:\/\/)/i.test(url)) {
    // SSH URL without an explicit key — still set accept-new to avoid the
    // interactive "are you sure you want to add this host" prompt that hangs forever.
    cloneEnv.GIT_SSH_COMMAND = 'ssh -o StrictHostKeyChecking=accept-new';
  }

  // For non-interactive operation (no password prompts hanging the UI)
  if (!cloneEnv.GIT_TERMINAL_PROMPT) cloneEnv.GIT_TERMINAL_PROMPT = '0';

  // Create a progress-aware simple-git instance bound to the destination, with our env
  const g = simpleGit({
    baseDir: destination,
    ...SG_OPTS,
    progress({ method, stage, progress, processed, total }) {
      emitOpProgress({ method, stage, progress, processed, total, active: true });
    }
  }).env(cloneEnv);
  try {
    await g.clone(url, targetPath, ['--progress']);
  } finally {
    emitOpProgress({ active: false, done: true });
  }

  // Now open the cloned repo with default env
  git = makeGit(targetPath);
  currentRepoPath = targetPath;
  addRecentRepo(targetPath);
  return { path: targetPath, name: repoName };
}));

ipcMain.handle('repo:current', () => {
  if (!currentRepoPath) return { ok: true, data: null };
  return { ok: true, data: { path: currentRepoPath, name: path.basename(currentRepoPath) } };
});

ipcMain.handle('repo:close', () => {
  // Tear the watcher and the background fetch down with the repo, or they keep firing
  // against a path the app is no longer showing.
  try { stopRepoWatcher(); } catch (e) { /* defined later in this file; safe if absent */ }
  try { stopAutoFetch(); } catch (e) { /* ditto */ }
  git = null;
  currentRepoPath = null;
  return { ok: true };
});

ipcMain.handle('repo:status', wrap(async () => {
  const g = ensureGit();
  const status = await g.status();
  // Detect detached HEAD. simple-git's status.detached is reliable; we also treat a
  // current ref of "HEAD" as detached. As a final cross-check, symbolic-ref prints the
  // branch ref when attached and nothing when detached.
  let detached = !!status.detached || status.current === 'HEAD' || !status.current;
  try {
    const symRef = (await g.raw(['symbolic-ref', '--quiet', 'HEAD'])).trim();
    if (symRef) detached = false;   // we ARE on a branch
    else detached = true;            // empty output => detached
  } catch (e) {
    detached = true;                 // non-zero exit => detached
  }
  let headHash = null;
  try {
    headHash = (await g.revparse(['--short', 'HEAD'])).trim();
  } catch (e) { /* empty repo */ }

  // When the current branch has NO upstream tracking ref yet (e.g. you committed but
  // never ran `push -u` to set one), simple-git reports ahead=0/behind=0 — git has
  // nothing to compare against. That's misleading: every commit on this branch is "to
  // push" the next time you push. Fall back to counting commits reachable from HEAD,
  // but only when a remote actually exists (otherwise there's nowhere to push).
  let ahead = status.ahead || 0;
  let behind = status.behind || 0;
  let upstreamMissing = false;
  if (!detached && !status.tracking) {
    try {
      const remotes = await g.getRemotes(true);
      if (remotes && remotes.length) {
        // Try to find a remote-tracking branch with the same short name on any remote
        // (e.g. you fetched origin and origin/<branch> exists, but tracking isn't set).
        // If we find one, compare against it directly. Otherwise fall back to total
        // commits — every commit on this branch is unpushed.
        let comparedToRef = null;
        for (const r of remotes) {
          const candidate = `${r.name}/${status.current}`;
          try {
            // rev-parse --verify --quiet returns the SHA on success, or exits 1 with
            // empty output on failure. simple-git treats exit-1 as throw only when
            // --quiet isn't set; with --quiet we may get a successful Promise resolve
            // with an empty string. So treat empty output as "not present" too.
            const ref = (await g.raw(['rev-parse', '--verify', '--quiet', `refs/remotes/${candidate}`])).trim();
            if (ref) { comparedToRef = candidate; break; }
          } catch (e) { /* not present on this remote */ }
        }
        if (comparedToRef) {
          // git rev-list LEFT...RIGHT --left-right --count prints "<ahead>\t<behind>"
          const out = (await g.raw(['rev-list', '--left-right', '--count', `HEAD...${comparedToRef}`])).trim();
          const [a, b] = out.split(/\s+/).map(n => parseInt(n, 10) || 0);
          ahead = a; behind = b;
        } else {
          // No corresponding remote ref. A push sends only what the remote lacks, so count
          // commits no remote-tracking ref already holds — not HEAD's whole history, which
          // would charge a branch cut from devel with every commit devel already published.
          try {
            const c = (await g.raw(['rev-list', '--count', 'HEAD', '--not', '--remotes'])).trim();
            ahead = parseInt(c, 10) || 0;
          } catch (e) { /* empty branch */ }
          upstreamMissing = true;
        }
      }
    } catch (e) { /* leave ahead/behind as the original 0/0 */ }
  }

  // Which of these paths are submodules. The renderer needs it on every status refresh to
  // tell a gitlink row from an ordinary modified file, and it costs one stat() in the
  // (overwhelmingly common) case of a repo with no submodules at all.
  let submodulePaths = [];
  try {
    submodulePaths = (await submodulePathList()).map(s => s.path);
  } catch (e) { /* never let this break a status refresh */ }

  return { ...status, detached, headHash, ahead, behind, upstreamMissing, submodulePaths };
}));

ipcMain.handle('repo:branches', wrap(async () => {
  const g = ensureGit();
  const local = await g.branchLocal();
  let remotes = { all: [], branches: {} };
  try {
    remotes = await g.branch(['-r']);
  } catch (e) { /* no remotes */ }
  let recent = [];
  try { recent = await recentPushes(g, local.all || []); } catch (e) { /* no reflogs — the section just stays empty */ }
  return { local, remotes, recent };
}));

// Local branches by when they were last pushed — see lib/recent-pushes.js for why this is
// read from the remote-tracking reflogs. Runs on every branch refresh, so it is bounded:
// only the RECENT_PUSH_SCAN most recently modified reflog files are opened (a push touches
// its file's mtime, so the newest pushes are always among them), and only their last 16 KB.
// Located with --git-path, not by joining .git: in a linked worktree the logs live in the
// main repository.
const RECENT_PUSH_SCAN = 60;
async function recentPushes(g, locals) {
  const dir = path.resolve(currentRepoPath, (await g.raw(['rev-parse', '--git-path', 'logs/refs/remotes'])).trim());
  if (!fs.existsSync(dir)) return [];
  const files = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) walk(p);
      else if (ent.isFile()) files.push({ p, mtime: fs.statSync(p).mtimeMs });
    }
  };
  walk(dir);
  files.sort((a, b) => b.mtime - a.mtime);

  const pushes = [];
  for (const f of files.slice(0, RECENT_PUSH_SCAN)) {
    const fd = fs.openSync(f.p, 'r');
    let text;
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, 16 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, size - len);
      text = buf.toString('utf8');
    } finally { fs.closeSync(fd); }
    const hit = lastPushFromReflog(text);
    if (hit) pushes.push(Object.assign({ ref: 'refs/remotes/' + path.relative(dir, f.p).split(path.sep).join('/') }, hit));
  }
  if (!pushes.length) return [];

  // One pass over every branch ref: upstreams for the mapping, tips for the merge check,
  // and the whole output doubles as the cache key — if no ref moved, no answer changed.
  const upstreams = {};
  const tips = {};
  const raw = await g.raw(['for-each-ref', '--format=%(refname)%00%(objectname)%00%(upstream)', 'refs/heads', 'refs/remotes']);
  for (const line of raw.split('\n')) {
    const [ref, hash, up] = line.split('\0');
    if (!ref || !ref.startsWith('refs/heads/')) continue;
    const name = ref.slice('refs/heads/'.length);
    tips[name] = hash;
    if (up) upstreams[up] = name;
  }
  const remoteNames = (await g.raw(['remote'])).split('\n').map(s => s.trim()).filter(Boolean);
  const candidates = recentPushedBranches({ pushes, upstreams, locals, remotes: remoteNames, limit: Infinity });

  // A branch merged into one of the merge targets (Settings → General) leaves the list.
  // Filtered before the limit, so a merged branch makes room for the next unmerged one
  // rather than shortening the list.
  const targets = parseMergeTargets(getAppSettings().recentMergeTargets);
  if (!targets.length) return candidates.slice(0, RECENT_PUSH_LIMIT);
  const sig = currentRepoPath + '\n' + targets.join('\n') + '\n' + raw;
  if (_recentMergedCache.sig !== sig) _recentMergedCache = { sig, merged: new Map() };
  const out = [];
  for (const c of candidates) {
    if (out.length >= RECENT_PUSH_LIMIT) break;
    const tip = tips[c.branch];
    if (!tip) continue;
    let merged = _recentMergedCache.merged.get(c.branch);
    if (merged === undefined) {
      const containing = (await g.raw(['for-each-ref', '--contains', tip, '--format=%(refname)', 'refs/heads', 'refs/remotes']))
        .split('\n').map(s => s.trim()).filter(Boolean);
      merged = mergedIntoTarget({ branch: c.branch, targets, remotes: remoteNames, containing });
      _recentMergedCache.merged.set(c.branch, merged);
    }
    if (!merged) out.push(c);
  }
  return out;
}
const RECENT_PUSH_LIMIT = 8;
// Merge verdicts for the last ref state seen; any ref moving (a merge, a push, a fetch)
// changes the key and drops them all. Without it every branch refresh would run one
// `--contains` walk per candidate.
let _recentMergedCache = { sig: null, merged: new Map() };

ipcMain.handle('repo:log', wrap(async (_, opts) => {
  const g = ensureGit();
  const options = { maxCount: (opts && opts.limit) || 100, '--all': null };
  const log = await g.log(options);
  return log;
}));

// Returns a map of { commitHash: [changed file paths] } for the most recent commits,
// in a single `git log --name-only` pass. Used for "filter by file inside commit".
ipcMain.handle('repo:commitFiles', wrap(async (_, opts) => {
  const g = ensureGit();
  const limit = (opts && opts.limit) || 1000;
  // Custom format: a sentinel line with the full hash, then the name-only file list.
  const raw = await g.raw([
    'log', '--all', `--max-count=${limit}`,
    '--name-only', '--no-renames', '--pretty=format:\x01%H'
  ]);
  const map = {};
  let current = null;
  for (const line of raw.split('\n')) {
    if (line.startsWith('\x01')) {
      current = line.slice(1).trim();
      map[current] = [];
    } else if (current && line.trim()) {
      map[current].push(line.trim());
    }
  }
  return map;
}));

// Pickaxe search: returns the hashes of commits whose diff CONTENT changed the occurrences
// of the given text — i.e. `git log -S<string>`. Powers the "Diff content" filter mode,
// answering "which commits added or removed this function/text?". We use -S (not -G)
// because -S is a LITERAL string match by default: it never treats the query as a regex,
// so identifiers with punctuation like "myFunc(" match as-is. (-G always parses its
// argument as a regex, and this platform's engine rejects a lone "(" even when escaped.)
// Scoped to --all to match the graph; the caller intersects the result with its loaded
// commits, so extra hashes are harmless.
// Diff-content ("pickaxe", git log -S) search. This is inherently expensive: git has to
// diff every commit it walks, so on big repos it can take many seconds — and `--max-count`
// bounds only *matching* commits, not commits *traversed*, so a rare/absent query still
// diffs the whole history. To keep the UI responsive we run git as a killable child process
// instead of simple-git's blocking .raw(), so we can: (a) cancel an in-flight search when the
// query changes, (b) enforce a hard timeout, and (c) stream matches to the renderer as they
// arrive (via the `search:progress` channel) so the graph lights up progressively.
//
// This handler is intentionally NOT wrapped by wrap(): it hand-rolls the { ok, data } shape so
// it can resolve on the child's `close` event with partial/timeout/cancel flags.
let _diffSearch = null; // { proc, cancelled, hashes }

ipcMain.handle('repo:searchDiffContent', (_e, opts) => {
  const query = ((opts && opts.query) || '').trim();
  if (!query) return { ok: true, data: { hashes: [], timedOut: false, cancelled: false } };
  if (!currentRepoPath) return { ok: false, error: 'No repository opened.' };

  // Cancel any search still running for a previous query so processes don't pile up.
  if (_diffSearch && _diffSearch.proc) {
    _diffSearch.cancelled = true;
    try { _diffSearch.proc.kill(); } catch (e) {}
  }

  const limit = (opts && opts.limit) || 2000;
  const timeoutMs = (opts && opts.timeoutMs) || 15000;
  const { spawn } = require('child_process');

  // Settings → General → "Diff search file size limit". A match counts only if it is in a
  // file no bigger than this (either side of the change). Git cannot do this itself:
  // core.bigFileThreshold makes -G skip big blobs but -S ignores it, and -S is literal
  // where -G is a regex (above) — both verified. So the filtering happens here: with --raw,
  // pickaxe lists only the file pairs that *matched* in each commit (not every file the
  // commit touched — verified), and their blob sizes come from one cat-file pass per batch.
  // Git still reads the big files; what this removes is the matches found only in them.
  const maxBytes = Math.max(0, Number(getAppSettings().diffSearchMaxFileBytes) || 0);

  return new Promise((resolve) => {
    const record = { proc: null, cancelled: false, hashes: [] };
    _diffSearch = record;

    let proc;
    try {
      // `-S<string>` is glued into one argv element so no shell parses it and a leading '-'
      // in the query can't be mistaken for a flag. windowsHide avoids a console flash.
      proc = spawn('git', [
        'log', '--all', `--max-count=${limit}`, '--format=%x01%H', '-S' + query,
        ...(maxBytes ? ['--raw', '--no-abbrev'] : [])
      ], {
        cwd: currentRepoPath,
        windowsHide: true,
        env: Object.assign({}, process.env, { GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0' })
      });
    } catch (err) {
      if (_diffSearch === record) _diffSearch = null;
      resolve({ ok: false, error: err.message });
      return;
    }
    record.proc = proc;

    // Buffer stdout by line. Each commit is "\x01<hash>", followed (with a size limit) by its
    // matching file pairs as --raw lines. A commit is complete when the next one starts, or
    // at the end; complete commits are judged and sent to the renderer in throttled batches.
    let buf = '';
    let cur = null;         // { hash, pairs: [[oldOid|null, newOid|null], …] }
    let ready = [];         // complete commits not yet judged
    let flushTimer = null;
    let chain = Promise.resolve();
    const sizes = new Map(); // blob oid -> bytes, for the life of this search
    const sendProgress = (payload) => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        try { mainWindow.webContents.send('search:progress', payload); } catch (e) {}
      }
    };
    const endCommit = () => { if (cur) ready.push(cur); cur = null; };
    const takeLine = (line) => {
      if (line.startsWith('\x01')) {
        endCommit();
        const hash = line.slice(1).trim();
        if (hash) cur = { hash, pairs: [] };
        if (!maxBytes) endCommit(); // no --raw lines will follow
      } else if (cur && line.startsWith(':')) {
        // ":100644 100644 <old> <new> M\tpath" — all-zero oid = that side doesn't exist.
        const f = line.split('\t')[0].split(' ');
        const side = (o) => (o && !/^0+$/.test(o) ? o : null);
        cur.pairs.push([side(f[2]), side(f[3])]);
      }
    };
    // Judge the complete commits and send the ones that match in a file within the limit.
    const judgeReady = async () => {
      const batch = ready; ready = [];
      if (!batch.length || record.cancelled) return;
      let kept = batch;
      if (maxBytes) {
        const unknown = [...new Set(batch.flatMap(c => c.pairs.flat()).filter(o => o && !sizes.has(o)))];
        if (unknown.length) {
          // Correlated by position. A missing object (a submodule's gitlink) reads as 0.
          const r = await gitRun(['cat-file', '--batch-check=%(objectname) %(objectsize)'], null, 30000, unknown.join('\n') + '\n');
          const lines = String(r.out || '').split('\n');
          unknown.forEach((o, i) => {
            const n = parseInt((lines[i] || '').split(' ')[1], 10);
            sizes.set(o, Number.isFinite(n) ? n : 0);
          });
        }
        const fits = (o) => !o || (sizes.get(o) || 0) <= maxBytes;
        // No pairs at all can't be judged by size; keep it rather than hide a real match.
        kept = batch.filter(c => !c.pairs.length || c.pairs.some(([a, b]) => fits(a) && fits(b)));
      }
      if (!kept.length || record.cancelled) return;
      const delta = kept.map(c => c.hash);
      record.hashes.push(...delta);
      sendProgress({ query, hashesDelta: delta, done: false });
    };
    const flush = () => {
      flushTimer = null;
      chain = chain.then(judgeReady).catch(() => { /* a failed size lookup drops that batch */ });
    };
    const scheduleFlush = () => { if (!flushTimer) flushTimer = setTimeout(flush, 120); };

    proc.stdout.on('data', (d) => {
      buf += d.toString();
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx).replace(/\r$/, '');
        buf = buf.slice(idx + 1);
        if (line.trim()) takeLine(line);
      }
      scheduleFlush();
    });
    proc.stderr.on('data', () => { /* ignore — an invalid pattern just yields no matches */ });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { proc.kill(); } catch (e) {}
    }, timeoutMs);

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
      // Take anything still buffered (last line may lack a trailing newline), close the last
      // commit, and judge what is left before reporting done.
      if (buf.trim()) takeLine(buf.replace(/\r$/, ''));
      buf = '';
      endCommit();
      chain.then(judgeReady).catch(() => {}).then(() => {
        if (_diffSearch === record) _diffSearch = null;
        sendProgress({ query, hashesDelta: [], done: true, timedOut, cancelled: record.cancelled });
        resolve({ ok: true, data: { hashes: record.hashes, timedOut, cancelled: record.cancelled } });
      });
    };

    proc.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (_diffSearch === record) _diffSearch = null;
      resolve({ ok: false, error: err.message });
    });
    proc.on('close', finish);
  });
});

// Cancel any in-flight diff-content search (e.g. the user cleared the filter box). The killed
// process resolves its pending invoke with cancelled:true, so the renderer won't cache it.
ipcMain.handle('repo:cancelDiffSearch', () => {
  if (_diffSearch && _diffSearch.proc) {
    _diffSearch.cancelled = true;
    try { _diffSearch.proc.kill(); } catch (e) {}
  }
  return { ok: true };
});

// Hashes of commits reachable from some ref but NOT from any remote-tracking ref — i.e. the
// local-only (unpushed) commits. The graph uses this to optionally hide them. On a repo with no
// remote-tracking refs, `--not --remotes` is a no-op that would return the ENTIRE history, so we
// guard that case and return [] (nothing to hide) rather than letting the option blank the graph.
ipcMain.handle('repo:localOnlyCommits', wrap(async () => {
  const g = ensureGit();
  let hasRemoteRefs = false;
  try {
    const rr = await g.raw(['for-each-ref', '--count=1', '--format=%(refname)', 'refs/remotes/']);
    hasRemoteRefs = !!rr.trim();
  } catch (e) { /* treat as no remotes */ }
  if (!hasRemoteRefs) return [];
  const raw = await g.raw(['rev-list', '--all', '--not', '--remotes']);
  return raw.split('\n').map(s => s.trim()).filter(Boolean);
}));

// Returns commits with parents and ref decorations — the data the visual graph needs
// One graph record per commit. Fields: hash | parents | refs | author name | author email |
// iso date | subject | body, separated by \x1f (unlikely in commit metadata). %b goes last:
// it is multi-line, which is safe only because records end in \x1e rather than a newline.
const GRAPH_SEP = '\x1f';
const GRAPH_LOG_FORMAT = `--pretty=format:%H${GRAPH_SEP}%P${GRAPH_SEP}%D${GRAPH_SEP}%an${GRAPH_SEP}%ae${GRAPH_SEP}%aI${GRAPH_SEP}%s${GRAPH_SEP}%b%x1e`;
function parseGraphLog(raw) {
  const lines = String(raw || '').split(/\x1e\r?\n?/).map(s => s.trim()).filter(Boolean);
  return lines.map(line => {
    const [hash, parents, refs, an, ae, date, subject, ...bodyParts] = line.split(GRAPH_SEP);
    return {
      hash,
      parents: (parents || '').split(' ').filter(Boolean),
      refs: parseRefs(refs || ''),
      author_name: an || '',
      author_email: ae || '',
      date: date || '',
      message: subject || '',
      body: bodyParts.join(GRAPH_SEP).trim()
    };
  });
}

ipcMain.handle('repo:graphLog', wrap(async (_, opts) => {
  const g = ensureGit();
  const limit = (opts && opts.limit) || 500;

  // --topo-order ensures parents always come AFTER children — required for our layout algorithm.
  const raw = await g.raw(['log', '--all', '--topo-order', '--decorate=full', GRAPH_LOG_FORMAT, `-n`, String(limit)]);

  // Get current HEAD so we can mark it
  let head = '';
  try { head = (await g.revparse(['HEAD'])).trim(); } catch (e) {}

  return { commits: parseGraphLog(raw), head };
}));

// The tip commits of named branches, in graphLog's shape. The graph's Branch filter asks for
// the tips that lie beyond the loaded window: an old branch is exactly the one somebody
// searches for, and "no matches" would be a lie about a branch that exists. Only full
// refs/heads/ and refs/remotes/ names are accepted, so nothing here can read as an option.
// --no-walk shows just the named commits, never their history.
ipcMain.handle('repo:refTipCommits', wrap(async (_, opts) => {
  const g = ensureGit();
  const refs = [...new Set(((opts && opts.refs) || [])
    .map(String)
    .filter(r => /^refs\/(heads|remotes)\/[^\s]+$/.test(r)))].slice(0, 2000);
  if (!refs.length) return [];
  const seen = new Set();
  const commits = [];
  let chunks = 0;
  await forEachPathChunk(refs, async (chunk) => {
    chunks++;
    const raw = await g.raw(['log', '--no-walk', '--decorate=full', GRAPH_LOG_FORMAT, ...chunk, '--']);
    for (const c of parseGraphLog(raw)) {
      if (!seen.has(c.hash)) { seen.add(c.hash); commits.push(c); }
    }
  });
  // Each chunk is newest-first on its own; merged, they need sorting again.
  if (chunks > 1) commits.sort((a, b) => (Date.parse(b.date) || 0) - (Date.parse(a.date) || 0));
  return commits;
}));

function parseRefs(refStr) {
  // %D output examples:
  //   HEAD -> refs/heads/main, tag: v1.0, refs/remotes/origin/main
  // We split on ", " and classify each part.
  if (!refStr) return [];
  const parts = refStr.split(', ').map(s => s.trim()).filter(Boolean);
  const result = [];
  for (const p of parts) {
    let s = p;
    let isHead = false;
    if (s.startsWith('HEAD -> ')) {
      isHead = true;
      s = s.slice('HEAD -> '.length);
    } else if (s === 'HEAD') {
      result.push({ type: 'head', name: 'HEAD', isHead: true });
      continue;
    }
    if (s.startsWith('tag: ')) {
      result.push({ type: 'tag', name: s.slice('tag: '.length).replace(/^refs\/tags\//, '') });
    } else if (s.startsWith('refs/heads/')) {
      result.push({ type: 'local', name: s.slice('refs/heads/'.length), isHead });
    } else if (s.startsWith('refs/remotes/')) {
      result.push({ type: 'remote', name: s.slice('refs/remotes/'.length) });
    } else {
      result.push({ type: 'other', name: s });
    }
  }
  return result;
}

// `-w` (--ignore-all-space) hides pure-whitespace edits. NOTE: a diff produced with it is
// NOT applicable — its hunks no longer describe the real byte changes — so the renderer
// disables partial staging whenever it is on.
function wsArgs(opts) {
  return (opts && opts.ignoreWhitespace) ? ['-w'] : [];
}

// Large path lists go through forEachPathChunk / withPathspecFile — see ./lib/pathspec.js
// for why (the Windows command-line cap) and which commands may use which.

ipcMain.handle('repo:diff', wrap(async (_, filePath, opts) => {
  const g = ensureGit();
  const ws = wsArgs(opts);
  if (!filePath) return await g.diff(ws);
  // Try staged first; if empty, get unstaged
  const staged = await g.diff([...ws, '--cached', '--', filePath]);
  if (staged && staged.trim()) return staged;
  return await g.diff([...ws, '--', filePath]);
}));

ipcMain.handle('repo:diffUnstaged', wrap(async (_, filePath, opts) => {
  const g = ensureGit();
  return await g.diff([...wsArgs(opts), '--', filePath]);
}));

ipcMain.handle('repo:diffStaged', wrap(async (_, filePath, opts) => {
  const g = ensureGit();
  return await g.diff([...wsArgs(opts), '--cached', '--', filePath]);
}));

// Stage `paths` with progress and time left on the bar (pure half: lib/stage-progress.js).
// `git add` prints no progress, so a large add runs in pieces sized by work, and inside a
// piece the bytes git-lfs's clean filter has copied into <lfs>/tmp are counted. A quick add —
// most of them — runs exactly as before: one `git add` per command line, no estimate.
// `runPiece(paths)` stages one piece; several pieces must equal one call (forEachPathChunk's
// rule). `onlyIfLarge`: a quick add is left to the caller, which has a better way to do it.
// Returns whether it ran in pieces.
async function addWithProgress(paths, runPiece, opts) {
  const cwd = currentRepoPath;
  const startedAt = Date.now();
  const items = await statForStaging(cwd, paths);
  if (stageProgress.isSmallAdd(items)) {
    if (!(opts && opts.onlyIfLarge)) await forEachPathChunk(paths, runPiece);
    return false;
  }
  const est = stageProgress.createStageProgress(items.length, items.reduce((n, i) => n + i.size, 0), startedAt);
  const tmpDir = path.join(commonGitDir(cwd), 'lfs', 'tmp');
  let piece = 0, pieceAt = startedAt, seen = new Map(), polling = false;
  const emit = () => {
    const s = est.snapshot(Date.now());
    // `local`: the bar's local operation (the stage) owns this, not a push running meanwhile.
    emitOpProgress({ local: true, progress: s.pct || undefined, active: true, transfer: describeTransfer(s) });
  };
  const poll = async () => {
    if (polling) return;
    polling = true;
    const mine = piece;
    try {
      const names = await fs.promises.readdir(tmpDir).catch(() => []);
      const entries = [];
      for (const name of names.slice(0, 500)) {
        try {
          const st = await fs.promises.stat(path.join(tmpDir, name));
          if (st.isFile()) entries.push({ name, size: st.size, mtimeMs: st.mtimeMs });
        } catch (e) { /* moved into the store meanwhile */ }
      }
      if (mine === piece) est.inPiece(stageProgress.lfsTmpBytes(seen, entries, pieceAt), Date.now());
      emit();
    } finally { polling = false; }
  };
  const timer = setInterval(() => { poll().catch(() => {}); }, 500);
  try {
    emit();
    for (let from = 0; from < items.length;) {
      const next = stageProgress.nextChunk(items, from, est.chunkBudget());
      piece++;
      pieceAt = Date.now();
      seen = new Map();
      est.startPiece(next.bytes);
      await runPiece(items.slice(from, next.end).map(i => i.path));
      est.finishPiece(next.files, next.bytes, Date.now());
      emit();
      from = next.end;
    }
  } finally {
    clearInterval(timer);
    emitOpProgress({ local: true, active: false, done: true });
  }
  return true;
}

// [{ path, size }] in the order given; a deleted file or a folder weighs nothing but its
// per-file cost. Stat'ed a few dozen at a time — a Unity reimport hands us tens of thousands.
async function statForStaging(cwd, paths) {
  const out = paths.map(p => ({ path: p, size: 0 }));
  for (let i = 0; i < out.length; i += 64) {
    await Promise.all(out.slice(i, i + 64).map(async (it) => {
      try {
        const st = await fs.promises.stat(path.join(cwd, it.path));
        if (st.isFile()) it.size = st.size;
      } catch (e) { /* deleted: staging it is a removal */ }
    }));
  }
  return out;
}

ipcMain.handle('repo:stage', wrap(async (_, files) => {
  const g = ensureGit();
  const fileList = Array.isArray(files) ? files : [files];
  await addWithProgress(fileList, chunk => g.add(chunk));
  return true;
}));

// `paths` is what the Changes list showed — only a guide to how much there is to do. The
// answer is still `git add .`: a large add runs those paths in pieces for its progress, then
// `git add .` picks up whatever changed since that list was drawn (by then a stat pass). A
// piece that fails — a file deleted since, "did not match any files" — is not an error of
// Stage All's; it ends the pieces and `git add .` does the rest, or reports what is wrong.
ipcMain.handle('repo:stageAll', wrap(async (_, paths) => {
  const g = ensureGit();
  const list = Array.isArray(paths) ? paths.filter(p => typeof p === 'string' && p) : [];
  if (list.length) {
    try {
      await addWithProgress(list, chunk => g.raw(['add', '-A', '--', ...chunk]), { onlyIfLarge: true });
    } catch (e) { /* the add below is the authority */ }
  }
  await g.add('.');
  return true;
}));

ipcMain.handle('repo:unstage', wrap(async (_, files) => {
  const g = ensureGit();
  const fileList = Array.isArray(files) ? files : [files];
  await forEachPathChunk(fileList, chunk => g.reset(['HEAD', '--', ...chunk]));
  return true;
}));

ipcMain.handle('repo:unstageAll', wrap(async () => {
  const g = ensureGit();
  await g.reset(['HEAD']);
  return true;
}));

// After discarding untracked files, remove any parent directories they leave empty.
// Git doesn't track directories, so deleting the last file in a freshly-added folder
// would otherwise strand the now-empty folder (and its empty ancestors). Walk upward
// from each starting directory toward — but never including or past — the repo root,
// stopping a branch at the first directory that still holds entries. This mirrors the
// cleanup other Git clients get from `git clean -fd`.
function pruneEmptyDirs(startDirs) {
  const root = path.resolve(currentRepoPath);
  for (const start of startDirs) {
    let dir = path.resolve(start);
    while (dir !== root && dir.startsWith(root + path.sep)) {
      let entries;
      try {
        entries = fs.readdirSync(dir);
      } catch (e) {
        break; // already removed or inaccessible — stop climbing this branch
      }
      if (entries.length > 0) break; // still holds files/other dirs — leave it in place
      try {
        fs.rmdirSync(dir);
      } catch (e) {
        break; // couldn't remove (race, permissions) — stop climbing this branch
      }
      dir = path.dirname(dir);
    }
  }
}

ipcMain.handle('repo:discard', wrap(async (_, files) => {
  const g = ensureGit();
  const fileList = Array.isArray(files) ? files : [files];

  // Get current status to split tracked from untracked files
  const status = await g.status();
  const untrackedSet = new Set(status.not_added || []);
  const tracked = fileList.filter(f => !untrackedSet.has(f));
  const untracked = fileList.filter(f => untrackedSet.has(f));

  // For tracked files: restore from HEAD (or use checkout for older git). Submodules need
  // a second step — `git checkout -- <submodule>` rewrites the outer index entry but leaves
  // the submodule checked out wherever it was, so the change silently survives a "discard".
  // Checking it out from inside is what actually restores the recorded commit.
  const subSet = new Set((await submodulePathList()).map(s => s.path));
  const trackedSubs = tracked.filter(f => subSet.has(f));
  const trackedPlain = tracked.filter(f => !subSet.has(f));
  if (trackedPlain.length) {
    await forEachPathChunk(trackedPlain, chunk => g.checkout(['--', ...chunk]));
  }
  for (const sp of trackedSubs) {
    await g.checkout(['--', sp]);
    await g.raw(['submodule', 'update', '--init', '--', sp]);
  }
  // For untracked files: physically delete them from disk, then prune any parent
  // directories they leave empty (see pruneEmptyDirs). We collect the parents first and
  // prune only after every file is gone, so a folder holding several discarded files is
  // correctly removed once its last child is deleted, regardless of iteration order.
  if (untracked.length) {
    const parentDirs = [];
    for (const f of untracked) {
      const fullPath = path.join(currentRepoPath, f);
      try {
        const st = fs.statSync(fullPath);
        if (st.isDirectory()) fs.rmSync(fullPath, { recursive: true, force: true });
        else fs.unlinkSync(fullPath);
        parentDirs.push(path.dirname(fullPath));
      } catch (e) {
        // If file is already gone, fine; otherwise report
        if (e.code !== 'ENOENT') throw e;
      }
    }
    pruneEmptyDirs(parentDirs);
  }
  return true;
}));

// Restore one or more files to the version they had in a specific commit, writing that
// content into the current working tree (and staging it, as `git checkout <hash> -- path`
// does). This is "bring this commit's version of the file into my current branch".
ipcMain.handle('repo:restoreFromCommit', wrap(async (_, { hash, files }) => {
  const g = ensureGit();
  const fileList = (Array.isArray(files) ? files : [files]).filter(Boolean);
  if (!hash || !fileList.length) throw new Error('Nothing to restore');
  await forEachPathChunk(fileList, chunk => g.checkout([hash, '--', ...chunk]));
  return { restored: fileList.length };
}));

ipcMain.handle('repo:commit', wrap(async (_, { message, description, amend, sign }) => {
  const g = ensureGit();
  if (!message || !message.trim()) throw new Error('Commit message required');
  const fullMsg = description && description.trim() ? `${message}\n\n${description}` : message;
  // `sign` is a per-commit override of commit.gpgsign: true forces a signature, false
  // forces none, undefined (the normal case) leaves the decision to the config.
  const signArgs = sign === true ? ['-S'] : (sign === false ? ['--no-gpg-sign'] : []);
  // Amend rewrites HEAD instead of adding a commit. Unlike a normal commit it is allowed
  // to have nothing staged — editing only the message is a valid use — so we pass
  // --allow-empty to stop git rejecting a message-only amend as an empty commit.
  if (amend) {
    const result = await g.raw(['commit', '--amend', '--allow-empty', ...signArgs, '-m', fullMsg]);
    return { amended: true, output: result };
  }
  // simple-git's commit() has no signing option, so a forced signature goes through raw.
  if (signArgs.length) {
    const result = await g.raw(['commit', ...signArgs, '-m', fullMsg]);
    return { output: result };
  }
  const result = await g.commit(fullMsg);
  return result;
}));

// Commit only specific paths (stages them first, then commits just those paths). Used by
// the pre-merge dialog so the user can commit a chosen subset of dirty files.
ipcMain.handle('repo:commitPaths', wrap(async (_, { message, paths }) => {
  const g = ensureGit();
  if (!message || !message.trim()) throw new Error('Commit message required');
  if (!Array.isArray(paths) || !paths.length) throw new Error('No files selected to commit');
  await forEachPathChunk(paths, chunk => g.add(chunk));
  // Restrict the commit to exactly these paths. This has to stay one invocation — chunking
  // it would produce one commit per chunk — so an oversized list goes in a pathspec file
  // rather than on the command line. The caller only checks `ok`, so the two paths
  // returning different shapes (simple-git's commit summary vs raw output) is harmless.
  if (pathspecFits(paths)) {
    return await g.commit(message, paths);
  }
  return await withPathspecFile(paths, flags => g.raw(['commit', '-m', message, ...flags]));
}));

ipcMain.handle('repo:push', wrap(async (_, opts) => {
  ensureGit();
  const args = ['--progress'];
  // A pinned lease: overwrite the remote ref only if it is still exactly `expect` (empty =
  // must not exist). Plain --force-with-lease compares against the remote-tracking ref,
  // which the background fetch keeps moving — so a teammate's commit fetched a minute ago
  // would count as "expected" and be deleted. The amend-and-push flow checks the branch is
  // not behind and pins the lease to the sha it checked.
  const lease = opts && opts.lease;
  if (lease) {
    if (!/^refs\/heads\/[^\s:]+$/.test(String(lease.ref || ''))) throw new Error('Invalid lease ref');
    if (lease.expect && !/^[0-9a-f]{40,64}$/i.test(lease.expect)) throw new Error('Invalid lease value');
    args.push(`--force-with-lease=${lease.ref}:${lease.expect || ''}`);
  } else if (opts && opts.force) {
    // --force-with-lease is the SAFE force: it refuses to overwrite the remote if the
    // remote branch moved since we last fetched (i.e. a coworker pushed in the meantime),
    // unlike a bare --force. Needed after a squash that rewrote already-pushed commits.
    args.push('--force-with-lease');
  }
  if (opts && opts.setUpstream) args.push('-u');
  // --follow-tags carries annotated tags reachable from what we're pushing. It ignores
  // lightweight tags by design, so repo:pushTag still exists for those.
  if (opts && opts.followTags) args.push('--follow-tags');
  if (opts && opts.remote) {
    if (String(opts.remote).startsWith('-')) throw new Error('Invalid remote name');
    args.push(opts.remote);
  }
  if (opts && opts.refspec) {
    if (!/^HEAD:refs\/heads\/[^\s:]+$/.test(String(opts.refspec))) throw new Error('Invalid refspec');
    args.push(opts.refspec);
  } else if (opts && opts.branch) args.push(opts.branch);
  const rev = opts && !opts.refspec && opts.branch ? String(opts.branch) : 'HEAD';
  return await runTransfer('push', 'push', { rev, remote: opts && opts.remote }, pg => pg.push(args));
}));

// Where the current branch pushes to, and whether forcing there is safe — read once,
// before an amend, so the push after it can be pinned to what was checked. Everything
// answers on stdout (for-each-ref, rev-parse --verify --quiet, rev-list --count), so none
// of it hits simple-git's exit-code-only trap.
//   { branch, remote, remoteRef, upstream, upstreamSha|null, behind }   or  { branch, none: true }
ipcMain.handle('repo:upstreamInfo', wrap(async () => {
  const g = ensureGit();
  let branch = '';
  try { branch = (await g.raw(['symbolic-ref', '-q', '--short', 'HEAD'])).trim(); } catch (e) { branch = ''; }
  if (!branch) return { branch: '', detached: true };
  const out = (await g.raw(['for-each-ref', '--format=%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream:short)',
    'refs/heads/' + branch])).trim();
  const [remote, remoteRef, upstream] = out.split('\0');
  if (!remote || !remoteRef) return { branch, none: true };
  let upstreamSha = null;
  try { upstreamSha = (await g.raw(['rev-parse', '--verify', '--quiet', upstream + '^{commit}'])).trim() || null; } catch (e) { upstreamSha = null; }
  let behind = 0;
  if (upstreamSha) behind = parseInt((await g.raw(['rev-list', '--count', 'HEAD..' + upstreamSha])).trim(), 10) || 0;
  return { branch, remote, remoteRef, upstream, upstreamSha, behind };
}));

ipcMain.handle('repo:pull', wrap(async () => {
  ensureGit();
  // Its own instance: the open repository may be switched while the pull runs.
  const g = makeGit(currentRepoPath);
  const unmerged = async () => parseUnmergedPaths(await g.raw(['ls-files', '-z', '--unmerged']));
  // Conflicts left from before are why git is about to refuse, not something this pull did.
  const before = await unmerged();
  // The index says whether it stopped on conflicts. Neither the exit code nor the output
  // does: a merge reports them on stdout, a rebase (pull.rebase) on stderr, and an autostash
  // that no longer applies exits 0.
  const conflicts = async () => before.length ? [] : await unmerged();
  let result;
  try {
    result = await runTransfer('pull', 'pull', {}, pg => pg.pull(['--progress']));
  } catch (e) {
    const conflicted = await conflicts().catch(() => []);
    if (!conflicted.length) throw e;
    return { conflicted };
  }
  const conflicted = await conflicts();
  return conflicted.length ? { conflicted } : result;
}));

ipcMain.handle('repo:fetch', wrap(async () => {
  ensureGit();
  // --prune removes remote-tracking branches that no longer exist on the remote
  // --all fetches from all configured remotes (not just origin)
  return await runTransfer('fetch', 'fetch', {}, pg => pg.raw(['fetch', '--all', '--prune', '--tags', '--progress']));
}));

// `git checkout <args>` with its progress and time left on the bar: git's "Updating files"
// count, plus the LFS files it smudges, measured as they land in the store (see
// lib/transfer-monitor.js, kind 'checkout'). `target` is the commit-ish being checked out.
// git only starts its meter after two seconds, so a quick checkout looks as it always did.
function checkoutWithProgress(args, target) {
  ensureGit();
  return runTransfer('Checkout', 'checkout', { target, keepLabel: true },
    pg => pg.raw(['checkout', '--progress', ...args]));
}

ipcMain.handle('repo:checkout', wrap(async (_, branch) => {
  await checkoutWithProgress([branch], branch);
  return true;
}));

// A local branch created from a remote one and checked out (`checkout -b <local> <remote>`).
ipcMain.handle('repo:checkoutTracking', wrap(async (_, { localName, remoteBranch }) => {
  if (!localName || !remoteBranch) throw new Error('Branch required');
  if (String(localName).startsWith('-') || String(remoteBranch).startsWith('-')) throw new Error('Invalid branch name');
  await checkoutWithProgress(['-b', localName, remoteBranch], remoteBranch);
  return true;
}));

ipcMain.handle('repo:createBranch', wrap(async (_, { name, checkout }) => {
  const g = ensureGit();
  if (!name) throw new Error('Branch name required');
  if (checkout) {
    await g.checkoutLocalBranch(name);
  } else {
    await g.branch([name]);
  }
  return true;
}));

ipcMain.handle('repo:deleteBranch', wrap(async (_, { name, force }) => {
  const g = ensureGit();
  await g.branch([force ? '-D' : '-d', name]);
  return true;
}));

// Delete a branch on the remote. `ref` is like "origin/feature" — we split it into the
// remote name and branch, then run `git push <remote> --delete <branch>`. Also prunes
// the local remote-tracking ref so the UI updates immediately.
ipcMain.handle('repo:deleteRemoteBranch', wrap(async (_, ref) => {
  const g = ensureGit();
  if (!ref) throw new Error('Remote branch ref required');
  const slash = ref.indexOf('/');
  if (slash < 0) throw new Error('Expected "<remote>/<branch>", got: ' + ref);
  const remote = ref.slice(0, slash);
  const branch = ref.slice(slash + 1);
  if (!branch) throw new Error('Could not parse branch from: ' + ref);
  // Push a delete to the remote.
  await g.push([remote, '--delete', branch]);
  // Clean up the local remote-tracking ref (ignore if already gone).
  try { await g.raw(['branch', '-dr', ref]); } catch (e) {}
  return { remote, branch };
}));

ipcMain.handle('repo:merge', wrap(async (_, opts) => {
  const g = ensureGit();
  // opts can be a string (branch name, legacy) or an object: { branch, strategy, message }
  // strategy: 'auto' | 'ff-only' | 'no-ff' | 'squash'
  // smartUnity: after git merges, re-merge conflicted Unity YAML assets object by object.
  let branch, strategy = 'auto', message, smartUnity = false;
  if (typeof opts === 'string') {
    branch = opts;
  } else {
    branch = opts.branch;
    strategy = opts.strategy || 'auto';
    message = opts.message;
    smartUnity = !!opts.smartUnity;
  }
  if (!branch) throw new Error('Branch name required');

  const args = ['merge'];
  if (strategy === 'ff-only') args.push('--ff-only');
  else if (strategy === 'no-ff') args.push('--no-ff');
  else if (strategy === 'squash') args.push('--squash');
  // 'auto' = git's default (ff when possible, otherwise merge commit)

  if (message && strategy !== 'squash') {
    args.push('-m', message);
  }
  args.push(branch);

  try {
    let result;
    try { result = await g.raw(args); } catch (e) {
      // simple-git rejects instead when git also wrote to stderr — which a conflicted merge
      // of LFS files does (verified). If the merge did stop on conflicts, carry on as for
      // any other conflict, so the smart merge below still gets its turn.
      let st = null;
      try { st = await g.status(); } catch (_) {}
      if (!st || !(st.conflicted || []).length) throw e;
      result = e.message || String(e);
    }

    // simple-git's raw() does NOT throw when `git merge` exits non-zero on conflicts —
    // it returns the output text. The most reliable, locale-independent signal is the
    // working tree itself: if any files are unmerged, the merge conflicted.
    let postStatus = await g.status();
    let smart = null;
    if (smartUnity && (postStatus.conflicted || []).length) {
      smart = await smartResolveUnityConflicts(postStatus.conflicted);
      if (smart.resolved.length) postStatus = await g.status();
    }
    const smartNote = smart && smart.resolved.length
      ? `Smart merge resolved ${smart.resolved.length} Unity file(s) object by object.` : '';
    if ((postStatus.conflicted || []).length > 0) {
      const conflicted = postStatus.conflicted;
      const e = new Error(`Merge conflict — ${conflicted.length} file(s) need resolution:\n${conflicted.join('\n')}`);
      e.conflicted = conflicted;
      e.isConflict = true;
      e.smartNote = smartNote;
      throw e;
    }
    // Also catch the text signal in case a conflict left the tree in an odd state. Not after
    // a smart merge: git's output still says CONFLICT for the files it went on to resolve.
    if (!smart && /^CONFLICT|CONFLICT \(|Automatic merge failed|fix conflicts/im.test(result || '')) {
      const e = new Error('Merge conflict — resolve the conflicts, stage the files, then commit.');
      e.conflicted = [];
      e.isConflict = true;
      throw e;
    }

    // Every conflict was resolved object by object, so finish the merge the way git would
    // have if it had merged cleanly. (Squash commits below, as it always does.)
    if (smart && strategy !== 'squash') {
      try { await g.raw(['commit', '--no-edit']); } catch (e) {
        // Worded without "conflict": the catch below would re-read it as one.
        throw new Error(`${smartNote} Every file is resolved and staged, but the merge commit failed — the merge is still in progress; commit it from the Changes tab.\n\n${e.message || e}`);
      }
    }
    const smartSummary = smart ? { resolved: smart.resolved, partial: smart.partial, skipped: smart.skipped } : null;

    // For squash, the merge stages changes but doesn't commit — we auto-commit with the squash message
    if (strategy === 'squash') {
      const commitMsg = message || `Squashed merge of '${branch}'`;
      try { await g.commit(commitMsg); } catch (e) {
        // Nothing to commit (empty squash) or other — surface it
        return { output: result, smart: smartSummary, note: 'Squash staged but commit failed: ' + (e.message || e) };
      }
    }
    return { output: result, smart: smartSummary };
  } catch (err) {
    // Provide structured conflict info if applicable
    const msg = err.message || String(err);
    if (err.isConflict || /CONFLICT|Automatic merge failed|conflict/i.test(msg)) {
      // Identify conflicted files (may already be on err.conflicted)
      let conflicted = err.conflicted;
      if (!conflicted || !conflicted.length) {
        try { conflicted = (await g.status()).conflicted || []; } catch (e) { conflicted = conflicted || []; }
      }
      const note = err.smartNote ? `\n\n${err.smartNote}` : '';
      const e = new Error(`Merge conflict — ${conflicted.length} file(s) need resolution:\n${conflicted.join('\n')}${note}\n\nResolve the conflicts, stage the files, then commit. Or abort to cancel.`);
      e.conflicted = conflicted;
      throw e;
    }
    throw err;
  }
}));

ipcMain.handle('repo:mergeAbort', wrap(async () => {
  const g = ensureGit();
  await g.raw(['merge', '--abort']);
  return true;
}));

ipcMain.handle('repo:mergePreview', wrap(async (_, branch) => {
  // Tell the user what merging `branch` into the current branch would look like
  const g = ensureGit();
  if (!branch) throw new Error('Branch required');

  // Counts of commits ahead/behind
  let ahead = 0, behind = 0;
  try {
    const rev = await g.raw(['rev-list', '--left-right', '--count', `HEAD...${branch}`]);
    const [a, b] = rev.trim().split(/\s+/).map(n => parseInt(n, 10));
    ahead = a || 0; behind = b || 0;
  } catch (e) {}

  // Find merge base for visualization
  let mergeBase = '';
  try {
    mergeBase = (await g.raw(['merge-base', 'HEAD', branch])).trim();
  } catch (e) {}

  // Can we fast-forward? (HEAD is ancestor of branch, i.e. HEAD is the merge base.) Not via
  // `merge-base --is-ancestor`: its whole answer is the exit code, which simple-git resolves
  // rather than rejects, so it read as "yes" for every branch.
  let canFastForward = false;
  try {
    const head = (await g.raw(['rev-parse', 'HEAD'])).trim();
    canFastForward = !!mergeBase && mergeBase === head;
  } catch (e) { canFastForward = false; }

  // Subjects of commits that would be merged in
  let incoming = [];
  try {
    const out = await g.raw(['log', '--pretty=format:%h\x1f%s\x1f%an', `HEAD..${branch}`, '-n', '20']);
    incoming = out.split('\n').filter(Boolean).map(l => {
      const [hash, message, author] = l.split('\x1f');
      return { hash, message, author };
    });
  } catch (e) {}

  // Which files both sides changed, which of those git would leave conflicted, and what a
  // smart Unity merge would make of each. Only a real merge can conflict.
  let analysis = null;
  if (mergeBase && !canFastForward && behind > 0) {
    try { analysis = await analyzeMergeFiles(mergeBase, branch); } catch (e) { analysis = { error: e.message || String(e) }; }
  }

  return { ahead, behind, canFastForward, mergeBase, incoming, analysis };
}));

// ============================================
// SMART UNITY MERGE — scenes and prefabs merged object by object
// ============================================
// Git merges a Unity asset as lines, which fails exactly where a shared scene needs it to
// work: two people adding objects (both append at the end), adding children to one parent,
// or editing neighbouring properties all touch the same lines. An LFS-tracked asset is worse
// — git merges the *pointer*, whose oid line both sides changed, so it always conflicts.
// lib/unity-merge.js merges by fileID and property instead; this half finds the three
// versions (LFS content from the local store, or through git-lfs while merging) and writes
// the result back through the index.

// How many Unity files the preview merges in memory. Each costs three blob reads and a
// parse; past this the rows still show what git thinks, just without a verdict.
const SMART_MERGE_PREVIEW_MAX = 40;
const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

// One LFS object's content via git-lfs itself: `git lfs smudge` reads a pointer on stdin,
// downloads the object into the local store if needed, and writes the content. Only used
// while merging — the preview reports a missing object rather than starting a download.
function lfsSmudgeBytes(pointer, filePath) {
  return new Promise((resolve, reject) => {
    const proc = require('child_process').spawn('git', ['lfs', 'smudge', '--', filePath], {
      cwd: currentRepoPath,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0' })
    });
    const chunks = [];
    let err = '';
    const timer = setTimeout(() => proc.kill(), 10 * 60 * 1000);
    proc.stdout.on('data', d => chunks.push(d));
    proc.stderr.on('data', d => { if (err.length < 4096) err += String(d); });
    proc.on('error', e => { clearTimeout(timer); reject(e); });
    proc.on('close', code => {
      clearTimeout(timer);
      code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(err.trim() || `git lfs smudge exited ${code}`));
    });
    proc.stdin.end(pointer);
  });
}

// One side of a Unity merge as text: { text, lfs } | { absent, lfs } | { status, lfs }, where
// status says why it cannot be merged as YAML: lfsMissing | tooLarge | binary | encoding.
async function unityMergeSide(rev, filePath, download) {
  const r = await readRevBytes(rev, filePath, MAX_UNITY_BYTES);
  const lfs = !!r.lfs;
  if (!r.exists) return { absent: true, lfs };
  let buf = r.buf;
  if (r.lfsMissing) {
    if (!download) return { status: 'lfsMissing', lfs };
    if (r.lfs.size > MAX_UNITY_BYTES) return { status: 'tooLarge', lfs };
    buf = await lfsSmudgeBytes(`${LFS_POINTER_PREFIX}\noid sha256:${r.lfs.oid}\nsize ${r.lfs.size}\n`, filePath);
    // A git-lfs that could not fetch (or was told to skip smudging) hands the pointer back.
    if (parseLfsPointer(buf.subarray(0, 1024).toString('utf8'))) return { status: 'lfsMissing', lfs };
  } else if (r.tooLarge) return { status: 'tooLarge', lfs };
  // Asset Serialization set to Binary/Mixed: git's own rule, a NUL in the first 8000 bytes.
  if (buf.subarray(0, 8000).includes(0)) return { status: 'binary', lfs };
  // Strict, so a file that is not valid UTF-8 is refused rather than rewritten with U+FFFD.
  try { return { text: utf8Strict.decode(buf), lfs }; } catch (e) { return { status: 'encoding', lfs }; }
}

// Merge one asset three ways; revs are readRevBytes revisions ({ base, ours, theirs }).
// → { status: clean | conflict | deleted | unsupported | <side status>, lfs, text?, conflicts?, stats? }
async function smartMergeUnityFile(filePath, revs, download) {
  const b = await unityMergeSide(revs.base, filePath, download);
  const o = await unityMergeSide(revs.ours, filePath, download);
  const t = await unityMergeSide(revs.theirs, filePath, download);
  const lfs = b.lfs || o.lfs || t.lfs;
  for (const side of [o, t, b]) if (side.status) return { status: side.status, lfs };
  // Deleted on one side: a keep-or-delete choice, which the conflict panel already offers.
  if (o.absent || t.absent) return { status: 'deleted', lfs };
  const r = mergeUnityYaml(b.absent ? '' : b.text, o.text, t.text);
  if (!r.ok) return { status: 'unsupported', lfs, reason: r.reason };
  return {
    status: r.clean ? 'clean' : 'conflict', lfs, text: r.text, stats: r.stats,
    conflicts: r.conflicts.slice(0, 50), conflictCount: r.conflicts.length,
  };
}

// The preview's per-file table. `theirs` is the branch being merged in.
async function analyzeMergeFiles(base, theirs) {
  const numstat = async (to) => {
    const r = await gitRun(['diff', '--numstat', '--no-renames', '-z', base, to]);
    if (r.code !== 0) throw new Error(r.err.trim() || 'git diff failed');
    const changed = new Map();   // path → binary?
    for (const rec of r.out.split('\0')) {
      const m = /^(-|\d+)\t(-|\d+)\t([\s\S]+)$/.exec(rec);
      if (m) changed.set(m[3], m[1] === '-');
    }
    return changed;
  };
  const [mine, incoming] = await Promise.all([numstat('HEAD'), numstat(theirs)]);

  // What git itself would leave conflicted: merge-tree runs the real merge in memory
  // (git 2.38+) without touching the index or working tree. Exit 1 = conflicts, and the
  // output is then the tree id followed by the conflicted paths (verified). Older git
  // rejects the flags, and null means "unknown" rather than "clean".
  let conflicted = null;
  const mt = await gitRun(['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', 'HEAD', theirs], null, 120000);
  if (mt.code === 0 || mt.code === 1) {
    conflicted = new Set(mt.code === 1 ? mt.out.split('\0').filter(Boolean).slice(1) : []);
  }

  const both = [...incoming.keys()].filter(p => mine.has(p));
  const paths = [...new Set([...both, ...(conflicted || [])])].sort();
  const lfsPaths = new Set();
  if (paths.length) {
    // Over stdin, so a long list never meets the command-line cap.
    const ca = await gitRun(['check-attr', '--stdin', '-z', 'filter'], null, 30000, paths.join('\0') + '\0');
    const f = ca.out.split('\0');
    for (let i = 0; i + 2 < f.length; i += 3) if (f[i + 2] === 'lfs') lfsPaths.add(f[i]);
  }

  const files = paths.slice(0, 300).map(p => ({
    path: p,
    kind: smartKind(p) === 'unity' ? 'unity' : (lfsPaths.has(p) || incoming.get(p) || mine.get(p)) ? 'binary' : 'text',
    lfs: lfsPaths.has(p),
    gitConflict: conflicted ? conflicted.has(p) : null,
  }));

  let analysed = 0;
  for (const f of files) {
    if (f.kind !== 'unity' || f.gitConflict === false) continue;
    if (analysed++ >= SMART_MERGE_PREVIEW_MAX) { f.smart = { status: 'skipped' }; continue; }
    try {
      const r = await smartMergeUnityFile(f.path, { base, ours: 'HEAD', theirs }, false);
      delete r.text;   // the verdict crosses IPC, not the merged scene
      f.smart = r;
      if (r.lfs) f.lfs = true;
    } catch (e) { f.smart = { status: 'error', error: e.message || String(e) }; }
  }
  return { files, total: paths.length, truncated: paths.length > files.length, mergeTree: conflicted !== null };
}

// After `git merge` stopped on conflicts: re-merge each conflicted Unity asset from its
// index stages (:1 base, :2 ours, :3 theirs).
//  - fully merged → written, staged, and re-checked-out from the index, so line endings
//    (core.autocrlf) and an LFS file's smudged form come out exactly as a checkout writes
//    them (`git add` runs the LFS clean filter, so a pointer is what gets staged);
//  - real conflicts left → the merged text is written with markers only around the
//    disputed properties, and the file stays unmerged for the hunk editor. Only under the
//    editor's size cap: past it the editor cannot open the file, and leaving git's own
//    result keeps the side-picker working.
async function smartResolveUnityConflicts(paths) {
  const resolved = [], partial = [], skipped = [];
  for (const p of paths) {
    if (smartKind(p) !== 'unity') continue;
    let r;
    try { r = await smartMergeUnityFile(p, { base: ':1', ours: ':2', theirs: ':3' }, true); }
    catch (e) { skipped.push({ path: p, status: 'error', error: e.message || String(e) }); continue; }
    const abs = path.join(currentRepoPath, p);
    try {
      if (r.status === 'clean') {
        fs.writeFileSync(abs, r.text, 'utf8');
        await gitWithEnv(['add', '--', p], { GIT_LITERAL_PATHSPECS: '1' });
        // Unlinked first: checkout-index -f skips a file whose stat already matches the
        // fresh index entry (verified), which would leave the LF text just written; -u
        // refreshes the entry's stat data, without which status reports the file modified.
        fs.unlinkSync(abs);
        await gitWithEnv(['checkout-index', '-f', '-u', '--', p]);
        resolved.push({ path: p, stats: r.stats, lfs: r.lfs });
      } else if (r.status === 'conflict' && Buffer.byteLength(r.text, 'utf8') <= CONFLICT_TEXT_MAX_BYTES) {
        fs.writeFileSync(abs, r.text, 'utf8');
        partial.push({ path: p, stats: r.stats, lfs: r.lfs, conflicts: r.conflicts, conflictCount: r.conflictCount });
      } else {
        skipped.push({ path: p, status: r.status, lfs: r.lfs, conflictCount: r.conflictCount || 0 });
      }
    } catch (e) { skipped.push({ path: p, status: 'error', error: e.message || String(e) }); }
  }
  return { resolved, partial, skipped };
}

ipcMain.handle('repo:cherryPick', wrap(async (_, hash) => {
  const g = ensureGit();
  if (!hash) throw new Error('Commit hash required');
  await g.raw(['cherry-pick', hash]);
  return true;
}));

// ============================================
// PARTIAL CHERRY-PICK — replay only *some* of a commit's files as a new commit
// ============================================
// The commit being copied has normally already been pushed (a colleague's), so the file
// that should not come along cannot be dropped out of it. This builds a NEW commit on the
// current branch carrying only the chosen paths; the source commit, its branch and the
// files left out are never touched.
//
// Everything goes through the INDEX (`git apply --cached`), never a working-tree apply:
//  - `git apply --index` compares the file on disk byte-for-byte with the index entry, so
//    on Windows a perfectly clean checkout with core.autocrlf=true is already "does not
//    match index" (verified) and every pick would fail before it started;
//  - the working tree is written afterwards from the index by `checkout-index -f`, which
//    runs the same conversion a checkout does — CRLF comes back, and an LFS pointer is
//    smudged to its real content rather than left on disk as pointer text;
//  - and it makes the operation atomic. Nothing on disk has been written when an apply
//    fails, so the undo is `reset HEAD -- <paths>` and the repository is exactly as it was.

async function commitParentCount(g, hash) {
  const line = (await g.raw(['rev-list', '--parents', '-n', '1', hash])).trim();
  return Math.max(0, line.split(/\s+/).filter(Boolean).length - 1);
}

// The paths a commit touched, with git's status letter. Compared against the FIRST parent,
// which is what `cherry-pick -m 1` replays for a merge commit; a root commit has no parent
// to diff against and needs --root instead. -z because git quotes an unusual path in its
// default output, and --no-renames so one record names exactly one path.
async function commitPathEntries(g, hash) {
  const parents = await commitParentCount(g, hash);
  const args = parents === 0
    ? ['diff-tree', '--no-commit-id', '--name-status', '-r', '-z', '--no-renames', '--root', hash]
    : ['diff', '--name-status', '-z', '--no-renames', `${hash}^1`, hash];
  const fields = (await g.raw(args)).split('\0').filter(Boolean);
  const entries = [];
  for (let i = 0; i + 1 < fields.length; i += 2) {
    entries.push({ status: fields[i].trim(), path: fields[i + 1] });
  }
  return entries;
}

// Run a git command that writes a patch and pipe its stdout straight into a file,
// appending when asked. Nothing is ever held as a string — see writeCommitPathsPatch.
// Resolves with the number of bytes written.
function gitPatchToFile(args, outPath, append) {
  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const proc = spawn('git', args, {
      cwd: currentRepoPath,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' })
    });
    const out = fs.createWriteStream(outPath, { flags: append ? 'a' : 'w' });
    let err = '';
    let bytes = 0;
    let code = null;
    let fault = null;
    let streamClosed = false;
    // Both halves have to finish: the exit code says whether git was happy, the stream
    // says whether every byte reached the disk.
    const settle = () => {
      if (!streamClosed || (code === null && !fault)) return;
      if (fault) return reject(fault);
      if (code !== 0) return reject(new Error(err.trim() || `git ${args[0]} exited ${code}`));
      resolve(bytes);
    };
    proc.stdout.on('data', d => { bytes += d.length; });
    proc.stdout.pipe(out);
    proc.stderr.on('data', d => { if (err.length < 8192) err += String(d); });
    proc.on('error', e => { fault = fault || e; out.end(); });
    out.on('error', e => { fault = fault || e; });
    out.on('close', () => { streamClosed = true; settle(); });
    proc.on('close', c => { code = c; settle(); });
  });
}

// The commit's own changes limited to `paths`, written to `outPath` as a patch. Returns
// the byte count — 0 means the selection changed nothing.
//  --binary      an asset is not a text patch
//  --full-index  names the blobs, which is what makes the --3way fallback able to merge
//  --no-renames  a rename entry carries two paths and only one of them may be ticked; as a
//                delete plus an add the selection means exactly what it says
//  --no-textconv git-lfs installs a textconv diff driver, and a converted diff describes
//                the pointed-at file rather than the pointer git stores — it would never
//                apply
// `git diff` has no --pathspec-from-file (verified), so a list too long for one command
// line is split and the patches concatenated: the chunks describe disjoint files, so the
// result is one valid patch that still applies in a single invocation.
//
// **The patch is streamed to the file, never assembled as a JS string.** --binary encodes
// a binary file as base85, about 1.4x its size, so a commit carrying a few hundred
// megabytes of assets — an ordinary Unity commit in a repo whose binaries are not all in
// LFS — produces a patch past Node's maximum string length (0x1fffffe8, ~512 MB).
// Collecting it the way simple-git does throws "Cannot create a string longer than
// 0x1fffffe8 characters" at the Buffer-to-string step, before `git apply` is ever
// reached: the pick fails having done nothing, and the message names neither git nor a
// file. `git apply` reads a file anyway, so the string was only ever a way to lose.
async function writeCommitPathsPatch(g, hash, paths, outPath) {
  const parents = await commitParentCount(g, hash);
  const flags = ['--binary', '--full-index', '--no-renames', '--no-textconv'];
  const argsFor = (chunk) => parents === 0
    ? ['diff-tree', '--no-commit-id', '-p', '--root', ...flags, hash, '--', ...chunk]
    : ['diff', ...flags, `${hash}^1`, hash, '--', ...chunk];
  let bytes = 0;
  let first = true;
  await forEachPathChunk(paths, async (chunk) => {
    bytes += await gitPatchToFile(argsFor(chunk), outPath, !first);
    first = false;
  });
  // git apply wants the patch to end in a newline. Tested on the file's last byte rather
  // than on the text, for the same reason the patch never became one.
  if (bytes > 0) {
    const fd = fs.openSync(outPath, 'r+');
    try {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, bytes - 1);
      if (last[0] !== 0x0a) { fs.writeSync(fd, Buffer.from('\n'), 0, 1, bytes); bytes += 1; }
    } finally { fs.closeSync(fd); }
  }
  return bytes;
}

// What a commit changed, for the exclude dialog when it is opened from the graph (where
// the commit's diff has not been loaded). Name-status only — no patch text.
ipcMain.handle('repo:commitPathList', wrap(async (_, hash) => {
  const g = ensureGit();
  if (!hash) throw new Error('Commit hash required');
  const files = await commitPathEntries(g, hash);
  const meta = (await g.raw(['log', '-1', '--format=%h%x1f%s%x1f%an%x1f%B', hash])).trim().split('\x1f');
  return { files, short: meta[0] || '', subject: meta[1] || '', author: meta[2] || '', body: meta[3] || '' };
}));

ipcMain.handle('repo:cherryPickPaths', wrap(async (_, opts) => {
  const g = ensureGit();
  const o = opts || {};
  const hash = o.hash;
  const list = Array.from(new Set((o.paths || []).filter(Boolean)));
  const commit = o.commit !== false;
  if (!hash) throw new Error('Commit hash required');
  if (!list.length) throw new Error('Nothing selected — every file in the commit was excluded.');

  // Never start on top of an unfinished operation: that index belongs to the sequencer.
  // --absolute-git-dir rather than joining '.git', which is a file in a linked worktree.
  const gitDir = (await g.raw(['rev-parse', '--absolute-git-dir'])).trim();
  const busy = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
    .find(f => fs.existsSync(path.join(gitDir, f)));
  if (busy) throw new Error('A merge, rebase, cherry-pick or revert is already in progress. Finish or abort it first.');

  // An unborn branch has no HEAD to apply against, and none to roll back to.
  let head = '';
  try { head = (await g.raw(['rev-parse', 'HEAD'])).trim(); } catch (e) { head = ''; }
  if (!/^[0-9a-f]{7,}$/.test(head)) throw new Error('This branch has no commits yet — make one first.');

  const full = (await g.raw(['rev-parse', hash])).trim();
  const all = (await commitPathEntries(g, hash)).map(e => e.path);
  const known = new Set(all);
  const strays = list.filter(p => !known.has(p));
  if (strays.length) {
    throw new Error(`Not part of commit ${full.slice(0, 7)}: ${strays.slice(0, 3).join(', ')}`
      + (strays.length > 3 ? ` (+${strays.length - 3} more)` : ''));
  }

  // Anything already staged would be swept into the commit about to be written.
  if (commit) {
    const staged = (await g.raw(['diff', '--cached', '--name-only'])).trim();
    if (staged) {
      throw new Error('You have staged changes — commit, unstage or stash them first, or they would land in this commit too.');
    }
  }

  // The chosen paths must be clean: the working tree is rewritten from the index at the
  // end, which would overwrite local edits, and the undo restores them from HEAD.
  const dirty = [];
  await forEachPathChunk(list, async (chunk) => {
    const out = await g.raw(['status', '--porcelain', '--', ...chunk]);
    out.split('\n').filter(Boolean).forEach(l => dirty.push(l.slice(3)));
  });
  if (dirty.length) {
    throw new Error(`${dirty.length} of the selected file(s) have uncommitted changes — commit, discard or stash them first:\n`
      + dirty.slice(0, 5).join('\n') + (dirty.length > 5 ? `\n…and ${dirty.length - 5} more` : ''));
  }

  const tmp = path.join(os.tmpdir(), `gitgood-pick-${Date.now()}-${Math.random().toString(36).slice(2)}.diff`);
  let failure = null;
  let threeWay = false;
  try {
    const bytes = await writeCommitPathsPatch(g, hash, list, tmp);
    if (!bytes) throw new Error('None of the selected files actually changed in that commit.');
    try {
      await g.raw(['apply', '--cached', '--whitespace=nowarn', tmp]);
    } catch (e) {
      // Context that does not line up is the ordinary case when the commit was written on
      // a different base. --3way merges through the blobs --full-index named, which is the
      // same merge a real cherry-pick would do.
      threeWay = true;
      try { await g.raw(['apply', '--cached', '--3way', '--whitespace=nowarn', tmp]); }
      catch (e2) { failure = e2.message || String(e2); }
    }
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* best effort */ }
  }

  // --3way reports a conflict by leaving stages in the index *and* exiting non-zero, so the
  // index is the authority on whether this worked — not the exit code on its own.
  const conflicted = Array.from(new Set(
    (await g.raw(['ls-files', '--unmerged'])).split('\n').filter(Boolean)
      .map(l => { const t = l.indexOf('\t'); return t < 0 ? null : l.slice(t + 1); })
      .filter(Boolean)
  ));

  if (failure || conflicted.length) {
    // Undo. Nothing on disk was written, so restoring the index entries of the paths we
    // touched puts the repository back exactly as it was.
    await forEachPathChunk(list, chunk => g.raw(['reset', '-q', 'HEAD', '--', ...chunk]));
    if (conflicted.length) {
      throw new Error(
        `Those changes conflict with your branch in ${conflicted.length} file(s), so nothing was changed:\n`
        + conflicted.slice(0, 5).join('\n') + (conflicted.length > 5 ? `\n…and ${conflicted.length - 5} more` : '')
        + '\n\nCherry-pick the whole commit instead, resolve the conflict, then discard the file you did not want.'
      );
    }
    throw new Error(applyFailureHelp(failure) || ('Could not apply the selected changes.\n\n' + failure));
  }

  // What the apply actually changed — a subset of the selection, since a file may already
  // carry that change on this branch.
  const changed = (await g.raw(['diff', '--cached', '--name-only', '-z', 'HEAD'])).split('\0').filter(Boolean);
  if (!changed.length) {
    throw new Error('Your branch already has those files exactly as that commit left them — nothing to pick.');
  }

  // Write the files from the index. checkout-index applies the same conversion a checkout
  // does (CRLF, and the LFS smudge that turns a pointer back into its content) — which is
  // exactly what a working-tree apply would have got wrong. A path the commit deleted has
  // no index entry left, so it is removed from disk instead: `apply --cached` only took it
  // out of the index.
  const present = new Set();
  await forEachPathChunk(changed, async (chunk) => {
    (await g.raw(['ls-files', '-z', '--', ...chunk])).split('\0').filter(Boolean).forEach(p => present.add(p));
  });
  const toWrite = changed.filter(p => present.has(p));
  const toDelete = changed.filter(p => !present.has(p));
  if (toWrite.length) await forEachPathChunk(toWrite, chunk => g.raw(['checkout-index', '-f', '--', ...chunk]));
  for (const p of toDelete) {
    try { fs.unlinkSync(path.join(currentRepoPath, p)); } catch (e) { /* already gone */ }
  }

  const excluded = all.length - list.length;
  if (!commit) return { staged: true, files: changed.length, excluded, threeWay };

  // Keep the author, as a cherry-pick does — the colleague wrote these changes. --date is
  // the author date; the committer is whoever is picking.
  const meta = (await g.raw(['log', '-1', '--format=%an%x1f%ae%x1f%aI%x1f%B', full])).split('\x1f');
  const message = partialPickMessage(
    (o.message && o.message.trim()) ? o.message : meta[3],
    { hash: full, included: list.length, total: all.length }
  );
  const signArgs = o.sign === true ? ['-S'] : (o.sign === false ? ['--no-gpg-sign'] : []);
  await g.raw(['commit', '--author', `${meta[0]} <${meta[1]}>`, '--date', meta[2], ...signArgs, '-m', message]);
  const newHash = (await g.raw(['rev-parse', 'HEAD'])).trim();
  return { committed: true, hash: newHash, files: changed.length, excluded, threeWay };
}));

// --------------------------------------------
// …or REPLACE the commit in history
// --------------------------------------------
// The dialog's second mode. Instead of a new commit on top, the commit itself is swapped
// for one identical except that the unticked files keep their parent's version, every
// commit after it is rewritten on top the same way, and — when asked — the remote branch is
// forced to match, so on the remote the original never happened.
//
//  - Every tree is built in a THROWAWAY INDEX (GIT_INDEX_FILE): read the commit's tree,
//    `reset <target's parent> -- <excluded>` (which also drops a path the target added),
//    then write-tree. No patch, no working tree, so none of the CRLF/LFS/size traps the pick
//    side has to work around apply here — the blobs are reused as they are.
//  - Every rewritten commit keeps author, committer and both dates (filter-branch style).
//    The graph orders by committer date, so a fresh one moved the branch's lane — see the
//    note where the metadata is read.
//  - A backup branch holds the old tip first (the same `gitgood-backup/` scheme as squash),
//    because this is the one operation in the dialog that makes commits unreachable.
//  - The push is `--force-with-lease=<ref>:<sha we just checked>`, never a bare force, and
//    is only offered when the branch is not behind its upstream (see rewritePlan): forcing a
//    branch that is behind would delete a colleague's newer commits along with this one.
//  - A later commit that itself touched an excluded file cannot be rewritten mechanically.
//    Then the commits after the target go through `rebase --onto` instead, which pauses on
//    that conflict for the resolver, and the push is not attempted.

// A git command with extra environment, stdout collected as text. Spawned directly (rather
// than through simple-git) because this needs GIT_INDEX_FILE and the GIT_AUTHOR_* vars, and
// a timeout: commit-tree -S can wait forever on a pinentry a GUI process cannot show.
// gitRun resolves with both streams and the exit code whatever happened — the push below
// needs its porcelain stdout precisely when it fails, which is when simple-git drops it.
function gitRun(args, extraEnv, timeoutMs, input) {
  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const proc = spawn('git', args, {
      cwd: currentRepoPath,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' }, extraEnv || {})
    });
    if (input !== undefined) proc.stdin.end(input);
    let out = '';
    let err = '';
    let timedOut = false;
    const timer = timeoutMs ? setTimeout(() => { timedOut = true; proc.kill(); }, timeoutMs) : null;
    proc.stdout.on('data', d => { out += String(d); });
    proc.stderr.on('data', d => { if (err.length < 8192) err += String(d); });
    proc.on('error', e => { if (timer) clearTimeout(timer); reject(e); });
    proc.on('close', code => {
      if (timer) clearTimeout(timer);
      resolve({ code, out, err, timedOut });
    });
  });
}

async function gitWithEnv(args, extraEnv, timeoutMs, input) {
  const r = await gitRun(args, extraEnv, timeoutMs, input);
  if (r.timedOut) throw new Error(`git ${args[0]} timed out — if it was signing, the key may be waiting for a passphrase prompt that cannot appear.`);
  if (r.code !== 0) throw new Error(r.err.trim() || `git ${args[0]} exited ${r.code}`);
  return r.out;
}

// Everything rewritePlan needs, plus what the handler acts on. merge-base answers on stdout
// (and prints nothing when there is no common ancestor), so it is safe through simple-git
// where `merge-base --is-ancestor` is not.
async function rewriteFacts(g, hash) {
  const gitDir = (await g.raw(['rev-parse', '--absolute-git-dir'])).trim();
  const busy = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
    .some(f => fs.existsSync(path.join(gitDir, f)));
  const full = (await g.raw(['rev-parse', `${hash}^{commit}`])).trim();
  let branch = '';
  try { branch = (await g.raw(['symbolic-ref', '-q', '--short', 'HEAD'])).trim(); } catch (e) { branch = ''; }
  const isAncestor = async (a, b) => {
    try { return (await g.raw(['merge-base', a, b])).trim() === a; } catch (e) { return false; }
  };
  const count = async (range, extra) =>
    parseInt((await g.raw(['rev-list', '--count', ...(extra || []), range])).trim(), 10) || 0;

  const onBranch = branch ? await isAncestor(full, 'HEAD') : false;
  const parents = await commitParentCount(g, full);
  const mergesAfter = onBranch ? await count(`${full}..HEAD`, ['--merges']) : 0;
  const descendants = onBranch ? await count(`${full}..HEAD`) : 0;
  const dirty = (await g.raw(['status', '--porcelain', '--untracked-files=no'])).split('\n').filter(Boolean).length;

  let upstream = '', upstreamSha = '', remote = '', remoteRef = '', onUpstream = false, behind = 0;
  if (branch) {
    const line = (await g.raw(['for-each-ref',
      '--format=%(upstream:short)%1f%(upstream)%1f%(upstream:remotename)%1f%(upstream:remoteref)',
      `refs/heads/${branch}`])).trim();
    const [short, ref, rname, rref] = line.split('\x1f');
    // for-each-ref, not rev-parse --verify: an upstream whose remote branch was deleted is
    // configured but has no ref, and this answers that with empty output instead of an
    // exit code simple-git would swallow.
    const sha = ref ? (await g.raw(['for-each-ref', '--format=%(objectname)', ref])).trim() : '';
    if (sha && rname && rref) {
      upstream = short; upstreamSha = sha; remote = rname; remoteRef = rref;
      onUpstream = await isAncestor(full, sha);
      behind = await count(`HEAD..${sha}`);
    }
  }

  // Other local branches holding the commit keep the original — they are not rewritten.
  const otherBranches = (await g.raw(['branch', '--format=%(refname:short)', '--contains', full]))
    .split('\n').map(s => s.trim()).filter(s => s && s !== branch);

  return { hash: full, branch, busy, onBranch, parents, mergesAfter, descendants, dirty,
    upstream, upstreamSha, remote, remoteRef, onUpstream, behind, otherBranches, gitDir };
}

ipcMain.handle('repo:rewritePreview', wrap(async (_, hash) => {
  const g = ensureGit();
  if (!hash) throw new Error('Commit hash required');
  const f = await rewriteFacts(g, hash);
  const plan = rewritePlan(f);
  return {
    ...plan, branch: f.branch, descendants: f.descendants, upstream: f.upstream,
    onUpstream: f.onUpstream, behind: f.behind, otherBranches: f.otherBranches
  };
}));

ipcMain.handle('repo:rewriteCommitPaths', wrap(async (_, opts) => {
  const g = ensureGit();
  const o = opts || {};
  if (!o.hash) throw new Error('Commit hash required');
  const keep = Array.from(new Set((o.paths || []).filter(Boolean)));
  if (!keep.length) throw new Error('Nothing selected — every file in the commit was excluded.');

  // Re-checked here, not trusted from the preview: the dialog may have sat open through a
  // background fetch or a commit.
  const f = await rewriteFacts(g, o.hash);
  const plan = rewritePlan(f);
  if (!plan.canRewrite) throw new Error(plan.reason);
  const wantPush = !!o.push;
  if (wantPush && !plan.canPush) throw new Error(plan.pushReason);

  const full = f.hash;
  const all = (await commitPathEntries(g, full)).map(e => e.path);
  const known = new Set(all);
  const strays = keep.filter(p => !known.has(p));
  if (strays.length) throw new Error(`Not part of commit ${full.slice(0, 7)}: ${strays.slice(0, 3).join(', ')}`);
  const keepSet = new Set(keep);
  const excluded = all.filter(p => !keepSet.has(p));
  if (!excluded.length) throw new Error('Nothing was left out — the commit would be rewritten unchanged.');

  // Signing. commit-tree ignores commit.gpgsign (verified), so the effective choice is
  // resolved here: the commit box's tick when it says anything, else the repo's config.
  let signConfigured = false;
  try { signConfigured = /^true$/i.test((await g.raw(['config', '--bool', '--get', 'commit.gpgsign'])).trim()); } catch (e) { /* unset */ }
  const signing = o.sign === true || (o.sign === undefined && signConfigured);
  const signArgs = signing ? ['-S'] : ['--no-gpg-sign'];

  // Each rewritten commit keeps ALL of its metadata — author, committer, and both dates —
  // the way filter-branch does. A fresh committer date is not cosmetic: the graph orders
  // `--all` by it, so a replacement dated "now" jumped above the production branch it was
  // forked from and took the main lane, reading as merged work continuing from production
  // (reported). The committer identity is the one exception: a signature by you on a commit
  // naming someone else as committer shows as unverified on GitHub, so when signing, the
  // committer is you (the date is still kept).
  const metaOf = async (h) => {
    const m = (await g.raw(['log', '-1', '--format=%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%B', h])).split('\x1f');
    return { an: m[0], ae: m[1], ad: m[2], cn: m[3], ce: m[4], cd: m[5], body: m.slice(6).join('\x1f') };
  };
  const envOf = (m) => Object.assign(
    { GIT_AUTHOR_NAME: m.an, GIT_AUTHOR_EMAIL: m.ae, GIT_AUTHOR_DATE: m.ad, GIT_COMMITTER_DATE: m.cd },
    signing ? {} : { GIT_COMMITTER_NAME: m.cn, GIT_COMMITTER_EMAIL: m.ce });

  // Trees are built in a throwaway index: read the commit's tree, put the excluded paths
  // back as the target's parent had them, write-tree. Literal pathspecs: a Unity path such
  // as "Icon[64].png" must not be read as a glob. A root commit has no parent, so its
  // excluded paths are dropped with update-index — `rm --cached` compares against the
  // working tree and refuses (verified), and this index has nothing to do with it.
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const idx = path.join(os.tmpdir(), `gitgood-rewrite-${stamp}.index`);
  const msgFile = path.join(os.tmpdir(), `gitgood-rewrite-${stamp}.msg`);
  const idxEnv = { GIT_INDEX_FILE: idx, GIT_LITERAL_PATHSPECS: '1' };
  const treeWithout = async (commit) => {
    await gitWithEnv(['read-tree', commit], idxEnv);
    await forEachPathChunk(excluded, chunk => f.parents
      ? gitWithEnv(['reset', '-q', `${full}^1`, '--', ...chunk], idxEnv)
      : gitWithEnv(['update-index', '--force-remove', '--', ...chunk], idxEnv));
    return (await gitWithEnv(['write-tree'], idxEnv)).trim();
  };
  // The message goes through a file: it is multi-line and has no business on a command line.
  const commitTree = async (tree, parent, meta, message) => {
    fs.writeFileSync(msgFile, message.replace(/\s+$/, '') + '\n', 'utf8');
    return (await gitWithEnv(
      ['commit-tree', tree, ...(parent ? ['-p', parent] : []), ...signArgs, '-F', msgFile],
      envOf(meta), signing ? 60000 : 0
    )).trim();
  };

  // What came after the target. If none of those commits touched an excluded path, each
  // one is rewritten exactly like the target — same tree minus the excluded files, same
  // metadata, new parent — with no working tree involved. If one did, the result for that
  // file is a real decision (the later edit, of a file that no longer exists), so the
  // replay goes through `rebase` and its conflict instead.
  const later = f.descendants
    ? (await g.raw(['rev-list', '--reverse', `${full}..HEAD`])).split('\n').map(s => s.trim()).filter(Boolean)
    : [];
  let touchesExcluded = false;
  for (const h of later) {
    await forEachPathChunk(excluded, async (chunk) => {
      if (touchesExcluded) return;
      const out = await gitWithEnv(['diff-tree', '--no-commit-id', '--name-only', '-r', '-z', `${h}^1`, h, '--', ...chunk],
        { GIT_LITERAL_PATHSPECS: '1' });
      if (out.replace(/\0/g, '').trim()) touchesExcluded = true;
    });
    if (touchesExcluded) break;
  }

  let replacement;
  let newTip;
  try {
    const targetMeta = await metaOf(full);
    replacement = await commitTree(await treeWithout(full), f.parents ? `${full}^1` : null, targetMeta,
      (o.message && o.message.trim()) ? o.message : targetMeta.body);
    newTip = replacement;
    if (!touchesExcluded) {
      for (const h of later) {
        const m = await metaOf(h);
        newTip = await commitTree(await treeWithout(h), newTip, m, m.body);
      }
    }
  } finally {
    for (const p of [idx, idx + '.lock', msgFile]) { try { fs.unlinkSync(p); } catch (e) { /* best effort */ } }
  }

  const oldHead = (await g.raw(['rev-parse', 'HEAD'])).trim();
  let backupRef = null;
  if (o.backup !== false) {
    const safeBranch = f.branch.replace(/[^\w.-]+/g, '-');
    const when = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
    backupRef = `gitgood-backup/${safeBranch}/${when}`;
    await g.raw(['branch', backupRef, oldHead]);
  }
  const dropBackup = async () => {
    if (backupRef) { try { await g.raw(['branch', '-D', backupRef]); } catch (e) { /* best effort */ } }
  };

  if (!touchesExcluded) {
    // Move the branch onto the rewritten chain. --keep updates only the files that differ
    // (the excluded ones) and refuses rather than overwrite anything, before moving.
    try { await g.raw(['reset', '--keep', newTip]); }
    catch (err) { await dropBackup(); throw err; }
  } else {
    // rebaseSafeEnv for the same reason repo:rebase uses it. These replayed commits get a
    // fresh committer date — that is rebase's behaviour, and the price of the conflict.
    const rg = simpleGit(currentRepoPath, { config: SG_CONFIG }).env(Object.assign({}, rebaseSafeEnv(), { GIT_TERMINAL_PROMPT: '0' }));
    try {
      await rg.raw(['rebase', '--onto', replacement, full, f.branch]);
    } catch (err) {
      const paused = fs.existsSync(path.join(f.gitDir, 'rebase-merge')) || fs.existsSync(path.join(f.gitDir, 'rebase-apply'));
      if (paused) {
        return { conflicted: true, replacement, backupRef, excluded: excluded.length,
          upstream: f.upstream, pushSkipped: wantPush };
      }
      // Refused before it started (an untracked file in the way, typically): the branch
      // never moved, so the backup is noise.
      await dropBackup();
      throw err;
    }
  }
  const newHead = (await g.raw(['rev-parse', 'HEAD'])).trim();

  let pushed = false, pushError = null;
  if (wantPush) {
    // The local rewrite stands whatever happens here; a failure is reported, not thrown.
    try {
      const r = await gitRun(['push', '--porcelain',
        `--force-with-lease=${f.remoteRef}:${f.upstreamSha}`, f.remote, `HEAD:${f.remoteRef}`]);
      const refs = parsePushPorcelain(r.out);
      const rejected = refs.find(x => x.result === 'rejected');
      pushed = r.code === 0 && !rejected;
      if (!pushed) {
        pushError = (rejected && /stale info/i.test(rejected.summary))
          ? `${f.upstream} moved since it was last fetched, so it was not overwritten. Fetch, check what arrived, then force-push yourself.`
          // A protected branch refuses in stderr ("not allowed to force push"), not in the
          // porcelain line, so the remote's own words go through.
          : (r.err.trim() || (rejected && rejected.summary) || 'The remote refused the push.');
      }
    } catch (e) {
      pushError = String(e && e.message || e);
    }
  }

  return { rewritten: true, replacement, newHead, backupRef, excluded: excluded.length,
    replayed: f.descendants, pushed, pushError, upstream: f.upstream, otherBranches: f.otherBranches };
}));

ipcMain.handle('repo:revert', wrap(async (_, hash) => {
  const g = ensureGit();
  if (!hash) throw new Error('Commit hash required');
  await g.raw(['revert', '--no-edit', hash]);
  return true;
}));

ipcMain.handle('repo:reset', wrap(async (_, { hash, mode }) => {
  const g = ensureGit();
  if (!hash) throw new Error('Commit hash required');
  // mode: 'soft' | 'mixed' | 'hard'
  const modeFlag = '--' + (mode || 'mixed');
  await g.raw(['reset', modeFlag, hash]);
  return true;
}));

// Parse `git log` output into plain commit objects. Uses \x1f (unit separator) between
// fields and one line per commit so subjects with spaces survive intact.
async function _listCommits(g, range, maxCount) {
  const fmt = '%H%x1f%h%x1f%s%x1f%an%x1f%aI';
  const args = ['log', '--pretty=format:' + fmt];
  if (maxCount) args.push('--max-count=' + maxCount);
  args.push(range);
  let raw = '';
  try { raw = await g.raw(args); } catch (e) { return []; }
  return (raw || '').split('\n').filter(Boolean).map(line => {
    const [hash, short, subject, author, date] = line.split('\x1f');
    return { hash, short, subject, author, date };
  });
}

// Gather everything the renderer needs to offer a safe squash of the current branch:
// how many commits sit ahead of the upstream (already-pushed detection), the merge-base
// with a likely base branch (main/master/develop), and the recent commit list to preview.
ipcMain.handle('repo:squashPreview', wrap(async () => {
  const g = ensureGit();
  const status = await g.status();
  const branch = status.current;
  if (!branch || status.detached) {
    throw new Error('You are not on a branch (detached HEAD). Check out your feature branch first.');
  }
  const tracking = status.tracking || null;

  // How many commits has HEAD moved ahead of its upstream? If this is LESS than the number
  // we end up combining, then some of those commits were already pushed → force-push needed.
  let aheadOfUpstream = 0;
  if (tracking) {
    try {
      aheadOfUpstream = parseInt((await g.raw(['rev-list', '--count', `${tracking}..HEAD`])).trim(), 10) || 0;
    } catch (e) { /* leave 0 */ }
  }

  // Pick a base branch to measure the feature against: the first conventional default
  // branch that exists and isn't the branch we're on.
  let localNames = [];
  try { localNames = (await g.branchLocal()).all || []; } catch (e) { /* none */ }
  let base = null;
  for (const pref of ['main', 'master', 'develop', 'devel']) {
    if (pref !== branch && localNames.includes(pref)) { base = pref; break; }
  }

  let mergeBase = null;
  let sinceBaseCount = 0;
  if (base) {
    try {
      mergeBase = (await g.raw(['merge-base', base, 'HEAD'])).trim() || null;
      if (mergeBase) {
        sinceBaseCount = parseInt((await g.raw(['rev-list', '--count', `${mergeBase}..HEAD`])).trim(), 10) || 0;
      }
    } catch (e) { mergeBase = null; sinceBaseCount = 0; }
  }

  // Recent commits along HEAD, newest first, to drive the live preview and the "last N" mode.
  const recent = await _listCommits(g, 'HEAD', 100);

  const dirty = (status.files || []).length > 0;

  return { branch, tracking, aheadOfUpstream, base, mergeBase, sinceBaseCount, recent, dirty };
}));

// Perform a non-destructive squash: stamp a backup branch at the current HEAD, then
// `reset --soft` to the combine point and create a single commit. --soft keeps the index
// and working tree, so the combined diff is preserved and committed as one.
ipcMain.handle('repo:squash', wrap(async (_, opts) => {
  const g = ensureGit();
  opts = opts || {};
  const { target, count, summary, description, includeWorkingTree } = opts;
  const makeBackup = opts.backup !== false;

  const status = await g.status();
  const branch = status.current;
  if (!branch || status.detached) throw new Error('You are not on a branch (detached HEAD).');
  if (!summary || !summary.trim()) throw new Error('A commit summary is required.');

  // Resolve the commit we will reset back to.
  let resetTo;
  if (target) resetTo = String(target);
  else if (count && count > 0) resetTo = `HEAD~${count}`;
  else throw new Error('Nothing selected to combine.');

  let resolved;
  try { resolved = (await g.raw(['rev-parse', '--verify', resetTo + '^{commit}'])).trim(); }
  catch (e) { throw new Error('Could not resolve the combine point (' + resetTo + ').'); }

  const head = (await g.raw(['rev-parse', 'HEAD'])).trim();
  if (resolved === head) throw new Error('The combine point is the current commit — there is nothing to combine.');

  // The reset target must be an ancestor of HEAD, or we'd be rewriting unrelated history.
  const isAncestor = await g.raw(['merge-base', '--is-ancestor', resolved, 'HEAD']).then(() => true).catch(() => false);
  if (!isAncestor) throw new Error('The combine point is not an ancestor of the current commit.');

  const combined = parseInt((await g.raw(['rev-list', '--count', `${resolved}..HEAD`])).trim(), 10) || 0;

  // Safety net: a branch holding the pre-squash HEAD so every original commit stays
  // reachable and the operation can be fully undone (in addition to git's reflog).
  let backupRef = null;
  if (makeBackup) {
    const safeBranch = branch.replace(/[^\w.-]+/g, '-');
    const stamp = new Date().toISOString().replace(/[:.]/g, '-').replace('T', '_').replace('Z', '');
    backupRef = `gitgood-backup/${safeBranch}/${stamp}`;
    await g.raw(['branch', backupRef, 'HEAD']);
  }

  try {
    await g.raw(['reset', '--soft', resolved]);
    // Optionally fold in any current uncommitted changes so the result is exactly one
    // commit of the latest working state.
    if (includeWorkingTree) await g.raw(['add', '-A']);
    const commitArgs = ['commit', '-m', summary.trim()];
    if (description && description.trim()) commitArgs.push('-m', description.trim());
    await g.raw(commitArgs);
  } catch (e) {
    // Roll back to the pre-squash state so a failure never leaves a half-done reset.
    try { await g.raw(['reset', '--soft', head]); } catch (e2) { /* best effort */ }
    throw e;
  }

  const newHead = (await g.raw(['rev-parse', 'HEAD'])).trim();
  return { branch, backupRef, combined, newHead, aheadOfUpstream: opts.aheadOfUpstream };
}));

ipcMain.handle('repo:moveBranch', wrap(async (_, { branch, hash }) => {
  const g = ensureGit();
  // Move a branch to point at a specific commit. If it's the current branch, use reset.
  // If it's not, use `git branch -f <name> <hash>`.
  if (!branch || !hash) throw new Error('Branch and hash required');
  const status = await g.status();
  if (status.current === branch) {
    await g.raw(['reset', '--hard', hash]);
  } else {
    await g.raw(['branch', '-f', branch, hash]);
  }
  return true;
}));

ipcMain.handle('repo:remotes', wrap(async () => {
  const g = ensureGit();
  const remotes = await g.getRemotes(true);
  return remotes;
}));

ipcMain.handle('repo:addRemote', wrap(async (_, { name, url }) => {
  const g = ensureGit();
  await g.addRemote(name, url);
  return true;
}));

ipcMain.handle('repo:removeRemote', wrap(async (_, name) => {
  const g = ensureGit();
  await g.removeRemote(name);
  return true;
}));

ipcMain.handle('repo:stash', wrap(async (_, opts) => {
  const g = ensureGit();
  // opts can be a string (message, legacy) or an object: { message, paths, includeUntracked, keepIndex }
  let message, paths, includeUntracked, keepIndex;
  if (typeof opts === 'string' || !opts) {
    message = opts || undefined;
  } else {
    message = opts.message;
    paths = Array.isArray(opts.paths) ? opts.paths : (opts.paths ? [opts.paths] : null);
    includeUntracked = !!opts.includeUntracked;
    keepIndex = !!opts.keepIndex;
  }

  const args = ['push'];
  if (includeUntracked) args.push('-u');
  if (keepIndex) args.push('--keep-index');
  if (message) args.push('-m', message);
  // One stash push must stay one invocation, or a chunked list would become several stash
  // entries — so an oversized selection is passed in a pathspec file instead.
  if (paths && paths.length && !pathspecFits(paths)) {
    await withPathspecFile(paths, flags => g.stash([...args, ...flags]));
    return true;
  }
  if (paths && paths.length) {
    args.push('--');
    args.push(...paths);
  }
  await g.stash(args);
  return true;
}));

ipcMain.handle('repo:stashList', wrap(async () => {
  const g = ensureGit();
  // Use raw so we can include the date and parse reliably
  // Format: <index>\x1f<message>\x1f<hash>\x1f<date>
  const SEP = '\x1f';
  let out = '';
  try {
    out = await g.raw(['stash', 'list', `--pretty=format:%gd${SEP}%s${SEP}%H${SEP}%aI`]);
  } catch (e) {
    return { all: [], total: 0 };
  }
  const all = out.split('\n').map(s => s.trim()).filter(Boolean).map(line => {
    const [ref, message, hash, date] = line.split(SEP);
    // Extract index from ref like "stash@{0}"
    const m = (ref || '').match(/stash@\{(\d+)\}/);
    const index = m ? parseInt(m[1], 10) : 0;
    // git writes the subject as "WIP on <branch>: <sha> <subject>" (plain `git stash`) or
    // "On <branch>: <message>" (with -m). A ref name cannot contain ':', so the first colon
    // ends the branch. A stash made on a detached HEAD records "(no branch)".
    const bm = (message || '').match(/^(?:WIP on|On) ([^:]+): ?([\s\S]*)$/);
    return {
      index, ref, message: message || '', hash: hash || '', date: date || '',
      branch: bm ? bm[1] : null,
      text: bm ? bm[2] : (message || '')
    };
  });
  return { all, total: all.length };
}));

ipcMain.handle('repo:stashFiles', wrap(async (_, index) => {
  const g = ensureGit();
  const stashRef = `stash@{${index || 0}}`;
  const out = {};

  // Tracked file changes (relative to the stash's base commit)
  let tracked = [];
  try {
    const raw = await g.raw(['diff', '--name-status', `${stashRef}^`, stashRef]);
    tracked = raw.split('\n').filter(Boolean).map(line => {
      const parts = line.split('\t');
      const status = (parts[0] || 'M')[0]; // first char: A, M, D, R, etc.
      const path = parts[parts.length - 1];
      const renameFrom = parts.length > 2 ? parts[1] : null;
      return { path, status, renameFrom, kind: 'tracked' };
    });
  } catch (e) { /* stash might not exist */ }

  // Untracked files (parent #3 of the stash, if -u was used)
  let untracked = [];
  try {
    const raw = await g.raw(['ls-tree', '-r', '--name-only', `${stashRef}^3`]);
    untracked = raw.split('\n').filter(Boolean).map(path => ({ path, status: '?', kind: 'untracked' }));
  } catch (e) { /* no untracked tree — fine */ }

  return { tracked, untracked };
}));

ipcMain.handle('repo:stashPop', wrap(async (_, index) => {
  const g = ensureGit();
  const stashRef = `stash@{${index || 0}}`;
  await g.stash(['pop', stashRef]);
  return true;
}));

ipcMain.handle('repo:stashApply', wrap(async (_, index) => {
  const g = ensureGit();
  await g.stash(['apply', `stash@{${index || 0}}`]);
  return true;
}));

ipcMain.handle('repo:stashApplyFiles', wrap(async (_, { index, paths, drop }) => {
  // Restore specific files from a stash to the working tree (unstaged).
  // Workflow per file:
  //   1. git checkout stash@{N} -- <path>     → restores content & stages it
  //   2. git reset HEAD -- <path>             → unstages (working-tree only)
  // For untracked files in a stash (parent #3): checkout from stash@{N}^3.
  // After successful per-file apply, optionally drop the stash if all files were restored.
  const g = ensureGit();
  if (!Array.isArray(paths) || !paths.length) throw new Error('No files specified');
  const stashRef = `stash@{${index || 0}}`;

  // Get the file list to figure out tracked vs untracked
  let untrackedSet = new Set();
  try {
    const raw = await g.raw(['ls-tree', '-r', '--name-only', `${stashRef}^3`]);
    raw.split('\n').filter(Boolean).forEach(p => untrackedSet.add(p));
  } catch (e) { /* no untracked tree */ }

  const trackedPaths = paths.filter(p => !untrackedSet.has(p));
  const untrackedPaths = paths.filter(p => untrackedSet.has(p));

  if (trackedPaths.length) {
    await forEachPathChunk(trackedPaths, chunk => g.raw(['checkout', stashRef, '--', ...chunk]));
    // Unstage
    try { await forEachPathChunk(trackedPaths, chunk => g.raw(['reset', 'HEAD', '--', ...chunk])); } catch (e) { /* nothing to reset */ }
  }
  if (untrackedPaths.length) {
    await forEachPathChunk(untrackedPaths, chunk => g.raw(['checkout', `${stashRef}^3`, '--', ...chunk]));
    // Untracked files end up staged — unstage them by removing from index (keeps file)
    try { await forEachPathChunk(untrackedPaths, chunk => g.raw(['reset', 'HEAD', '--', ...chunk])); } catch (e) { /* okay */ }
  }

  if (drop) {
    // Only safe to drop if we restored every file in the stash
    await g.stash(['drop', stashRef]);
  }
  return { trackedApplied: trackedPaths.length, untrackedApplied: untrackedPaths.length };
}));

ipcMain.handle('repo:stashDrop', wrap(async (_, index) => {
  const g = ensureGit();
  await g.stash(['drop', `stash@{${index || 0}}`]);
  return true;
}));

// Drop every auto-stash (current or legacy marker) bound to a given branch. Used to
// prevent duplicate auto-stashes from accumulating across repeated checkouts. Drops
// from the highest index downward so earlier indices stay valid during removal.
ipcMain.handle('repo:dropAutoStashFor', wrap(async (_, branch) => {
  const g = ensureGit();
  if (!branch) return { dropped: 0 };
  const SEP = '\x1f';
  let listed = '';
  try { listed = await g.raw(['stash', 'list', `--pretty=format:%gd${SEP}%s`]); }
  catch (e) { return { dropped: 0 }; }
  const stale = listed.split('\n').map(s => s.trim()).filter(Boolean)
    .map(line => {
      const [ref, message] = line.split(SEP);
      const m = (ref || '').match(/stash@\{(\d+)\}/);
      return { index: m ? parseInt(m[1], 10) : -1, message: message || '' };
    })
    .filter(s => s.index >= 0 && (
      s.message.includes(`[GitGood auto] on ${branch}`) ||
      s.message.includes(`[GitSouls auto] on ${branch}`)
    ))
    .sort((a, b) => b.index - a.index);
  let dropped = 0;
  for (const s of stale) {
    try { await g.raw(['stash', 'drop', `stash@{${s.index}}`]); dropped++; } catch (e) { /* ignore */ }
  }
  return { dropped };
}));

// Find stashes whose message contains a given marker (used for branch-bound auto-stashes).
// git's stash list shows "On <branch>: <user message>" so we substring-match.
// Returns array of { index, ref, message, hash, date }.
ipcMain.handle('repo:stashFindByPrefix', wrap(async (_, marker) => {
  const g = ensureGit();
  if (!marker) return [];
  const SEP = '\x1f';
  let out = '';
  try {
    out = await g.raw(['stash', 'list', `--pretty=format:%gd${SEP}%s${SEP}%H${SEP}%aI`]);
  } catch (e) {
    return [];
  }
  return out.split('\n').map(s => s.trim()).filter(Boolean)
    .map(line => {
      const [ref, message, hash, date] = line.split(SEP);
      const m = (ref || '').match(/stash@\{(\d+)\}/);
      const index = m ? parseInt(m[1], 10) : 0;
      return { index, ref, message: message || '', hash: hash || '', date: date || '' };
    })
    .filter(s => s.message.includes(marker));
}));

// Checkout with stash safety: detects dirty working tree and returns a structured response
// so the renderer can offer Stash & Switch / Discard & Switch / Cancel.
ipcMain.handle('repo:checkoutSafe', wrap(async (_, { branch, autoStashAll, discardAll }) => {
  const g = ensureGit();
  if (!branch) throw new Error('Branch required');

  // If user explicitly asked to discard, do a hard reset + clean of untracked
  if (discardAll) {
    await g.raw(['reset', '--hard', 'HEAD']);
    await g.raw(['clean', '-fd']);
    await checkoutWithProgress([branch], branch);
    return { switched: true, autoStashed: false };
  }

  // If user asked to auto-stash, do that before checkout
  if (autoStashAll) {
    const status = await g.status();
    const dirty = (status.files || []).length > 0;
    if (dirty) {
      const fromBranch = status.current || 'detached';
      const stashMsg = `[GitGood auto] on ${fromBranch}`;
      // Avoid duplicate auto-stashes: if an auto-stash bound to this same branch
      // already exists (e.g. the user previously chose "Apply" which keeps the entry,
      // or "Not Now"), drop it first so we never accumulate multiple copies of the
      // same branch's auto-stash. Drop from the highest index downward so earlier
      // indices stay valid while we remove.
      try {
        const SEP = '\x1f';
        const listed = await g.raw(['stash', 'list', `--pretty=format:%gd${SEP}%s`]);
        const stale = listed.split('\n').map(s => s.trim()).filter(Boolean)
          .map(line => {
            const [ref, message] = line.split(SEP);
            const m = (ref || '').match(/stash@\{(\d+)\}/);
            return { index: m ? parseInt(m[1], 10) : -1, message: message || '' };
          })
          .filter(s => s.index >= 0 && (
            s.message.includes(`[GitGood auto] on ${fromBranch}`) ||
            s.message.includes(`[GitSouls auto] on ${fromBranch}`)
          ))
          .sort((a, b) => b.index - a.index);
        for (const s of stale) {
          try { await g.raw(['stash', 'drop', `stash@{${s.index}}`]); } catch (e) { /* ignore */ }
        }
      } catch (e) { /* non-fatal: proceed to stash anyway */ }
      await g.stash(['push', '-u', '-m', stashMsg]);
    }
    await checkoutWithProgress([branch], branch);
    return { switched: true, autoStashed: true };
  }

  // Otherwise: try the checkout. If it fails for dirty-tree reasons, report
  // structured info so the renderer can prompt.
  try {
    await checkoutWithProgress([branch], branch);
    return { switched: true, autoStashed: false };
  } catch (err) {
    const msg = err.message || String(err);
    if (/would be overwritten|local changes|untracked working tree files/i.test(msg)) {
      const status = await g.status();
      return {
        switched: false,
        dirty: true,
        currentBranch: status.current,
        modified: (status.modified || []).length,
        untracked: (status.not_added || []).length,
        staged: (status.staged || []).length,
        files: (status.files || []).map(f => f.path),
        error: msg
      };
    }
    throw err;
  }
}));

ipcMain.handle('repo:revParse', wrap(async (_, ref) => {
  const g = ensureGit();
  return (await g.revparse([ref || 'HEAD'])).trim();
}));

// An untracked file's text, for the Changes pane (git has no diff for it). Reads at most
// `maxBytes` (default 2 MB) from the start, cut back to the last whole line, and says how
// big the file really is — the renderer offers "Load more" from there rather than a file
// past the budget showing nothing at all. Binary is git's rule: a NUL in the first 8000 bytes.
ipcMain.handle('repo:fileContent', wrap(async (_, filePath, opts) => {
  if (!currentRepoPath) throw new Error('No repository open');
  const root = path.resolve(currentRepoPath);
  const fullPath = path.resolve(root, filePath);
  if (!fullPath.startsWith(root + path.sep)) throw new Error('Path is outside the repository');
  if (!fs.existsSync(fullPath)) return null;
  const stats = fs.statSync(fullPath);
  if (stats.isDirectory()) return null;
  const cap = Math.min(Math.max(Number(opts && opts.maxBytes) || 2 * 1024 * 1024, 64 * 1024), 64 * 1024 * 1024);
  const len = Math.min(stats.size, cap);
  const buf = Buffer.alloc(len);
  const fd = fs.openSync(fullPath, 'r');
  try { fs.readSync(fd, buf, 0, len, 0); } finally { fs.closeSync(fd); }
  if (buf.subarray(0, 8000).includes(0)) return { text: '', binary: true, truncated: false, bytes: stats.size };
  let end = len;
  if (len < stats.size) {
    const nl = buf.lastIndexOf(0x0a);
    if (nl > 0) end = nl + 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), binary: false, truncated: len < stats.size, bytes: stats.size };
}));

ipcMain.handle('repo:openInExplorer', (_, p) => {
  const target = p || currentRepoPath;
  if (target) shell.openPath(target);
  return { ok: true };
});

// Reveal one working-tree file in the OS file manager. `shell.openPath` on a file would
// *launch* it in whatever application owns the extension — showItemInFolder opens the
// containing folder with the file selected, which is what "show me where this is" means.
// A path that is gone (a deleted file still listed in Changes) has nothing to select, so
// fall back to opening the nearest ancestor directory that still exists.
ipcMain.handle('repo:revealPath', wrap(async (_, relPath) => {
  if (!currentRepoPath) throw new Error('No repository open');
  if (!relPath) throw new Error('Path required');
  const root = path.resolve(currentRepoPath);
  const full = path.resolve(root, relPath);
  // The renderer only ever sends git's own repo-relative paths; refuse anything that
  // resolved outside the repository rather than opening an arbitrary folder.
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('Path is outside the repository');
  if (fs.existsSync(full)) {
    shell.showItemInFolder(full);
    return { revealed: true, path: full };
  }
  let dir = path.dirname(full);
  while (dir.length > root.length && !fs.existsSync(dir)) dir = path.dirname(dir);
  if (!fs.existsSync(dir)) throw new Error('That path no longer exists on disk');
  // openPath resolves to an error *string* (empty when it worked), it does not reject.
  const err = await shell.openPath(dir);
  if (err) throw new Error(err);
  return { revealed: false, path: dir };
}));

// ---- External editor ("Open in …" in the file context menus) --------------------------
// Which editors exist is decided by lib/editors.js from what is on disk; this section does
// the I/O around it. Detection runs Visual Studio's own vswhere (the only reliable way to
// find an install — it can live on any drive) and reads Notepad++'s registry key, so it is
// cached for the session; Settings' Re-detect, or a launch that finds the editor gone,
// forgets it.
const edlib = require('./lib/editors');
const EDITOR_MAX_FILES = 20;
let editorCache = null;

const editorFs = {
  exists: p => { try { return fs.existsSync(p); } catch (e) { return false; } },
  readdir: p => { try { return fs.readdirSync(p); } catch (e) { return []; } }
};

function execText(file, args, timeoutMs) {
  return new Promise(resolve => {
    require('child_process').execFile(file, args, { windowsHide: true, timeout: timeoutMs || 10000, maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => resolve(err ? '' : String(stdout || '')));
  });
}

async function vswhereInstances() {
  const exe = path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
    'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  if (!fs.existsSync(exe)) return [];
  const out = await execText(exe, ['-all', '-prerelease', '-products', '*', '-format', 'json', '-utf8']);
  try { return JSON.parse(out) || []; } catch (e) { return []; }
}

async function notepadPlusPlusDir() {
  for (const key of ['HKLM\\SOFTWARE\\Notepad++', 'HKLM\\SOFTWARE\\WOW6432Node\\Notepad++']) {
    const out = await execText('reg', ['query', key, '/ve'], 5000);
    const m = /REG_SZ\s+(.+?)\s*$/m.exec(out);
    if (m) return m[1];
  }
  return '';
}

async function detectEditors(force) {
  if (editorCache && !force) return editorCache;
  const win = process.platform === 'win32';
  const [vsInstances, notepadppDir] = win ? await Promise.all([vswhereInstances(), notepadPlusPlusDir()]) : [[], ''];
  editorCache = edlib.detectEditors({ platform: process.platform, env: process.env, fsx: editorFs, vsInstances, notepadppDir });
  return editorCache;
}

async function resolveEditorChoice() {
  const s = getAppSettings();
  const list = await detectEditors();
  const custom = s.editorCustomPath || '';
  return edlib.resolveEditor(s.editor, custom, list, !!custom && fs.existsSync(custom));
}

// Detached and unref'd: the editor outlives GitGood. Resolves on the child's `spawn` event,
// so a missing or unlaunchable program is an error here and not a silent nothing.
function launchDetached(exe, args) {
  return new Promise((resolve, reject) => {
    const env = Object.assign({}, process.env);
    // Several editors are Electron apps too; this would start them as bare Node.
    delete env.ELECTRON_RUN_AS_NODE;
    let child;
    try {
      child = require('child_process').spawn(exe, args, {
        cwd: currentRepoPath || undefined, detached: true, stdio: 'ignore', windowsHide: false, env
      });
    } catch (e) { reject(e); return; }
    child.once('error', reject);
    child.once('spawn', () => { child.unref(); resolve(); });
  });
}

async function openFilesInEditor(files) {
  const choice = await resolveEditorChoice();
  if (choice.kind === 'system') {
    for (const f of files) {
      const err = await shell.openPath(f);
      if (err) throw new Error(err);
    }
    return { name: 'the default app', fellBack: !!choice.fellBack };
  }
  const ed = choice.editor;
  // Node will not start a .cmd/.bat without a shell, and building a shell line out of file
  // paths is how quoting bugs become command injection. A custom pick must be the program.
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(ed.exe)) {
    throw new Error(`${ed.exe} is a batch script. Choose the editor's .exe in Settings → General instead.`);
  }
  try {
    for (const step of edlib.launchPlan(ed, files)) await launchDetached(step.exe, step.args);
  } catch (e) {
    editorCache = null;   // it may have been uninstalled since detection
    throw new Error(`${ed.name} could not be started (${e.code || e.message}). Choose another editor in Settings → General.`);
  }
  return { name: ed.name, fellBack: !!choice.fellBack };
}

ipcMain.handle('editor:list', wrap(async (_, opts) => {
  const list = await detectEditors(!!(opts && opts.force));
  const s = getAppSettings();
  const auto = edlib.pickAuto(list);
  const choice = await resolveEditorChoice();
  return {
    editors: list.map(e => ({ id: e.id, name: e.name, exe: e.exe })),
    auto: auto ? { id: auto.id, name: auto.name } : null,
    setting: s.editor || 'auto',
    customPath: s.editorCustomPath || '',
    resolvedName: choice.kind === 'system' ? '' : choice.editor.name,
    fellBack: !!choice.fellBack
  };
}));

// Working-tree files, repo-relative. Files not on disk (deleted, or a commit's file since
// removed) are reported back rather than failing the ones that are there.
ipcMain.handle('editor:open', wrap(async (_, opts) => {
  if (!currentRepoPath) throw new Error('No repository open');
  const rels = Array.from(new Set((opts && opts.paths) || [])).filter(Boolean);
  if (!rels.length) throw new Error('No file to open');
  if (rels.length > EDITOR_MAX_FILES) {
    throw new Error(`That is ${rels.length} files — GitGood opens at most ${EDITOR_MAX_FILES} in an editor at once.`);
  }
  const root = path.resolve(currentRepoPath);
  const files = [];
  const missing = [];
  for (const rel of rels) {
    const full = path.resolve(root, rel);
    if (full !== root && !full.startsWith(root + path.sep)) throw new Error('Path is outside the repository');
    let isFile = false;
    try { isFile = fs.statSync(full).isFile(); } catch (e) { /* missing */ }
    (isFile ? files : missing).push(isFile ? full : rel);
  }
  if (!files.length) {
    throw new Error(missing.length === 1 ? `${missing[0]} is not on disk.` : 'None of those files are on disk.');
  }
  return Object.assign(await openFilesInEditor(files), { opened: files.length, missing });
}));

// A file as one commit has it: written to a temp folder (named by commit, keeping the
// file's own name so the editor highlights it) and marked read-only — it is a look at the
// past, and an edit there would go nowhere. `cat-file --filters` applies the same smudge
// and line-ending conversion as a checkout, so an LFS file opens as its content, not its
// pointer.
ipcMain.handle('editor:openAtCommit', wrap(async (_, opts) => {
  ensureGit();
  const hash = String((opts && opts.hash) || '');
  const rel = String((opts && opts.path) || '');
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw new Error('Invalid commit');
  if (!rel) throw new Error('Path required');
  const dir = path.join(os.tmpdir(), 'gitgood-view', hash.slice(0, 10));
  const out = path.resolve(dir, rel);
  if (!out.startsWith(path.resolve(dir) + path.sep)) throw new Error('Invalid path');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  try { fs.chmodSync(out, 0o644); } catch (e) { /* first time */ }
  try {
    await gitPatchToFile(['cat-file', '--filters', `${hash}:${rel}`], out);
  } catch (e) {
    try { fs.unlinkSync(out); } catch (_) {}
    if (/does not exist|not in '|invalid object name|not a valid object/i.test(e.message)) {
      throw new Error(`${rel} is not in commit ${hash.slice(0, 7)} — the commit deletes it.`);
    }
    throw e;
  }
  try { fs.chmodSync(out, 0o444); } catch (e) { /* best effort */ }
  return Object.assign(await openFilesInEditor([out]), { path: out });
}));

ipcMain.handle('editor:pickCustom', wrap(async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose the editor program',
    properties: ['openFile'],
    filters: process.platform === 'win32' ? [{ name: 'Programs (*.exe)', extensions: ['exe'] }] : []
  });
  if (r.canceled || !r.filePaths[0]) return { canceled: true };
  let p = r.filePaths[0];
  // A macOS .app bundle is a folder; `open -a` would be right but the custom path is spawned
  // directly, so take the binary inside it.
  if (/\.app$/i.test(p)) {
    const macos = path.join(p, 'Contents', 'MacOS');
    const bin = editorFs.readdir(macos)[0];
    if (bin) p = path.join(macos, bin);
  }
  return { path: p };
}));

// Zip the chosen files *as they are in the commit* into the repository's root folder, then
// reveal the zip. `git archive` does the zipping, but it has no --pathspec-from-file, so a
// selection past the command-line cap could not be passed to it directly. Instead the
// selected entries are copied into a throwaway index (ls-tree, chunked, feeds
// update-index --index-info verbatim) and archive is given the tree written from that —
// one invocation, however many files. Paths the commit deleted have no blob to copy and
// are reported as skipped rather than failing the whole zip.
ipcMain.handle('repo:zipCommitFiles', wrap(async (_, { hash, paths } = {}) => {
  ensureGit();
  if (!hash) throw new Error('Hash required');
  const list = Array.from(new Set(paths || [])).filter(Boolean);
  if (!list.length) throw new Error('No files selected');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitgood-zip-'));
  const idxEnv = { GIT_INDEX_FILE: path.join(tmpDir, 'index'), GIT_LITERAL_PATHSPECS: '1' };
  try {
    let entries = '';
    await forEachPathChunk(list, async (chunk) => {
      entries += await gitWithEnv(['ls-tree', '-r', '-z', '--full-tree', hash, '--', ...chunk], idxEnv);
    });
    const found = entries.split('\0').filter(Boolean);
    if (!found.length) throw new Error('None of the selected files exist in this commit — it deleted them.');
    await gitWithEnv(['update-index', '-z', '--index-info'], idxEnv, 0, entries);
    const tree = (await gitWithEnv(['write-tree'], idxEnv)).trim();

    const repoName = path.basename(path.resolve(currentRepoPath));
    const short = (await gitWithEnv(['rev-parse', '--short', hash])).trim();
    const base = `${repoName}-${short}`;
    let out = path.join(currentRepoPath, base + '.zip');
    for (let n = 2; fs.existsSync(out); n++) out = path.join(currentRepoPath, `${base} (${n}).zip`);

    await gitWithEnv(['archive', '--format=zip', '-o', out, tree]);
    shell.showItemInFolder(out);
    const foundPaths = new Set(found.map(e => e.slice(e.indexOf('\t') + 1)));
    return { path: out, count: foundPaths.size, skipped: list.filter(p => !foundPaths.has(p)) };
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) { /* temp cleanup only */ }
  }
}));

// A commit's parents, from one rev-list. More than one means a merge.
async function commitParents(g, hash) {
  const out = await g.raw(['rev-list', '--parents', '-n', '1', hash, '--']);
  return out.trim().split(/\s+/).slice(1);
}

// How a commit preview diffs a commit. A merge is shown against its FIRST parent — what the
// merge brought into the branch it was made on — because `git show`'s default for a merge is
// a combined diff (`diff --cc`, `@@@` hunks, a column per parent) that the renderer cannot
// parse: every merge read "No differences". First parent is also what everything else in
// the preview already assumes (image and Unity smart diffs read `hash^`, the partial
// cherry-pick replays `-m 1`). `-m --first-parent` rather than `--diff-merges=`, which
// needs git 2.31.
function commitDiffArgs(parents) {
  return parents.length > 1 ? ['-m', '--first-parent'] : [];
}

ipcMain.handle('repo:showCommit', wrap(async (_, opts) => {
  const g = ensureGit();
  // Accept either a hash string (legacy) or an options object { hash, maxBytes, includeDiff }
  const hash = typeof opts === 'string' ? opts : opts && opts.hash;
  const maxBytes = (typeof opts === 'object' && opts && opts.maxBytes) || 2 * 1024 * 1024; // 2 MB default
  if (!hash) throw new Error('Hash required');

  const parents = await commitParents(g, hash);
  const mArgs = commitDiffArgs(parents);

  // Stat summary (lightweight)
  const show = await g.show([...mArgs, hash, '--stat']);

  // Per-file changes summary (cheap — just file names and add/del counts)
  let files = [];
  try {
    const raw = await g.raw(['show', ...mArgs, '--numstat', '--format=', hash]);
    files = raw.split('\n').filter(Boolean).map(line => {
      const parts = line.split('\t');
      if (parts.length < 3) return null;
      const [adds, dels, path] = parts;
      return {
        path,
        adds: adds === '-' ? null : parseInt(adds, 10) || 0,
        dels: dels === '-' ? null : parseInt(dels, 10) || 0,
        binary: adds === '-' && dels === '-'
      };
    }).filter(Boolean);
  } catch (e) {}

  // Full diff (potentially huge). Use raw + maxBuffer guard.
  let diff = '';
  let diffTruncated = false;
  let diffBytes = 0;
  try {
    diff = await g.show([...mArgs, ...wsArgs(opts), hash]);
    diffBytes = Buffer.byteLength(diff, 'utf8');
    if (diffBytes > maxBytes) {
      // Truncate at a line boundary
      const cut = diff.lastIndexOf('\n', maxBytes);
      diff = diff.slice(0, cut > 0 ? cut : maxBytes);
      diffTruncated = true;
    }
  } catch (e) {
    diff = '(failed to load diff: ' + (e.message || e) + ')';
  }

  // The renderer builds its file list from the diff text, so a cut diff would lose every
  // file below the cut. Name the whole set (same diff machinery and rename detection as the
  // `git show` above, so paths and order agree) and let the renderer load the rest on demand.
  // -z because a quoted path would not match the one the renderer decodes from the diff.
  let fileList = null;
  if (diffTruncated) {
    try {
      fileList = ud.parseNameStatusZ(await g.raw(['show', ...mArgs, '--name-status', '-z', '--format=', hash]));
    } catch (e) { /* the browser falls back to the files the cut diff names */ }
  }

  // What the first-parent view cannot show: which files the merge itself changed. The
  // combined diff's file list is exactly that — a path differing from every parent, in a
  // way not taken whole from one side: a conflict resolution, or an edit made in the merge.
  // It costs what `git show` on a merge always cost, since the combined diff was its default.
  let merge = null;
  if (parents.length > 1) {
    let resolved = [];
    try {
      resolved = (await g.raw(['show', '--cc', '--name-only', '-z', '--format=', hash]))
        .split('\0').filter(Boolean);
    } catch (e) { /* the list still renders; it just marks nothing */ }
    merge = { parents, resolved };
  }

  return { show, diff, files, diffTruncated, diffBytes, fileList, merge };
}));

// Get the diff for a single file from a commit. Used for lazy-loading per-file
// diffs when the full commit diff is too large to render at once.
// - A rename needs `oldPath` too: limited to the new path alone, git sees no source to pair
//   it with and reports the file as added (verified).
// - Pathspecs are `:(literal)`: Unity paths contain `[ ]`, and as a glob `a[1].txt` also
//   matches `a1.txt`, so the "one file" diff would carry a second one (verified).
ipcMain.handle('repo:showCommitFileDiff', wrap(async (_, { hash, path: filePath, oldPath, maxBytes, ignoreWhitespace }) => {
  const g = ensureGit();
  if (!hash || !filePath) throw new Error('hash and path required');
  const cap = maxBytes || 1024 * 1024;
  const paths = (oldPath && oldPath !== filePath) ? [oldPath, filePath] : [filePath];
  // Same view as repo:showCommit, or a merge's file would come back as a combined diff.
  const mArgs = commitDiffArgs(await commitParents(g, hash));
  const diff = await g.show([...mArgs, ...wsArgs({ ignoreWhitespace }), hash, '--', ...paths.map(p => ':(literal)' + p)]);
  const bytes = Buffer.byteLength(diff, 'utf8');
  if (bytes > cap) {
    const cut = diff.lastIndexOf('\n', cap);
    return { diff: diff.slice(0, cut > 0 ? cut : cap), truncated: true, bytes };
  }
  return { diff, truncated: false, bytes };
}));

// ---- Export changes (commit preview → ✉ Export changes…) ------------------------------
// Some files of a commit written out as Markdown and plain text, for a teammate who cannot
// take the commit and has to redo the edits by hand. Parsing and formatting are pure, in
// lib/change-export.js; this half runs git.
//
// - Diffed fresh rather than reusing the preview's text: the preview may be cut at 2 MB, and
//   the export wants its own context size (or -W, the whole function).
// - C# goes through git's `csharp` diff driver so a hunk header names the method; git's
//   default function finder only sees unindented lines and C# methods never are (the same
//   trick, and the same caveat, as the Debug Toolkit's method history).
// - Same first-parent view as the preview, :(literal) pathspecs for Unity's `[ ]` paths,
//   --no-textconv/--no-ext-diff so an LFS file reads as its pointer and is reported as such.
const EXPORT_MAX_BYTES = 3 * 1024 * 1024;

ipcMain.handle('repo:exportCommitChanges', wrap(async (_, opts) => {
  const o = opts || {};
  const g = ensureGit();
  const hash = String(o.hash || '').trim();
  if (!/^[0-9a-f]{4,64}$/i.test(hash)) throw new Error('Commit hash required');
  const selected = Array.from(new Set((o.paths || []).filter(p => typeof p === 'string' && p)));
  const context = o.context === 'function' ? 'function' : Math.max(0, Math.min(50, parseInt(o.context, 10) || 3));

  const parents = await commitParents(g, hash);
  const mArgs = commitDiffArgs(parents);
  const nameStatus = ud.parseNameStatusZ(await g.raw(['show', ...mArgs, '--name-status', '-z', '--format=', hash]));
  // Nothing ticked means the whole commit.
  const wanted = selected.length ? selected : nameStatus.map(r => r.path);
  const specs = ce.exportPathspecs(wanted, nameStatus).map(p => ':(literal)' + p);

  const sep = '\u0001';
  const meta = (await g.raw(['log', '-1', `--format=%H${sep}%h${sep}%an${sep}%aI${sep}%s`, hash, '--'])).trim().split(sep);

  const attrFile = path.join(os.tmpdir(), `gitgood-csharp-attr-${process.pid}`);
  fs.writeFileSync(attrFile, '*.cs diff=csharp\n', 'utf8');
  const flags = ['--format=', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames',
    context === 'function' ? '--function-context' : `-U${context}`, ...wsArgs(o)];

  let text = '';
  let truncated = false;
  if (specs.length) {
    await forEachPathChunk(specs, async (chunk) => {
      if (truncated) return;
      const budget = EXPORT_MAX_BYTES - Buffer.byteLength(text, 'utf8');
      const r = await gitCapture(['-c', `core.attributesFile=${attrFile.replace(/\\/g, '/')}`,
        'show', ...mArgs, ...flags, hash, '--', ...chunk], budget);
      if (r.code !== 0 && !r.truncated) throw new Error((r.err || '').trim() || `git show exited ${r.code}`);
      let out = r.out;
      if (r.truncated) {
        truncated = true;
        const cut = out.lastIndexOf('\n');
        out = cut > 0 ? out.slice(0, cut + 1) : '';
      }
      text += out;
    });
  }

  const files = ce.parseExportDiff(text);
  if (truncated && files.length) files[files.length - 1].cut = true;
  const shown = new Set();
  for (const f of files) { shown.add(f.path); if (f.oldPath) shown.add(f.oldPath); }
  const exp = {
    commit: { hash: meta[0] || hash, short: meta[1] || hash.slice(0, 7), author: meta[2] || '',
              date: meta[3] || '', subject: meta[4] || '' },
    files,
    missing: wanted.filter(p => !shown.has(p)),
    truncated,
    ignoreWhitespace: !!o.ignoreWhitespace,
    totalInCommit: nameStatus.length
  };
  return {
    markdown: ce.formatMarkdown(exp),
    text: ce.formatText(exp),
    fileCount: files.length,
    truncated,
    short: exp.commit.short
  };
}));

// Save an export (or any text the renderer produced) through a save dialog. The text is
// written as given, UTF-8 — nothing to translate.
ipcMain.handle('repo:saveTextExport', wrap(async (_, opts) => {
  const o = opts || {};
  const name = String(o.defaultName || 'changes.md').replace(/[\\/:*?"<>|]/g, '_');
  const result = await dialog.showSaveDialog(mainWindow, {
    title: o.title || 'Save Changes',
    defaultPath: path.join(app.getPath('documents'), name),
    // The filter matching the default name first, or the dialog would swap its extension.
    filters: (/\.txt$/i.test(name)
      ? [{ name: 'Text', extensions: ['txt'] }, { name: 'Markdown', extensions: ['md'] }]
      : [{ name: 'Markdown', extensions: ['md'] }, { name: 'Text', extensions: ['txt'] }])
      .concat([{ name: 'All Files', extensions: ['*'] }]),
    properties: ['showOverwriteConfirmation']
  });
  if (result.canceled || !result.filePath) return { saved: false, canceled: true };
  fs.writeFileSync(result.filePath, String(o.content || ''), 'utf8');
  return { saved: true, path: result.filePath };
}));

ipcMain.handle('repo:rawCommand', wrap(async (_, args) => {
  const g = ensureGit();
  if (!Array.isArray(args)) throw new Error('Args must be array');
  return await g.raw(args);
}));

ipcMain.handle('shell:openExternal', (_, url) => {
  shell.openExternal(url);
  return { ok: true };
});

// ============================================
// EMBEDDED TERMINAL — a persistent shell session (Git Bash on Windows if present,
// otherwise the system shell). Commands are written to the shell's stdin and output
// is streamed back to the renderer, so cd / env / shell state persist like a real
// terminal. Not a full PTY (no curses/interactive editors), but behaves like Git Bash
// for command-line git work.
// ============================================
let _term = null; // { proc, type }

function _findShell() {
  if (process.platform === 'win32') {
    const candidates = [
      process.env.ProgramW6432 && path.join(process.env.ProgramW6432, 'Git', 'bin', 'bash.exe'),
      process.env.ProgramFiles && path.join(process.env.ProgramFiles, 'Git', 'bin', 'bash.exe'),
      process.env['ProgramFiles(x86)'] && path.join(process.env['ProgramFiles(x86)'], 'Git', 'bin', 'bash.exe'),
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files (x86)\\Git\\bin\\bash.exe'
    ].filter(Boolean);
    for (const c of candidates) {
      try { if (fs.existsSync(c)) return { cmd: c, args: ['--noprofile', '--norc'], type: 'bash', label: 'Git Bash' }; } catch (e) {}
    }
    return { cmd: process.env.COMSPEC || 'cmd.exe', args: ['/Q'], type: 'cmd', label: 'Command Prompt' };
  }
  const sh = process.env.SHELL || '/bin/bash';
  return { cmd: sh, args: [], type: 'bash', label: path.basename(sh) };
}

ipcMain.handle('term:start', (_e, opts) => {
  const { spawn } = require('child_process');
  if (_term && _term.proc) { try { _term.proc.kill(); } catch (e) {} _term = null; }
  const cwd = (opts && opts.cwd) || currentRepoPath || os.homedir();
  const sh = _findShell();
  // Disable pagers/color so output streams cleanly into a non-TTY pipe.
  const env = Object.assign({}, process.env, {
    TERM: 'dumb', GIT_PAGER: 'cat', PAGER: 'cat', GIT_TERMINAL_PROMPT: '0'
  });
  let proc;
  try {
    proc = spawn(sh.cmd, sh.args, { cwd, env, windowsHide: true });
  } catch (err) {
    return { ok: false, error: err.message };
  }
  _term = { proc, type: sh.type };
  const send = (channel, data) => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(channel, data);
  };
  proc.stdout.on('data', d => send('term:data', { data: d.toString() }));
  proc.stderr.on('data', d => send('term:data', { data: d.toString() }));
  proc.on('error', (err) => send('term:data', { data: '\n[shell error] ' + err.message + '\n' }));
  proc.on('exit', (code) => {
    // Only report the exit if this is still the active terminal. When restarting,
    // the old process is killed and replaced; its (async) exit must NOT bubble up
    // and tear down the freshly started session.
    if (_term && _term.proc === proc) { _term = null; send('term:exit', { code }); }
  });
  return { ok: true, data: { cwd, shell: sh.cmd, type: sh.type, label: sh.label } };
});

ipcMain.handle('term:input', (_e, text) => {
  if (!_term || !_term.proc) return { ok: false, error: 'No active terminal' };
  try { _term.proc.stdin.write(text); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('term:signal', (_e, sig) => {
  if (!_term || !_term.proc) return { ok: false, error: 'No active terminal' };
  try { _term.proc.kill(sig || 'SIGINT'); return { ok: true }; }
  catch (err) { return { ok: false, error: err.message }; }
});

ipcMain.handle('term:kill', () => {
  if (_term && _term.proc) { try { _term.proc.kill(); } catch (e) {} _term = null; }
  return { ok: true };
});


// ============================================
// CONFLICT RESOLUTION
// ============================================

// A conflicted file bigger than this is never read into memory as text, never scanned for
// markers, and never handed to the hunk editor. The number is not about how much text is
// comfortable to read — it is about survival: a merge that touches hundreds of LFS-backed
// binaries leaves each of them in the working tree at full size, and reading them all in one
// pass is how the main process ran out of memory and took the window with it.
const CONFLICT_TEXT_MAX_BYTES = 5 * 1024 * 1024;

// git-lfs writes this as the first line of every pointer file.
const LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';

function fmtBytes(n) {
  if (!(n > 0)) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(u.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  const v = n / Math.pow(1024, i);
  return `${i === 0 ? v : v.toFixed(v < 10 ? 1 : 0)} ${u[i]}`;
}

// Detect any in-progress operation (merge, rebase, cherry-pick, revert) and list conflicts.
// Returns { operation, conflicts: [{ path, indexStatus, workingDir, ours, theirs, base, deletedInOurs, deletedInTheirs, isBinary, isLfs, isLarge, size }] }
ipcMain.handle('repo:conflictState', wrap(async () => {
  const g = ensureGit();

  // What operation is underway?
  const operation = operationInProgress(currentRepoPath);

  // Parse `git ls-files --unmerged` for stage info.
  // Output: <mode> <hash> <stage>\t<path>
  // Stage 1 = base, 2 = ours, 3 = theirs.
  let unmerged = '';
  try { unmerged = await g.raw(['ls-files', '--unmerged']); } catch (e) {}
  const byPath = new Map();
  unmerged.split('\n').filter(Boolean).forEach(line => {
    const m = line.match(/^(\d+)\s+([0-9a-f]+)\s+(\d+)\t(.+)$/);
    if (!m) return;
    const [, mode, hash, stage, p] = m;
    if (!byPath.has(p)) byPath.set(p, { path: p });
    const entry = byPath.get(p);
    if (stage === '1') entry.base = hash;
    else if (stage === '2') entry.ours = hash;
    else if (stage === '3') entry.theirs = hash;
  });

  // Cross-reference with status for working dir state
  let status;
  try { status = await g.status(); } catch (e) { status = { files: [] }; }
  const conflicts = [];
  for (const [p, entry] of byPath.entries()) {
    const f = (status.files || []).find(x => x.path === p);
    const idx = f ? f.index : ' ';
    const wt = f ? f.working_dir : ' ';
    entry.indexStatus = idx;
    entry.workingDir = wt;
    entry.deletedInOurs = !entry.ours;        // missing stage 2 = deleted in HEAD
    entry.deletedInTheirs = !entry.theirs;    // missing stage 3 = deleted in incoming

    // Check if file currently has conflict markers.
    // Only the first 8 KB is ever read up front — that is all the binary heuristic and the
    // LFS-pointer test need, and it is what keeps a working tree full of conflicted binaries
    // from being pulled into memory just to draw a file list.
    const fullPath = path.join(currentRepoPath, p);
    let hasMarkers = false;
    let isBinary = false;
    let isLfs = false;
    let isLarge = false;
    let size = 0;
    let resolved = false;
    if (fs.existsSync(fullPath)) {
      try {
        size = fs.statSync(fullPath).size;
        const head = Buffer.alloc(Math.min(size, 8192));
        if (head.length) {
          const fd = fs.openSync(fullPath, 'r');
          try { fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
        }
        // Heuristic: any NUL byte = binary (git's own rule)
        for (let i = 0; i < head.length; i++) {
          if (head[i] === 0) { isBinary = true; break; }
        }
        if (!isBinary) {
          isLfs = head.toString('utf8', 0, Math.min(head.length, 256)).startsWith(LFS_POINTER_PREFIX);
          isLarge = size > CONFLICT_TEXT_MAX_BYTES;
          // Scanning for markers means reading the whole thing, so it only happens for files
          // small enough that the hunk editor could open them anyway. A large file is left
          // with hasMarkers/looksResolved false: the renderer offers a side-pick instead.
          if (!isLarge) {
            const text = fs.readFileSync(fullPath, 'utf8');
            hasMarkers = /^<{7} |^={7}$|^>{7} /m.test(text);
            resolved = !hasMarkers;
          }
        }
      } catch (e) {}
    } else {
      // File doesn't exist — possibly already resolved by deletion
      resolved = entry.deletedInTheirs || entry.deletedInOurs;
    }
    entry.hasMarkers = hasMarkers;
    entry.isBinary = isBinary;
    entry.isLfs = isLfs;
    entry.isLarge = isLarge;
    entry.size = size;
    // "Resolved" means it's no longer in the unmerged index (so it wouldn't be here),
    // but we also flag files that look done (no markers, content exists, both sides have stages)
    entry.looksResolved = resolved;

    conflicts.push(entry);
  }

  return { operation, conflicts };
}));

// Get the three versions of a conflicted file (base / ours / theirs) as text.
ipcMain.handle('repo:conflictVersions', wrap(async (_, filePath) => {
  const g = ensureGit();
  if (!filePath) throw new Error('File path required');

  const getStage = async (n) => {
    try {
      const buf = await g.raw(['show', `:${n}:${filePath}`]);
      return buf;
    } catch (e) {
      return null;
    }
  };

  const [base, ours, theirs] = await Promise.all([getStage(1), getStage(2), getStage(3)]);

  // Also return the current working-tree content (with conflict markers)
  let current = null;
  try {
    const fullPath = path.join(currentRepoPath, filePath);
    if (fs.existsSync(fullPath)) {
      current = fs.readFileSync(fullPath, 'utf8');
    }
  } catch (e) {}

  return { base, ours, theirs, current };
}));

// Resolve a conflict by writing new content to the file (does NOT stage).
ipcMain.handle('repo:writeFile', wrap(async (_, { path: filePath, content }) => {
  if (!filePath) throw new Error('File path required');
  const fullPath = path.join(currentRepoPath, filePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content, 'utf8');
  return true;
}));

// Resolve a conflict by accepting one side wholesale.
// side: 'ours' | 'theirs'
ipcMain.handle('repo:conflictResolveSide', wrap(async (_, { filePath, side }) => {
  const g = ensureGit();
  if (!filePath) throw new Error('File path required');
  if (side !== 'ours' && side !== 'theirs') throw new Error('side must be "ours" or "theirs"');
  await g.raw(['checkout', `--${side}`, '--', filePath]);
  // Stage the result so the conflict is marked resolved
  await g.add(filePath);
  return true;
}));

// Mark a conflicted file as resolved (stages it as-is). Caller should verify markers are gone.
ipcMain.handle('repo:conflictMarkResolved', wrap(async (_, filePath) => {
  const g = ensureGit();
  if (!filePath) throw new Error('File path required');
  // Read the file to verify no markers remain (safety net for the user)
  const fullPath = path.join(currentRepoPath, filePath);
  if (fs.existsSync(fullPath)) {
    const text = fs.readFileSync(fullPath, 'utf8');
    if (/^<{7} |^={7}$|^>{7} /m.test(text)) {
      throw new Error('File still contains conflict markers. Resolve all hunks before marking as resolved.');
    }
  }
  await g.add(filePath);
  return true;
}));

// For modify/delete conflicts: keep the file (the modified side) or delete it.
ipcMain.handle('repo:conflictKeepFile', wrap(async (_, filePath) => {
  const g = ensureGit();
  await g.add(filePath);
  return true;
}));

ipcMain.handle('repo:conflictDeleteFile', wrap(async (_, filePath) => {
  const g = ensureGit();
  // git rm to remove from tree and stage the deletion
  await g.raw(['rm', '-f', '--', filePath]);
  return true;
}));

// Resolve a conflicted file by taking exactly one side. Works for text and binary
// conflicts. Internally: `git checkout --ours/--theirs -- <file>` then stage it.
ipcMain.handle('repo:conflictUseOurs', wrap(async (_, filePath) => {
  const g = ensureGit();
  await g.raw(['checkout', '--ours', '--', filePath]);
  await g.add(filePath);
  return true;
}));
ipcMain.handle('repo:conflictUseTheirs', wrap(async (_, filePath) => {
  const g = ensureGit();
  await g.raw(['checkout', '--theirs', '--', filePath]);
  await g.add(filePath);
  return true;
}));

// Restore conflict markers if the user wants to start over.
ipcMain.handle('repo:conflictRestoreMarkers', wrap(async (_, filePath) => {
  const g = ensureGit();
  await g.raw(['checkout', '-m', '--', filePath]);
  return true;
}));

// Run a command that would open an editor for a commit message, keeping the message git
// prepared (":" is git's own no-op editor). There is no terminal behind this process: with no
// GUI editor configured git starts vim, invisibly, and waits for it forever. Through gitRun
// because simple-git refuses an editor in the environment, and for the exit code.
//
// An interactive rebase planned here still has messages to give out: its editor is ours.
async function gitKeepMessage(args) {
  const editor = args[0] === 'rebase' && fs.existsSync(rebaseMessagesPath()) ? writeRebaseEditorScript(null, null) : null;
  let r;
  try {
    r = await gitRun(args, editor ? editor.env : { GIT_EDITOR: ':', GIT_SEQUENCE_EDITOR: ':' });
  } finally {
    if (editor) { try { fs.unlinkSync(editor.script); } catch (e) { /* best effort */ } }
  }
  if (r.code !== 0) throw new Error([r.out, r.err].map(s => s.trim()).filter(Boolean).join('\n') || `git ${args[0]} exited with code ${r.code}`);
  return r.out;
}

// Which commit an operation is stopped on, as text to compare ('' for none).
function pausedAt() {
  const dir = resolveGitDir(currentRepoPath);
  return ['rebase-merge/done', 'rebase-apply/next', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'MERGE_HEAD'].map(f => {
    try { return fs.readFileSync(path.join(dir, f), 'utf8'); } catch (e) { return ''; }
  }).join('\0');
}

const unmergedPaths = async () => parseUnmergedPaths((await gitRun(['ls-files', '-z', '--unmerged'])).out);

// Move a paused operation on. Stopping again on the next commit's conflicts is an ordinary
// outcome for a rebase of several commits, not a failure: { conflicted: [paths] }.
async function advanceOperation(args) {
  // Only if it moved on. A --continue refused over unresolved files, or a --skip that failed,
  // is still on the same commit with the same conflicts.
  const before = pausedAt();
  try { await gitKeepMessage(args); } catch (e) {
    const conflicted = pausedAt() === before ? [] : await unmergedPaths();
    if (!conflicted.length) throw e;
    return { conflicted };
  }
  return {};
}

// Continue / abort the ongoing operation.
ipcMain.handle('repo:operationContinue', wrap(async () => {
  ensureGit();
  const op = operationInProgress(currentRepoPath);
  if (!op) throw new Error('No operation in progress');

  const r = await advanceOperation(op === 'merge' ? ['commit', '--no-edit'] : [op, '--continue']);
  return { operation: op, continued: true, ...r };
}));

ipcMain.handle('repo:operationAbort', wrap(async () => {
  const g = ensureGit();
  const op = operationInProgress(currentRepoPath);
  if (!op) throw new Error('No operation in progress');
  await g.raw([op, '--abort']);
  return { operation: op, aborted: true };
}));

// Inspect things git is intentionally hiding: empty folders (untrackable by design)
// and gitignore'd content. Helps the user understand why their changes don't appear.
ipcMain.handle('repo:inspectHidden', wrap(async () => {
  const g = ensureGit();
  const result = { emptyFolders: [], ignored: [] };

  // Walk the working tree (bounded) and find folders with no tracked or trackable content.
  // Returns true if the folder has any file (not just subdirectories) inside it (recursively).
  function walk(dir, rel, depth) {
    if (depth > 6) return true; // bound recursion; assume non-empty to be safe
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (e) { return true; }
    // Skip noise (hidden files, node_modules, .git)
    const visible = entries.filter(e => !e.name.startsWith('.') && e.name !== 'node_modules');
    if (visible.length === 0) {
      // Truly empty leaf folder
      if (rel) result.emptyFolders.push(rel);
      return false;
    }
    let hasFile = false;
    for (const e of visible) {
      if (e.isDirectory()) {
        const childHasFile = walk(path.join(dir, e.name), rel ? rel + '/' + e.name : e.name, depth + 1);
        if (childHasFile) hasFile = true;
      } else {
        hasFile = true;
      }
    }
    // If this folder only contains other (empty) folders, it's also effectively empty
    if (!hasFile && rel) result.emptyFolders.push(rel);
    return hasFile;
  }
  try { walk(currentRepoPath, '', 0); } catch (e) {}

  // Ignored content (excluding standard noise)
  try {
    const out = await g.raw(['status', '--porcelain', '--ignored=traditional']);
    // Lines starting with !! are ignored
    result.ignored = out.split('\n').filter(l => l.startsWith('!!')).map(l => l.slice(3));
  } catch (e) {}

  return result;
}));

// Add a .gitkeep file inside a folder so git can track it.
ipcMain.handle('repo:addGitkeep', wrap(async (_, folderRelPath) => {
  if (!folderRelPath) throw new Error('Folder path required');
  const full = path.join(currentRepoPath, folderRelPath, '.gitkeep');
  fs.mkdirSync(path.dirname(full), { recursive: true });
  if (!fs.existsSync(full)) fs.writeFileSync(full, '', 'utf8');
  return { created: full };
}));

// Append one or more paths to the repo-root .gitignore. Each entry is anchored with a
// leading slash (e.g. "/build/out.log") so it ignores exactly that path from the repo
// root rather than any same-named file elsewhere. Paths already present (in either the
// anchored or bare form) are skipped, and the existing newline style is preserved.
ipcMain.handle('repo:addToGitignore', wrap(async (_, paths) => {
  const list = (Array.isArray(paths) ? paths : [paths]).filter(Boolean);
  if (!list.length) throw new Error('No paths provided');
  const giPath = path.join(currentRepoPath, '.gitignore');
  let content = fs.existsSync(giPath) ? fs.readFileSync(giPath, 'utf8') : '';
  const eol = /\r\n/.test(content) ? '\r\n' : '\n';
  const existing = new Set(content.split(/\r?\n/).map(l => l.trim()).filter(Boolean));
  const toAdd = [];
  for (const p of list) {
    const anchored = '/' + String(p).replace(/\\/g, '/').replace(/^\/+/, '');
    if (existing.has(anchored) || existing.has(anchored.slice(1))) continue;
    existing.add(anchored);
    toAdd.push(anchored);
  }
  if (!toAdd.length) return { added: [], already: list.length };
  // Ensure the file ends with a newline before we append the new block.
  let out = content;
  if (out.length && !/\n$/.test(out)) out += eol;
  out += toAdd.join(eol) + eol;
  fs.writeFileSync(giPath, out, 'utf8');
  return { added: toAdd };
}));
// Returns { hunks: [{ type, lines }] } where type is 'common' | 'conflict'.
// A 'conflict' hunk has { ours: [lines], theirs: [lines], base: [lines | null] }
// (base is present only for diff3-style markers).
ipcMain.handle('repo:parseConflictFile', wrap(async (_, filePath) => {
  const fullPath = path.join(currentRepoPath, filePath);
  if (!fs.existsSync(fullPath)) throw new Error('File not found: ' + filePath);
  // Refuse before reading rather than after: this is the call the resolver makes on the file
  // you clicked, and a conflicted LFS binary sitting in the working tree at full size would
  // otherwise be loaded, decoded as UTF-8 and shipped over IPC as one string.
  const size = fs.statSync(fullPath).size;
  if (size > CONFLICT_TEXT_MAX_BYTES) {
    throw new Error(`${filePath} is ${fmtBytes(size)} — too large to open in the hunk editor.`);
  }
  const text = fs.readFileSync(fullPath, 'utf8');
  return parseConflictMarkers(text);
}));

function parseConflictMarkers(text) {
  // Detect line-ending style. We preserve it on output (we don't strip \r unless we have to).
  // Split on \n; if lines end with \r we'll strip them only when matching markers,
  // and remember the EOL style so we can reconstruct correctly.
  const usesCRLF = /\r\n/.test(text);
  const lines = text.split('\n');
  const hunks = [];
  let common = [];
  let i = 0;

  // Helper: strip a trailing \r so marker detection works on CRLF files
  const norm = (l) => (l && l.endsWith('\r')) ? l.slice(0, -1) : l;

  while (i < lines.length) {
    const line = norm(lines[i]);
    if (line.startsWith('<<<<<<< ')) {
      if (common.length) {
        hunks.push({ type: 'common', lines: common });
        common = [];
      }
      const oursLabel = line.slice(8);
      const ours = [];
      const theirs = [];
      const base = [];
      let inOurs = true, inBase = false, inTheirs = false;
      let theirsLabel = '';
      i++;
      while (i < lines.length) {
        const raw = lines[i];
        const l = norm(raw);
        if (l.startsWith('|||||||')) {
          // diff3-style ancestor marker
          inOurs = false; inBase = true; inTheirs = false;
          i++; continue;
        }
        if (l === '=======') {
          inOurs = false; inBase = false; inTheirs = true;
          i++; continue;
        }
        if (l.startsWith('>>>>>>> ')) {
          theirsLabel = l.slice(8);
          i++; break;
        }
        // Push the normalized (CR-stripped) content. We'll reattach the right EOL when writing.
        if (inOurs) ours.push(l);
        else if (inBase) base.push(l);
        else if (inTheirs) theirs.push(l);
        i++;
      }
      hunks.push({
        type: 'conflict',
        oursLabel,
        theirsLabel,
        ours,
        theirs,
        base: base.length ? base : null
      });
    } else {
      // Keep normalized content here too
      common.push(line);
      i++;
    }
  }
  if (common.length) hunks.push({ type: 'common', lines: common });
  return { hunks, eol: usesCRLF ? '\r\n' : '\n' };
}

// ============================================
// SSH KEY GENERATOR
// ============================================
const { generateKeyPairSync } = require('crypto');

// OpenSSH key-encoding helpers live in lib/ssh-keys.js
const { sshString, sshMpint, fromB64Url, ed25519PublicSsh, rsaPublicSsh, ecdsaPublicSsh, fingerprintFromPublicLine, defaultKeyName } = require('./lib/ssh-keys');

// Generate a key pair. Options:
//   { type: 'ed25519'|'rsa'|'ecdsa', bits?: 2048|3072|4096, curve?: 'P-256'|'P-384'|'P-521',
//     comment?: string, passphrase?: string }
// Returns: { type, bits, curve, comment, publicLine, privatePem, fingerprint, suggestedName }
ipcMain.handle('ssh:generateKey', wrap(async (_, opts) => {
  opts = opts || {};
  const type = opts.type || 'ed25519';
  const comment = (opts.comment || '').trim();
  const passphrase = opts.passphrase || '';
  let publicLine, privatePem, bits = null, curve = null, suggestedName;

  const privateExportOpts = { type: 'pkcs8', format: 'pem' };
  if (passphrase) {
    privateExportOpts.cipher = 'aes-256-cbc';
    privateExportOpts.passphrase = passphrase;
  }

  if (type === 'ed25519') {
    const kp = generateKeyPairSync('ed25519');
    publicLine = ed25519PublicSsh(kp.publicKey.export({ format: 'jwk' }), comment);
    privatePem = kp.privateKey.export(privateExportOpts);
    suggestedName = 'id_ed25519';
  } else if (type === 'rsa') {
    bits = opts.bits && [2048, 3072, 4096].includes(opts.bits) ? opts.bits : 3072;
    if (bits < 2048) throw new Error('RSA keys must be at least 2048 bits');
    const kp = generateKeyPairSync('rsa', { modulusLength: bits });
    publicLine = rsaPublicSsh(kp.publicKey.export({ format: 'jwk' }), comment);
    privatePem = kp.privateKey.export(privateExportOpts);
    suggestedName = 'id_rsa';
  } else if (type === 'ecdsa') {
    const curveJsName = {
      'P-256': 'prime256v1',
      'P-384': 'secp384r1',
      'P-521': 'secp521r1'
    };
    curve = opts.curve && curveJsName[opts.curve] ? opts.curve : 'P-256';
    const kp = generateKeyPairSync('ec', { namedCurve: curveJsName[curve] });
    publicLine = ecdsaPublicSsh(kp.publicKey.export({ format: 'jwk' }), comment);
    privatePem = kp.privateKey.export(privateExportOpts);
    suggestedName = 'id_ecdsa';
  } else {
    throw new Error('Unsupported key type: ' + type);
  }

  return {
    type, bits, curve, comment,
    publicLine,
    privatePem: typeof privatePem === 'string' ? privatePem : privatePem.toString('utf8'),
    fingerprint: fingerprintFromPublicLine(publicLine),
    suggestedName
  };
}));

// Save a key file. Shows a save dialog with a sensible default location and filename.
// opts: { content, defaultName, kind: 'private'|'public', startDir? }
// Returns: { saved: true, filePath } or { saved: false, canceled: true }
ipcMain.handle('ssh:saveKey', async (_, opts) => {
  opts = opts || {};
  const startDir = opts.startDir || path.join(os.homedir(), '.ssh');
  // Create ~/.ssh if it doesn't exist (helpful default)
  try { fs.mkdirSync(startDir, { recursive: true, mode: 0o700 }); } catch (e) {}

  const defaultPath = path.join(startDir, opts.defaultName || 'id_key');
  const result = await dialog.showSaveDialog(mainWindow, {
    title: opts.kind === 'public' ? 'Save Public Key' : 'Save Private Key',
    defaultPath,
    properties: ['showOverwriteConfirmation']
  });
  if (result.canceled || !result.filePath) return { ok: true, data: { saved: false, canceled: true } };

  try {
    // Ensure parent exists
    fs.mkdirSync(path.dirname(result.filePath), { recursive: true });
    // Write with restrictive perms for private keys (0o600); 0o644 for public
    fs.writeFileSync(result.filePath, opts.content, { mode: opts.kind === 'private' ? 0o600 : 0o644 });
    // Also explicitly chmod on Unix (writeFileSync ignores mode if file exists)
    if (process.platform !== 'win32') {
      try { fs.chmodSync(result.filePath, opts.kind === 'private' ? 0o600 : 0o644); } catch (e) {}
    }
    return { ok: true, data: { saved: true, filePath: result.filePath } };
  } catch (err) {
    return { ok: false, error: err.message || String(err) };
  }
});

// Get a sensible default identity (~/.ssh) — used by the dialog to pre-fill paths.
ipcMain.handle('ssh:defaultIdentity', () => {
  return {
    ok: true,
    data: {
      sshDir: path.join(os.homedir(), '.ssh'),
      username: os.userInfo().username,
      hostname: os.hostname()
    }
  };
});

// ============================================
// DISK MANAGEMENT
// ============================================

const fsp = require('fs').promises;

// Cancellation + progress state. A single inflight scan is allowed; calling
// repo:diskUsage again cancels the previous one.
let _diskScanToken = 0;
function _isCurrentToken(token) { return token === _diskScanToken; }

// Throttle progress emissions to avoid flooding IPC. We send at most ~20/sec.
function makeProgressEmitter(win, token) {
  let lastEmit = 0;
  return function emit(payload) {
    if (!_isCurrentToken(token)) return;
    const now = Date.now();
    // Always emit terminal events ({done:true}); throttle the rest
    if (!payload.done && now - lastEmit < 50) return;
    lastEmit = now;
    if (win && !win.isDestroyed()) {
      try { win.webContents.send('disk:progress', payload); } catch (e) {}
    }
  };
}

// Async directory size walk. Reports bytes + files-seen as it goes.
// Yields to the event loop every CHUNK entries so other IPC handlers can run.
async function dirSizeAsync(dir, opts) {
  const { token, onProgress, depthBudget = 12, label } = opts || {};
  if (depthBudget < 0) return 0;
  if (!_isCurrentToken(token)) throw new Error('cancelled');

  let total = 0;
  let filesSeen = 0;
  // Use an explicit stack to avoid blowing the call stack on deep trees,
  // and to make yielding/cancellation natural.
  const stack = [{ dir, depth: 0 }];
  const CHUNK_YIELD = 200; // yield every N entries
  let sinceYield = 0;

  while (stack.length) {
    if (!_isCurrentToken(token)) throw new Error('cancelled');
    const { dir: cur, depth } = stack.pop();
    if (depth > depthBudget) continue;
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); }
    catch (e) { continue; }
    for (const e of entries) {
      const full = path.join(cur, e.name);
      try {
        if (e.isDirectory()) {
          stack.push({ dir: full, depth: depth + 1 });
        } else if (e.isFile()) {
          const st = await fsp.stat(full);
          total += st.size;
          filesSeen++;
        }
      } catch (err) { /* skip unreadable */ }
      sinceYield++;
      if (sinceYield >= CHUNK_YIELD) {
        sinceYield = 0;
        if (onProgress) onProgress({ phase: label || 'scanning', bytes: total, files: filesSeen });
        // Yield to the event loop so other IPC calls (incl. cancellation) can run
        await new Promise(r => setImmediate(r));
        if (!_isCurrentToken(token)) throw new Error('cancelled');
      }
    }
  }
  if (onProgress) onProgress({ phase: label || 'scanning', bytes: total, files: filesSeen });
  return { bytes: total, files: filesSeen };
}

// Async file count for a directory.
async function countFilesAsync(dir, opts) {
  const { token, depthBudget = 12 } = opts || {};
  if (depthBudget < 0) return 0;
  if (!_isCurrentToken(token)) throw new Error('cancelled');
  let total = 0;
  const stack = [{ dir, depth: 0 }];
  let sinceYield = 0;
  while (stack.length) {
    if (!_isCurrentToken(token)) throw new Error('cancelled');
    const { dir: cur, depth } = stack.pop();
    if (depth > depthBudget) continue;
    let entries;
    try { entries = await fsp.readdir(cur, { withFileTypes: true }); }
    catch (e) { continue; }
    for (const e of entries) {
      try {
        if (e.isDirectory()) stack.push({ dir: path.join(cur, e.name), depth: depth + 1 });
        else if (e.isFile()) total++;
      } catch (err) {}
      sinceYield++;
      if (sinceYield >= 500) {
        sinceYield = 0;
        await new Promise(r => setImmediate(r));
      }
    }
  }
  return total;
}

ipcMain.handle('repo:diskUsageCancel', wrap(async () => {
  // Bumping the token invalidates any in-flight scan
  _diskScanToken++;
  return true;
}));

ipcMain.handle('repo:diskUsage', wrap(async () => {
  const g = ensureGit();
  if (!currentRepoPath) throw new Error('No repository');

  // Claim a new token (cancels any previous scan)
  const myToken = ++_diskScanToken;
  const win = mainWindow;
  const emit = makeProgressEmitter(win, myToken);

  // Everything big is in the shared directory; a linked worktree has only its index and its
  // own HEAD reflog, in a folder inside it (so the total, which walks it all, counts them too).
  const gitDir = commonGitDir(currentRepoPath);
  const ownGitDir = resolveGitDir(currentRepoPath);
  const isLinked = ownGitDir !== gitDir;

  const subdirs = {
    objects: path.join(gitDir, 'objects'),
    objectsPack: path.join(gitDir, 'objects', 'pack'),
    lfs: path.join(gitDir, 'lfs'),
    logs: path.join(gitDir, 'logs'),
    refs: path.join(gitDir, 'refs'),
    hooks: path.join(gitDir, 'hooks'),
    index: path.join(ownGitDir, 'index'),
    config: path.join(gitDir, 'config')
  };

  const sizes = {
    workingTree: 0, gitTotal: 0, objectsTotal: 0, objectsPacked: 0, objectsLoose: 0,
    lfs: 0, logs: 0, refs: 0, hooks: 0, indexFile: 0, configFile: 0
  };

  // Helper: existsAsync without throwing
  async function exists(p) {
    try { await fsp.access(p); return true; } catch (e) { return false; }
  }

  try {
    // ----- PHASE 1: Working tree -----
    emit({ phase: 'working-tree', label: 'Scanning working tree', bytes: 0, files: 0 });
    try {
      const rootEntries = await fsp.readdir(currentRepoPath, { withFileTypes: true });
      let wtTotal = 0;
      let wtFiles = 0;
      for (const e of rootEntries) {
        if (!_isCurrentToken(myToken)) throw new Error('cancelled');
        if (e.name === '.git') continue;
        const full = path.join(currentRepoPath, e.name);
        if (e.isDirectory()) {
          const sub = await dirSizeAsync(full, {
            token: myToken,
            label: 'working-tree',
            onProgress: (p) => emit({ phase: 'working-tree', label: 'Scanning working tree', bytes: wtTotal + p.bytes, files: wtFiles + p.files })
          });
          wtTotal += sub.bytes;
          wtFiles += sub.files;
        } else if (e.isFile()) {
          try { const st = await fsp.stat(full); wtTotal += st.size; wtFiles++; } catch (er) {}
        }
      }
      sizes.workingTree = wtTotal;
      emit({ phase: 'working-tree', label: 'Working tree done', bytes: wtTotal, files: wtFiles });
    } catch (e) {
      if (e && e.message === 'cancelled') throw e;
    }

    // ----- PHASE 2: .git breakdown -----
    // We walk .git/objects/pack and .git/objects (total) separately so we can
    // derive loose = total - packed without a separate walk.
    if (await exists(gitDir)) {
      // Pack
      if (await exists(subdirs.objectsPack)) {
        emit({ phase: 'objects-pack', label: 'Scanning packed objects', bytes: 0, files: 0 });
        const r = await dirSizeAsync(subdirs.objectsPack, {
          token: myToken, label: 'objects-pack',
          onProgress: (p) => emit({ phase: 'objects-pack', label: 'Scanning packed objects', bytes: p.bytes, files: p.files })
        });
        sizes.objectsPacked = r.bytes;
      }
      // All objects (includes pack + loose). Loose = total - packed.
      if (await exists(subdirs.objects)) {
        emit({ phase: 'objects-total', label: 'Scanning loose objects', bytes: sizes.objectsPacked, files: 0 });
        const r = await dirSizeAsync(subdirs.objects, {
          token: myToken, label: 'objects-total',
          onProgress: (p) => emit({ phase: 'objects-total', label: 'Scanning loose objects', bytes: p.bytes, files: p.files })
        });
        sizes.objectsTotal = r.bytes;
        sizes.objectsLoose = Math.max(0, sizes.objectsTotal - sizes.objectsPacked);
      }
      if (await exists(subdirs.logs)) {
        emit({ phase: 'logs', label: 'Scanning reflog', bytes: 0, files: 0 });
        const r = await dirSizeAsync(subdirs.logs, { token: myToken, label: 'logs', onProgress: (p) => emit({ phase: 'logs', label: 'Scanning reflog', bytes: p.bytes, files: p.files }) });
        sizes.logs = r.bytes;
        if (isLinked) sizes.logs += (await dirSizeAsync(path.join(ownGitDir, 'logs'), { token: myToken, label: 'logs' })).bytes;
      }
      if (await exists(subdirs.refs)) {
        const r = await dirSizeAsync(subdirs.refs, { token: myToken, label: 'refs' });
        sizes.refs = r.bytes;
      }
      if (await exists(subdirs.hooks)) {
        const r = await dirSizeAsync(subdirs.hooks, { token: myToken, label: 'hooks' });
        sizes.hooks = r.bytes;
      }
      try { sizes.indexFile = (await fsp.stat(subdirs.index)).size; } catch (e) {}
      try { sizes.configFile = (await fsp.stat(subdirs.config)).size; } catch (e) {}

      // gitTotal — walk the whole .git directory once
      emit({ phase: 'git-total', label: 'Scanning .git directory', bytes: 0, files: 0 });
      const gt = await dirSizeAsync(gitDir, {
        token: myToken, label: 'git-total',
        onProgress: (p) => emit({ phase: 'git-total', label: 'Scanning .git directory', bytes: p.bytes, files: p.files })
      });
      sizes.gitTotal = gt.bytes;
    }

    // ----- PHASE 3: git counts (cheap) -----
    emit({ phase: 'git-counts', label: 'Reading git metadata', bytes: 0, files: 0 });
    let countStats = {};
    try {
      const out = await g.raw(['count-objects', '-v']);
      out.split('\n').forEach(line => {
        const m = line.match(/^([\w-]+):\s*(\d+)/);
        if (m) countStats[m[1]] = parseInt(m[2], 10);
      });
    } catch (e) {}

    const counts = { localBranches: 0, remoteBranches: 0, tags: 0, stashes: 0, reflogEntries: 0 };
    try { const b = await g.branchLocal(); counts.localBranches = (b.all || []).length; } catch (e) {}
    try { const r = await g.branch(['-r']); counts.remoteBranches = (r.all || []).length; } catch (e) {}
    try { const t = await g.raw(['tag', '--list']); counts.tags = t.split('\n').filter(Boolean).length; } catch (e) {}
    try { const s = await g.raw(['stash', 'list']); counts.stashes = s.split('\n').filter(Boolean).length; } catch (e) {}
    try { const rl = await g.raw(['reflog']); counts.reflogEntries = rl.split('\n').filter(Boolean).length; } catch (e) {}

    // ----- PHASE 4: LFS -----
    let lfsInstalled = false;
    let lfsObjectCount = 0;
    let lfsObjectSize = 0;
    let lfsTracked = [];
    if (await exists(subdirs.lfs)) {
      lfsInstalled = true;
      const lfsObjectsDir = path.join(subdirs.lfs, 'objects');
      if (await exists(lfsObjectsDir)) {
        emit({ phase: 'lfs', label: 'Scanning LFS cache', bytes: 0, files: 0 });
        const r = await dirSizeAsync(lfsObjectsDir, {
          token: myToken, label: 'lfs',
          onProgress: (p) => emit({ phase: 'lfs', label: 'Scanning LFS cache', bytes: p.bytes, files: p.files })
        });
        lfsObjectCount = await countFilesAsync(lfsObjectsDir, { token: myToken });
        lfsObjectSize = r.bytes;
        sizes.lfs = lfsObjectSize;
      }
    }
    const gitattrPath = path.join(currentRepoPath, '.gitattributes');
    if (await exists(gitattrPath)) {
      try {
        const content = await fsp.readFile(gitattrPath, 'utf8');
        const lines = content.split('\n');
        for (const line of lines) {
          if (line.includes('filter=lfs')) {
            const pattern = line.split(/\s+/)[0];
            if (pattern) lfsTracked.push(pattern);
          }
        }
        if (lfsTracked.length) lfsInstalled = true;
      } catch (e) {}
    }

    emit({ phase: 'done', label: 'Complete', bytes: sizes.workingTree + sizes.gitTotal, files: 0, done: true });

    return {
      sizes, countStats, counts,
      sharedGitDir: isLinked ? gitDir : null,
      lfs: { installed: lfsInstalled, objectCount: lfsObjectCount, objectSize: lfsObjectSize, tracked: lfsTracked }
    };
  } catch (err) {
    if (err && err.message === 'cancelled') {
      emit({ phase: 'cancelled', label: 'Cancelled', done: true, cancelled: true });
      // Return a cancelled marker so renderer can show the partial info
      return { cancelled: true };
    }
    throw err;
  }
}));

// List merged branches (safe to delete because their tip commits are in current branch's history)
ipcMain.handle('repo:mergedBranches', wrap(async () => {
  const g = ensureGit();
  let current = '';
  try {
    const b = await g.branchLocal();
    current = b.current || '';
  } catch (e) {}
  let out = '';
  try { out = await g.raw(['branch', '--merged']); } catch (e) {}
  const branches = out.split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const isCurrent = l.startsWith('*');
    const name = l.replace(/^[\*\s]+/, '').trim();
    return { name, isCurrent };
  }).filter(b => !b.isCurrent && b.name && b.name !== current);

  // Also list branches NOT merged (in case the user wants to review)
  let unmergedOut = '';
  try { unmergedOut = await g.raw(['branch', '--no-merged']); } catch (e) {}
  const unmerged = unmergedOut.split('\n').map(l => l.trim()).filter(Boolean).map(l => {
    const name = l.replace(/^[\*\s]+/, '').trim();
    return { name };
  }).filter(b => b.name && b.name !== current);

  return { current, merged: branches, unmerged };
}));

// Find largest objects in the repo (commits, trees, blobs)
ipcMain.handle('repo:largestObjects', wrap(async (_, limit) => {
  const g = ensureGit();
  const cap = (limit && limit > 0 && limit < 1000) ? limit : 20;

  let raw;
  try {
    // git rev-list --objects --all gives "<hash> [<path>]"
    // git cat-file --batch-check gives "<hash> <type> <size>"
    // Combine them so we know the path for each object.
    raw = await g.raw([
      'rev-list', '--objects', '--all'
    ]);
  } catch (e) {
    return { objects: [] };
  }

  // Parse: <hash> [<path>]
  const items = raw.split('\n').filter(Boolean).map(line => {
    const sp = line.indexOf(' ');
    if (sp === -1) return { hash: line, path: '' };
    return { hash: line.slice(0, sp), path: line.slice(sp + 1) };
  });

  // Batch-check sizes
  const { spawn } = require('child_process');
  return await new Promise((resolve, reject) => {
    const proc = spawn('git', ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], {
      cwd: currentRepoPath
    });
    let outBuf = '';
    let errBuf = '';
    proc.stdout.on('data', d => { outBuf += d.toString('utf8'); });
    proc.stderr.on('data', d => { errBuf += d.toString('utf8'); });
    proc.on('error', err => reject(err));
    proc.on('close', () => {
      const byHash = new Map();
      outBuf.split('\n').filter(Boolean).forEach(line => {
        const parts = line.split(/\s+/);
        if (parts.length >= 3) {
          const [h, t, s] = parts;
          byHash.set(h, { type: t, size: parseInt(s, 10) || 0 });
        }
      });
      const enriched = items.map(it => {
        const info = byHash.get(it.hash);
        return info ? { ...it, type: info.type, size: info.size } : null;
      }).filter(Boolean);
      enriched.sort((a, b) => b.size - a.size);
      resolve({ objects: enriched.slice(0, cap) });
    });
    // Write all hashes then close stdin
    for (const it of items) proc.stdin.write(it.hash + '\n');
    proc.stdin.end();
  });
}));

ipcMain.handle('repo:gc', wrap(async (_, opts) => {
  const g = ensureGit();
  const args = ['gc'];
  if (opts && opts.aggressive) args.push('--aggressive');
  if (opts && opts.auto) args.push('--auto');
  if (opts && opts.prune) args.push('--prune=' + (opts.pruneSpec || 'now'));
  return await g.raw(args);
}));

ipcMain.handle('repo:prune', wrap(async () => {
  const g = ensureGit();
  return await g.raw(['prune']);
}));

ipcMain.handle('repo:repack', wrap(async () => {
  const g = ensureGit();
  return await g.raw(['repack', '-A', '-d']);
}));

ipcMain.handle('repo:reflogExpire', wrap(async (_, opts) => {
  const g = ensureGit();
  const expire = (opts && opts.expire) || 'now';
  const expireUnreachable = (opts && opts.expireUnreachable) || 'now';
  await g.raw(['reflog', 'expire', `--expire=${expire}`, `--expire-unreachable=${expireUnreachable}`, '--all']);
  return true;
}));

ipcMain.handle('repo:lfsPrune', wrap(async () => {
  const g = ensureGit();
  return await g.raw(['lfs', 'prune']);
}));

ipcMain.handle('repo:lfsStatus', wrap(async () => {
  const g = ensureGit();
  try { return await g.raw(['lfs', 'status']); }
  catch (e) { return 'Git LFS is not installed or not initialized in this repository.'; }
}));

// Is git-lfs available on this machine, and is it initialized in this repo?
ipcMain.handle('repo:lfsInfo', wrap(async () => {
  const g = ensureGit();
  const info = { available: false, version: '', initialized: false, patterns: [], trackedFiles: 0 };
  // Check git-lfs availability via version
  try {
    const v = await g.raw(['lfs', 'version']);
    info.available = true;
    info.version = (v || '').trim();
  } catch (e) {
    return info; // git-lfs not installed
  }
  // Initialized? Check for the pre-push hook or lfs filter in config
  try {
    const cfg = await g.raw(['config', '--get', 'filter.lfs.clean']);
    info.initialized = !!(cfg && cfg.trim());
  } catch (e) { info.initialized = false; }
  // Tracked patterns (parse `git lfs track`)
  try {
    const out = await g.raw(['lfs', 'track']);
    // Output looks like: "Listing tracked patterns\n    *.psd (.gitattributes)\n ..."
    info.patterns = out.split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.toLowerCase().startsWith('listing') && !l.toLowerCase().startsWith('git lfs'))
      .map(l => {
        // strip the "(.gitattributes)" suffix
        const m = l.match(/^(.+?)\s*\(/);
        return m ? m[1].trim() : l;
      })
      .filter(Boolean);
  } catch (e) {}
  // Count tracked files
  try {
    const files = await g.raw(['lfs', 'ls-files']);
    info.trackedFiles = files.split('\n').filter(Boolean).length;
  } catch (e) {}
  return info;
}));

// Initialize git-lfs in the current repo (installs hooks + filters)
ipcMain.handle('repo:lfsInstall', wrap(async () => {
  const g = ensureGit();
  // --local installs into this repo only; safer than touching global config
  return await g.raw(['lfs', 'install', '--local']);
}));

// Track a pattern (e.g. "*.psd", "assets/**"). Writes to .gitattributes.
ipcMain.handle('repo:lfsTrack', wrap(async (_, pattern) => {
  const g = ensureGit();
  if (!pattern || !pattern.trim()) throw new Error('Pattern required');
  return await g.raw(['lfs', 'track', pattern.trim()]);
}));

// Stop tracking a pattern
ipcMain.handle('repo:lfsUntrack', wrap(async (_, pattern) => {
  const g = ensureGit();
  if (!pattern || !pattern.trim()) throw new Error('Pattern required');
  return await g.raw(['lfs', 'untrack', pattern.trim()]);
}));

// List LFS-managed files: [{ oid, size, path }]
ipcMain.handle('repo:lfsFiles', wrap(async () => {
  const g = ensureGit();
  let out = '';
  try { out = await g.raw(['lfs', 'ls-files', '--long', '--size']); }
  catch (e) {
    // Fall back to basic ls-files
    try { out = await g.raw(['lfs', 'ls-files']); } catch (e2) { return { files: [] }; }
  }
  // Basic format: "<oid short> <*|-> <path>"
  // With --size:  "<oid> <*|-> <path> (<size>)"
  const files = out.split('\n').filter(Boolean).map(line => {
    const m = line.match(/^(\S+)\s+([*-])\s+(.+?)(?:\s+\(([^)]+)\))?$/);
    if (!m) return { oid: '', path: line, size: '', downloaded: false };
    return { oid: m[1], downloaded: m[2] === '*', path: m[3], size: m[4] || '' };
  });
  return { files };
}));

// LFS pull (download all LFS objects for current checkout)
ipcMain.handle('repo:lfsPull', wrap(async (_, remote) => {
  ensureGit();
  const args = ['lfs', 'pull'];
  if (remote) args.push(remote);
  return await runTransfer('LFS pull', 'lfs-pull', {}, pg => pg.raw(args));
}));

// LFS fetch (download objects without checking out)
ipcMain.handle('repo:lfsFetch', wrap(async (_, opts) => {
  ensureGit();
  const args = ['lfs', 'fetch'];
  if (opts && opts.all) args.push('--all');
  if (opts && opts.remote) args.push(opts.remote);
  return await runTransfer('LFS fetch', 'lfs-fetch', { all: !!(opts && opts.all) }, pg => pg.raw(args));
}));

// LFS push (upload objects to remote)
ipcMain.handle('repo:lfsPush', wrap(async (_, opts) => {
  ensureGit();
  const remote = (opts && opts.remote) || 'origin';
  const args = ['lfs', 'push', remote];
  if (opts && opts.all) args.push('--all');
  else if (opts && opts.branch) args.push(opts.branch);
  return await runTransfer('LFS push', 'lfs-push',
    { remote, rev: opts && opts.branch ? String(opts.branch) : 'HEAD', all: !!(opts && opts.all) }, pg => pg.raw(args));
}));

// LFS checkout (populate working copy from local LFS cache)
ipcMain.handle('repo:lfsCheckout', wrap(async () => {
  const g = ensureGit();
  return await g.raw(['lfs', 'checkout']);
}));

// LFS migrate: import existing files matching patterns into LFS (rewrites history).
// opts: { patterns: ['*.bin'], everything: bool, includeRefAll: bool }
ipcMain.handle('repo:lfsMigrateImport', wrap(async (_, opts) => {
  const g = ensureGit();
  const args = ['lfs', 'migrate', 'import'];
  if (opts && opts.everything) {
    args.push('--everything');
  }
  if (opts && Array.isArray(opts.patterns)) {
    for (const p of opts.patterns) {
      if (p && p.trim()) args.push('--include=' + p.trim());
    }
  }
  return await g.raw(args);
}));

// Take individual files out of LFS, going forward only: an override line per file in the
// root .gitattributes (lib/lfs-optout.js), `add --renormalize` so the index stores the real
// bytes instead of a pointer, and one commit holding exactly that. No history is rewritten —
// older commits keep their LFS objects — so the result pushes normally, and a collaborator's
// pull just replaces the pointer-backed file with identical bytes (verified, status clean).
// The point is size on the wire: git delta-compresses a blob against its previous version,
// LFS uploads the whole object again for any change.
//
// `add --renormalize`, not `add`: the file's stat still matches its index entry, so a plain
// add would keep the pointer. Refused up front rather than undone after:
//  - a file whose working copy is still a pointer (object never downloaded) — committing
//    that would store the pointer text *as the file*, for everyone;
//  - uncommitted changes in a selected file or .gitattributes, or anything already staged —
//    the commit must hold the conversion and nothing else.
ipcMain.handle('repo:lfsUnconvert', wrap(async (_, opts) => {
  const g = ensureGit();
  const paths = Array.from(new Set(((opts && opts.paths) || []).filter(Boolean)));
  const message = ((opts && opts.message) || '').trim()
    || `Stop storing ${paths.length} file${paths.length === 1 ? '' : 's'} in Git LFS`;
  if (!paths.length) throw new Error('No files selected');
  paths.forEach(lfsOptOutPattern); // throws on a path .gitattributes cannot express
  // Unity paths contain [ ], which a pathspec reads as a glob class: "My [Big].unity" would
  // also match "My B.unity". :(literal) makes every pathspec below mean exactly that file.
  const lit = ['.gitattributes', ...paths].map(p => ':(literal)' + p);

  const staged = (await g.raw(['diff', '--cached', '--name-only'])).trim();
  if (staged) throw new Error('You have staged changes — commit, unstage or stash them first, or they would land in this commit too.');

  let dirty = '';
  await forEachPathChunk(lit, async chunk => {
    dirty += await g.raw(['status', '--porcelain', '--', ...chunk]);
  });
  if (dirty.trim()) {
    const names = dirty.trim().split('\n').map(l => l.slice(3)).slice(0, 3).join(', ');
    throw new Error(`Commit or discard these changes first, so the commit holds only the conversion: ${names}`);
  }

  // Which files LFS actually manages here, asked of git itself (-z: no quoting, no argv cap).
  const lfsFilterOf = async () => {
    const r = await gitRun(['check-attr', '--stdin', '-z', 'filter'], null, 30000, paths.join('\0') + '\0');
    if (r.code !== 0) throw new Error(r.err.trim() || 'git check-attr failed');
    const f = r.out.split('\0');
    const map = new Map();
    for (let i = 0; i + 2 < f.length; i += 3) map.set(f[i], f[i + 2]);
    return map;
  };
  const before = await lfsFilterOf();
  const notLfs = paths.filter(p => before.get(p) !== 'lfs');
  if (notLfs.length) throw new Error(`Not tracked by LFS: ${notLfs.slice(0, 3).join(', ')}`);

  const notDownloaded = [];
  for (const p of paths) {
    const abs = path.join(currentRepoPath, p);
    if (!fs.existsSync(abs)) { notDownloaded.push(p); continue; }
    const fd = fs.openSync(abs, 'r');
    const head = Buffer.alloc(1024);
    const n = fs.readSync(fd, head, 0, 1024, 0);
    fs.closeSync(fd);
    if (parseLfsPointer(head.subarray(0, n).toString('utf8'))) notDownloaded.push(p);
  }
  if (notDownloaded.length) {
    throw new Error(`Only a pointer is checked out for ${notDownloaded.slice(0, 3).join(', ')}` +
      `${notDownloaded.length > 3 ? ` (+${notDownloaded.length - 3} more)` : ''} — run LFS Pull first, or the pointer text would be committed as the file.`);
  }

  const attrPath = path.join(currentRepoPath, '.gitattributes');
  const hadAttr = fs.existsSync(attrPath);
  const original = hadAttr ? fs.readFileSync(attrPath, 'utf8') : '';
  const rollback = async () => {
    try { await forEachPathChunk(lit, chunk => g.raw(['reset', '-q', '--', ...chunk])); } catch (e) {}
    if (hadAttr) fs.writeFileSync(attrPath, original); else { try { fs.unlinkSync(attrPath); } catch (e) {} }
  };

  fs.writeFileSync(attrPath, appendLfsOptOuts(original, paths));
  try {
    // A .gitattributes deeper in the tree outranks the root one, so the override can lose.
    const after = await lfsFilterOf();
    const still = paths.filter(p => after.get(p) === 'lfs');
    if (still.length) {
      throw new Error(`A .gitattributes file in a subfolder still sends ${still.slice(0, 3).join(', ')} to LFS — ` +
        'edit that file instead; nothing was changed.');
    }
    await forEachPathChunk(lit, chunk => g.raw(['add', '--renormalize', '--', ...chunk]));
    await g.raw(['commit', '-m', message]);
  } catch (e) {
    await rollback();
    throw e;
  }
  return { converted: paths.length, message };
}));

ipcMain.handle('repo:deleteBranches', wrap(async (_, opts) => {
  const g = ensureGit();
  const branches = (opts && opts.branches) || [];
  const force = !!(opts && opts.force);
  if (!branches.length) return { deleted: [], failed: [] };
  const deleted = [];
  const failed = [];
  for (const b of branches) {
    try {
      await g.branch([force ? '-D' : '-d', b]);
      deleted.push(b);
    } catch (err) {
      failed.push({ branch: b, error: err.message || String(err) });
    }
  }
  return { deleted, failed };
}));

// ============================================
// SETTINGS — app-level preferences
// ============================================
// Default app settings — only used when settings file doesn't override.
const DEFAULT_APP_SETTINGS = {
  theme: 'crusader',                  // crusader|molecular|biohazard|sweet|monastery|racing
  defaultBranchName: 'main',          // default branch when initializing a new repo
  initWithBranch: true,               // init makes an initial commit so that branch exists (else: unborn, no branches)
  initGitignoreBase: 'none',          // .gitignore template last chosen in the Initialize dialog
  initGitignoreAddons: [],            // …and its add-ons
  recentMergeTargets: 'main, devel',  // Recent Branches hides a branch once merged into one of these
  graphLimit: 300,                   // default commits to load in graph
  graphHideLocal: false,              // hide local-branch ref pills in the graph
  graphStripRemotePrefix: false,      // show remote branches without their "<remote>/" prefix
  graphHideLocalCommits: false,       // hide commits not reachable from any remote (unpushed)
  graphLineStyle: 'default',          // lane line look: default|dragon|gears|constellations
  autoFetchOnFocus: true,             // auto-refresh on window focus
  watchFileSystem: true,              // watch the working tree and refresh when it changes
  diffSyntax: true,                   // syntax-highlight diff content
  diffSearchMaxFileBytes: 0,          // "Diff content" filter ignores matches in files bigger than this (0 = no limit)
  autoFetchMinutes: 10,              // background fetch interval in minutes (0 = off)
  confirmDestructive: true,           // extra confirm on discard/force-push/etc.
  editor: 'auto',                     // "Open in …": auto | system | custom | a detected editor id (lib/editors.js)
  editorCustomPath: '',               // the program when editor === 'custom'
  defaultSshKeyPath: '',             // pre-fill path for clone SSH key picker
  fontScale: 1.0,                     // UI font scale multiplier
  heroBackdrop: 75,                   // Marvel themes: strength of the backdrop art, 0–100 (%)
  heroBackdropStyle: 'art',           // Marvel themes: 'art' (suit art) | 'comic' (comic page) | 'print' (comic page as newsprint)
  gemSound: false,                    // gem themes: synthesized sound cues per operation (25-gem-world.js)
  gemSoundVolume: 40,                 // gem themes: cue volume, 0–100 (%)
  gemDayNight: false,                 // gem themes: Koh-i-Noor by day, Black Orlov by night (follows the OS)
  monoFont: 'default',                // monospace font family (Nerd Font name or 'default')
  uiFont: 'default',                  // interface font family (Nerd Font name or 'default')
  llmAssistant: false,                // local AI git assistant — OFF by default; needs Ollama + a pulled model
  llmModel: 'llama3.2:3b',            // Ollama chat model used by the assistant
  llmEmbedModel: 'nomic-embed-text',  // Ollama embedding model used to index the repo for retrieval
  llmRetrieval: true,                 // feed retrieved diffs/content into answers (needs a built index)
  llmIndexMaxCommits: 300,            // how many recent commits to index for retrieval
  // Repository tabs. The renderer owns tabs entirely (main still holds one repo at a
  // time); these are just the paths to put back on the strip next launch.
  openRepos: [],                      // paths currently on the tab strip
  activeRepo: '',                     // which of them was in front
  restoreTabsOnStart: true,           // reopen that set on launch instead of the welcome screen
};

function getAppSettings() {
  const all = loadSettings();
  // Mix defaults with stored preferences (only the keys we care about)
  const out = { ...DEFAULT_APP_SETTINGS };
  if (all.preferences) {
    for (const k of Object.keys(DEFAULT_APP_SETTINGS)) {
      if (all.preferences[k] !== undefined) out[k] = all.preferences[k];
    }
  }
  return out;
}

function saveAppSettings(prefs) {
  const all = loadSettings();
  all.preferences = { ...(all.preferences || {}), ...prefs };
  saveSettings(all);
}

ipcMain.handle('settings:getApp', wrap(async () => {
  return getAppSettings();
}));

ipcMain.handle('settings:setApp', wrap(async (_, prefs) => {
  if (!prefs || typeof prefs !== 'object') throw new Error('Invalid preferences');
  saveAppSettings(prefs);
  // Apply watcher / auto-fetch preference changes immediately, so toggling them in
  // Settings takes effect without reopening the repository.
  if (currentRepoPath) {
    if ('watchFileSystem' in prefs) {
      try { prefs.watchFileSystem === false ? stopRepoWatcher() : startRepoWatcher(currentRepoPath); } catch (e) {}
    }
    if ('autoFetchMinutes' in prefs) {
      try { restartAutoFetch(); } catch (e) {}
    }
  }
  return getAppSettings();
}));

ipcMain.handle('settings:resetApp', wrap(async () => {
  const all = loadSettings();
  delete all.preferences;
  saveSettings(all);
  return DEFAULT_APP_SETTINGS;
}));

// Path to the settings file (so user can see where it lives)
ipcMain.handle('settings:appSettingsPath', wrap(async () => {
  return settingsPath;
}));

// ============================================
// SETTINGS — git config (read & write)
// ============================================

// Read git config entries. Scope: 'global' | 'local' | 'all'
// Returns: { global: {...}, local: {...}, effective: {...} }
ipcMain.handle('settings:getGitConfig', wrap(async () => {
  const result = { global: {}, local: {}, effective: {} };

  async function readScope(scope) {
    const out = {};
    try {
      // We do this without ensureGit() so it works even when no repo is open
      // (for global config).
      const { execFile } = require('child_process');
      const text = await new Promise((resolve, reject) => {
        const args = ['config', `--${scope}`, '--list'];
        const opts = currentRepoPath && scope === 'local' ? { cwd: currentRepoPath } : {};
        execFile('git', args, opts, (err, stdout) => {
          // Missing config files yield exit code 1 — treat as empty, not error
          if (err && err.code !== 1) return reject(err);
          resolve(stdout || '');
        });
      });
      text.split('\n').filter(Boolean).forEach(line => {
        const eq = line.indexOf('=');
        if (eq < 0) return;
        out[line.slice(0, eq)] = line.slice(eq + 1);
      });
    } catch (e) {
      // Ignore — likely scope unavailable (e.g. local with no repo)
    }
    return out;
  }

  result.global = await readScope('global');
  if (currentRepoPath) {
    result.local = await readScope('local');
  }
  // Effective: local overrides global
  result.effective = { ...result.global, ...result.local };

  return result;
}));

// Set a single git config value.
// scope: 'global' | 'local'
// key: e.g. 'user.email'
// value: string; if empty/undefined, unsets the key in that scope.
ipcMain.handle('settings:setGitConfig', wrap(async (_, { scope, key, value }) => {
  if (!scope || (scope !== 'global' && scope !== 'local')) throw new Error('scope must be "global" or "local"');
  if (!key || typeof key !== 'string') throw new Error('key required');
  if (scope === 'local' && !currentRepoPath) throw new Error('No repository is open — cannot set local config');

  const { execFile } = require('child_process');
  const cwd = (scope === 'local' && currentRepoPath) ? currentRepoPath : undefined;

  // Empty value = unset
  const args = (value === undefined || value === null || value === '')
    ? ['config', `--${scope}`, '--unset', key]
    : ['config', `--${scope}`, key, String(value)];

  await new Promise((resolve, reject) => {
    execFile('git', args, cwd ? { cwd } : {}, (err) => {
      // Git's --unset returns 5 when the key doesn't exist — treat that as success
      if (err && err.code !== 5) return reject(err);
      resolve();
    });
  });
  return { scope, key, value: value || null };
}));

// Set multiple git config entries at once. Useful for the Settings dialog Save button.
// updates: [{ scope, key, value }]
ipcMain.handle('settings:setGitConfigBatch', wrap(async (_, updates) => {
  if (!Array.isArray(updates)) throw new Error('updates must be an array');
  const { execFile } = require('child_process');
  const results = [];
  for (const u of updates) {
    if (!u || (u.scope !== 'global' && u.scope !== 'local')) {
      results.push({ ok: false, error: 'Invalid scope', key: u && u.key });
      continue;
    }
    if (u.scope === 'local' && !currentRepoPath) {
      results.push({ ok: false, error: 'No repo open', key: u.key });
      continue;
    }
    const cwd = (u.scope === 'local' && currentRepoPath) ? currentRepoPath : undefined;
    const args = (u.value === undefined || u.value === null || u.value === '')
      ? ['config', `--${u.scope}`, '--unset', u.key]
      : ['config', `--${u.scope}`, u.key, String(u.value)];
    try {
      await new Promise((resolve, reject) => {
        execFile('git', args, cwd ? { cwd } : {}, (err) => {
          if (err && err.code !== 5) return reject(err);
          resolve();
        });
      });
      results.push({ ok: true, scope: u.scope, key: u.key });
    } catch (err) {
      results.push({ ok: false, scope: u.scope, key: u.key, error: err.message || String(err) });
    }
  }
  return results;
}));

// ============================================
// LOCAL AI ASSISTANT (Ollama) — optional, OFF by default
// ============================================
// This talks ONLY to a local Ollama server on 127.0.0.1:11434. Inference is fully
// offline. The single time anything touches the network is the one-time model
// download ("pull"), which is gated behind an explicit opt-in + confirmation in the
// UI. The model never executes anything — it only ever returns text that we render
// as a chat answer. The whole feature is inert unless the user turns it on.

const OLLAMA_HOST = '127.0.0.1';
const OLLAMA_PORT = 11434;
const LLM_DEFAULT_MODEL = 'llama3.2:3b';
const LLM_MAX_CONTEXT_CHARS = 14000;   // keep prompts bounded so small models stay responsive

// Tracks the in-flight streaming request so llm:cancel can abort it.
let llmActiveReq = null;
let llmCanceled = false;   // set by llm:cancel so an aborted stream isn't reported as an error

function emitLlmProgress(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('llm:progress', payload); } catch (e) {}
  }
}
function emitLlmToken(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('llm:token', payload); } catch (e) {}
  }
}

// One-shot JSON request to the local Ollama HTTP API (no external deps).
function ollamaRequest(method, pathName, body, { timeout = 8000 } = {}) {
  return new Promise((resolve, reject) => {
    const http = require('http');
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = http.request({
      host: OLLAMA_HOST, port: OLLAMA_PORT, path: pathName, method,
      headers: payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}
    }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    req.setTimeout(timeout, () => req.destroy(new Error('Ollama request timed out')));
    if (payload) req.write(payload);
    req.end();
  });
}

// Streaming POST to Ollama. Ollama replies with newline-delimited JSON objects;
// onChunk is called once per parsed object. `register` receives the request so the
// caller can keep a handle for cancellation.
function ollamaStream(pathName, body, onChunk, { register, timeout = 0 } = {}) {
  return new Promise((resolve, reject) => {
    const http = require('http');
    const payload = Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: OLLAMA_HOST, port: OLLAMA_PORT, path: pathName, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': payload.length }
    }, (res) => {
      let buf = '';
      const consume = (final) => {
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (line) { try { onChunk(JSON.parse(line)); } catch (e) {} }
        }
        if (final && buf.trim()) { try { onChunk(JSON.parse(buf.trim())); } catch (e) {} buf = ''; }
      };
      res.on('data', (c) => { buf += c.toString(); consume(false); });
      res.on('end', () => { consume(true); resolve(); });
    });
    req.on('error', reject);
    if (timeout) req.setTimeout(timeout, () => req.destroy(new Error('Ollama request timed out')));
    if (register) register(req);
    req.write(payload);
    req.end();
  });
}

// Gather a readable snapshot of the repository for the model to reason over.
// Deliberately read-only: branch/status, remotes, and recent history. When `compact`
// is set (retrieval is supplying the heavy content), we keep this short — just orientation
// plus recent subjects — so the prompt budget goes to the retrieved diffs.
async function gatherGitContext(g, limit, compact) {
  const parts = [];
  try {
    const status = await g.status();
    parts.push(`Current branch: ${status.current || '(unknown)'}`);
    if (status.tracking) {
      parts.push(`Upstream: ${status.tracking} (ahead ${status.ahead || 0}, behind ${status.behind || 0})`);
    }
    const changed = [...new Set([
      ...(status.staged || []), ...(status.modified || []),
      ...(status.not_added || []), ...(status.deleted || []), ...(status.created || [])
    ])];
    if (changed.length) {
      parts.push(`Uncommitted/working-tree changes in: ${changed.slice(0, 50).join(', ')}`);
    } else {
      parts.push('Working tree is clean.');
    }
  } catch (e) { /* empty repo or no HEAD */ }

  try {
    const remotes = await g.getRemotes(true);
    if (remotes && remotes.length) {
      parts.push('Remotes: ' + remotes.map(r => `${r.name} → ${r.refs && r.refs.fetch}`).join('; '));
    }
  } catch (e) {}

  try {
    if (compact) {
      // Just the recent commit subjects, for orientation.
      const log = await g.raw(['log', '-n', String(Math.min(limit, 25)), '--date=short',
        '--pretty=format:%h %ad %an: %s']);
      if (log && log.trim()) parts.push('Recent commits (newest first):\n' + log.trim());
    } else {
      // Full recent history with author/date/subject/body and a per-commit diffstat.
      const log = await g.raw(['log', '-n', String(limit), '--date=short', '--stat',
        '--pretty=format:%n=== commit %h ===%nAuthor: %an <%ae>%nDate: %ad%nSubject: %s%n%b']);
      if (log && log.trim()) parts.push('Recent commit history (newest first):\n' + log.trim());
    }
  } catch (e) {}

  let ctx = parts.join('\n\n');
  const cap = compact ? 4000 : LLM_MAX_CONTEXT_CHARS;
  if (ctx.length > cap) ctx = ctx.slice(0, cap) + '\n…(context truncated)…';
  return ctx;
}

function buildLlmPrompt(meta, retrieved, fileCtx, question) {
  const lines = [
    'You are a helpful assistant embedded in a Git desktop app called GitGood.',
    'Answer the user\'s question about this repository using ONLY the context provided below.',
    'When you reference a commit, include its short hash. Cite authors, files, and dates where relevant.',
    'File contents below are shown with leading line numbers; use them for exact line counts and quoting.',
    'If the answer is not present in the provided context, say so plainly instead of guessing.',
    'Be concise. Never invent commits, files, authors, or dates.',
    '',
    '=== REPOSITORY OVERVIEW ===',
    meta || '(no history available)',
    '=== END OVERVIEW ==='
  ];
  if (fileCtx && fileCtx.trim()) {
    lines.push(
      '',
      '=== FILE CONTENTS (current working tree) ===',
      fileCtx,
      '=== END FILE CONTENTS ==='
    );
  }
  if (retrieved && retrieved.trim()) {
    lines.push(
      '',
      '=== RELEVANT CHANGES (retrieved from indexed commit diffs) ===',
      retrieved,
      '=== END RELEVANT CHANGES ==='
    );
  }
  lines.push('', 'Question: ' + question, 'Answer:');
  return lines.join('\n');
}

// Deterministically gather actual file contents/line counts for the question. Embeddings
// cannot count lines or reproduce exact text — only a real read can — so when the user
// names a file, or asks about line counts/sizes/contents, we read the working tree directly.
async function gatherFileContext(g, repoPath, question) {
  let tracked = [];
  try { tracked = (await g.raw(['ls-files'])).split('\n').map(s => s.trim()).filter(Boolean); }
  catch (e) { return null; }
  if (!tracked.length) return null;

  const qLower = question.toLowerCase();
  const wantsStats = /\b(how many|number of|count|line|lines|loc|length|size|content|contents|what'?s in|show me|list)\b/.test(qLower);

  const readFile = (f) => {
    try {
      const abs = path.join(repoPath, f);
      if (fs.existsSync(abs)) return fs.readFileSync(abs, 'utf8');
    } catch (e) {}
    return null;
  };
  const isBinary = (s) => s.indexOf('\u0000') >= 0;

  // Files explicitly named in the question (full path, or basename with an extension).
  const named = [];
  for (const f of tracked) {
    const base = f.split('/').pop();
    const hasExt = base.includes('.');
    if (qLower.includes(f.toLowerCase()) || (hasExt && base.length >= 4 && qLower.includes(base.toLowerCase()))) {
      named.push(f);
    }
  }

  const blocks = [];
  const MAX_LINES = 500, MAX_CHARS = 16000;

  // Inject line-numbered content + exact total line count for up to 3 named files.
  for (const f of named.slice(0, 3)) {
    const content = readFile(f);
    if (content == null) continue;
    if (isBinary(content)) { blocks.push(`File: ${f} — binary, not shown.`); continue; }
    const allLines = content.split('\n');
    let body = allLines.slice(0, MAX_LINES).map((l, i) => `${i + 1}\t${l}`).join('\n');
    if (body.length > MAX_CHARS) body = body.slice(0, MAX_CHARS) + '\n…(truncated)…';
    blocks.push(`File: ${f}\nTotal lines: ${allLines.length}\n--- content${allLines.length > MAX_LINES ? ` (first ${MAX_LINES} lines)` : ''} ---\n${body}`);
  }

  // If the question is about counts/sizes/contents generally, add a file map with per-file
  // line counts and the project total. Deterministic and exact (capped for big repos).
  if (wantsStats && blocks.length < 3) {
    const stats = [];
    let total = 0, counted = 0;
    const LIMIT = 500;
    for (const f of tracked) {
      if (counted >= LIMIT) break;
      const content = readFile(f);
      if (content == null || isBinary(content)) continue;
      const n = content.length ? content.split('\n').length : 0;
      total += n; counted++;
      stats.push(`${n}\t${f}`);
    }
    if (stats.length) {
      const more = tracked.length > counted ? ` (+${tracked.length - counted} more files not counted)` : '';
      blocks.push(`Tracked text files — line count then path:\n${stats.join('\n')}\n\nProject total: ${total} lines across ${counted} files${more}.`);
    }
  }

  if (!blocks.length) return null;
  let ctx = blocks.join('\n\n');
  if (ctx.length > 16000) ctx = ctx.slice(0, 16000) + '\n…(file context truncated)…';
  return ctx;
}

// ---- Retrieval index (local embeddings) ----------------------------------------
// Per-repo vector index stored as JSON in userData. We embed commit diffs (one chunk
// per changed file, large diffs split) plus each commit message with a LOCAL embedding
// model via Ollama, then answer questions by cosine-similarity retrieval. No network,
// no native deps — a plain in-memory scan is plenty for a few thousand chunks.

const LLM_DEFAULT_EMBED_MODEL = 'nomic-embed-text';
const LLM_CHUNK_CHARS = 3000;           // max characters per embedded chunk
const LLM_MAX_CHUNKS_PER_COMMIT = 12;   // guard against giant commits exploding the index

function llmIndexDir() {
  const dir = path.join(app.getPath('userData'), 'llm-index');
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  return dir;
}
function llmIndexPathFor(repoPath) {
  const h = require('crypto').createHash('sha1').update(repoPath).digest('hex').slice(0, 16);
  return path.join(llmIndexDir(), h + '.json');
}
function loadLlmIndex(repoPath) {
  try {
    const p = llmIndexPathFor(repoPath);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (e) {}
  return null;
}
function saveLlmIndex(repoPath, index) {
  try { fs.writeFileSync(llmIndexPathFor(repoPath), JSON.stringify(index)); } catch (e) {}
}

// Embed a single string with the local model. /api/embeddings is the broadly-supported
// endpoint and returns { embedding: [...] }.
async function ollamaEmbed(model, text) {
  const res = await ollamaRequest('POST', '/api/embeddings', { model, prompt: text }, { timeout: 60000 });
  if (res.status !== 200) throw new Error('Embedding request failed (HTTP ' + res.status + ')');
  const parsed = JSON.parse(res.body || '{}');
  if (!Array.isArray(parsed.embedding)) throw new Error(parsed.error || 'No embedding returned (is the embed model pulled?)');
  return parsed.embedding;
}

function cosineSim(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (!na || !nb) return 0;
  return dot / (Math.sqrt(na) * Math.sqrt(nb));
}

// Split a `git show` diff into per-file chunks, splitting very large file diffs further.
function splitDiffIntoChunks(diff) {
  if (!diff) return [];
  const out = [];
  const parts = diff.split(/^diff --git /m).map(s => s.trim()).filter(Boolean);
  for (const p of parts) {
    const firstNl = p.indexOf('\n');
    const head = firstNl >= 0 ? p.slice(0, firstNl) : p;
    const m = head.match(/a\/(.+?) b\//);
    const file = m ? m[1] : head.trim();
    const text = 'diff --git ' + p;
    if (text.length > LLM_CHUNK_CHARS) {
      for (let i = 0; i < text.length; i += LLM_CHUNK_CHARS) {
        out.push({ file, text: text.slice(i, i + LLM_CHUNK_CHARS) });
        if (out.length >= LLM_MAX_CHUNKS_PER_COMMIT) break;
      }
    } else {
      out.push({ file, text });
    }
    if (out.length >= LLM_MAX_CHUNKS_PER_COMMIT) break;
  }
  return out;
}

// Build (or incrementally update) the retrieval index for a repo.
async function buildLlmIndexImpl(g, repoPath, opts) {
  const embedModel = (opts && opts.embedModel) || LLM_DEFAULT_EMBED_MODEL;
  const maxCommits = Math.min(Math.max(parseInt(opts && opts.maxCommits, 10) || 300, 1), 5000);
  let index = (opts && opts.rebuild) ? null : loadLlmIndex(repoPath);
  // If the embedding model changed, dimensions won't match — start fresh.
  if (index && index.embedModel !== embedModel) index = null;
  if (!index) index = { repoPath, embedModel, dim: 0, createdAt: Date.now(), indexedHashes: [], chunks: [] };
  const already = new Set(index.indexedHashes);

  const logRaw = await g.raw(['log', '-n', String(maxCommits), '--date=short',
    '--pretty=format:%H%x1f%an%x1f%ad%x1f%s']);
  const commits = logRaw.split('\n').filter(Boolean).map(line => {
    const [hash, author, date, subject] = line.split('\x1f');
    return { hash, author, date, subject };
  });
  const todo = commits.filter(c => !already.has(c.hash));

  emitLlmProgress({ status: todo.length ? `Indexing ${todo.length} new commit(s)…` : 'Index is up to date', progress: 0, active: true });

  let done = 0;
  for (const c of todo) {
    if (llmCanceled) break;
    const header = `commit ${c.hash.slice(0, 10)} by ${c.author} on ${c.date}\nSubject: ${c.subject}`;
    const toEmbed = [{ file: '(message)', text: header }];
    try {
      const diff = await g.raw(['show', c.hash, '--no-color', '--format=', '--unified=2']);
      for (const fc of splitDiffIntoChunks(diff)) {
        toEmbed.push({ file: fc.file, text: `${header}\nFile: ${fc.file}\n${fc.text}` });
      }
    } catch (e) { /* merge/binary/odd commit — message chunk still indexed */ }

    for (const ch of toEmbed) {
      if (llmCanceled) break;
      try {
        const vector = await ollamaEmbed(embedModel, ch.text.slice(0, LLM_CHUNK_CHARS));
        if (!index.dim) index.dim = vector.length;
        index.chunks.push({
          hash: c.hash, file: ch.file, author: c.author, date: c.date,
          subject: c.subject, text: ch.text.slice(0, LLM_CHUNK_CHARS), vector
        });
      } catch (e) {
        // First failure usually means the embed model isn't pulled — surface it.
        if (!index.dim && index.chunks.length === 0) throw e;
      }
    }
    index.indexedHashes.push(c.hash);
    done++;
    emitLlmProgress({ status: `Indexing ${done}/${todo.length} commits`, progress: Math.round((done / todo.length) * 100), active: true });
  }

  index.updatedAt = Date.now();
  saveLlmIndex(repoPath, index);
  return { chunks: index.chunks.length, commits: index.indexedHashes.length, added: done, canceled: llmCanceled };
}

// Retrieve the most relevant indexed chunks for a question.
async function retrieveContext(repoPath, embedModel, question, topK) {
  const index = loadLlmIndex(repoPath);
  if (!index || !index.chunks || !index.chunks.length) return null;
  const qvec = await ollamaEmbed(embedModel || index.embedModel || LLM_DEFAULT_EMBED_MODEL, question);
  const scored = index.chunks.map(c => ({ c, s: cosineSim(qvec, c.vector) }));
  scored.sort((a, b) => b.s - a.s);
  const top = scored.slice(0, Math.max(1, topK || 8)).filter(x => x.s > 0);
  if (!top.length) return null;
  let out = top.map(({ c }) => `--- ${c.file} @ ${c.hash.slice(0, 10)} (${c.author}, ${c.date}) — "${c.subject}" ---\n${c.text}`).join('\n\n');
  if (out.length > 12000) out = out.slice(0, 12000) + '\n…(retrieved context truncated)…';
  return out;
}

// Is Ollama reachable, and is the requested model already pulled?
ipcMain.handle('llm:info', wrap(async (_, model) => {
  const want = model || LLM_DEFAULT_MODEL;
  const info = { available: false, models: [], hasModel: false, model: want };
  try {
    const res = await ollamaRequest('GET', '/api/tags', null, { timeout: 4000 });
    if (res.status !== 200) return info;
    info.available = true;
    const parsed = JSON.parse(res.body || '{}');
    info.models = (parsed.models || []).map(m => m.name);
    const base = want.split(':')[0];
    info.hasModel = info.models.some(n => n === want || n.split(':')[0] === base);
  } catch (e) {
    // Ollama not installed or its server isn't running — leave available=false.
  }
  return info;
}));

// Download (pull) a model. This is the only step that uses the network; it streams
// progress to the renderer via the llm:progress channel.
ipcMain.handle('llm:pull', wrap(async (_, model) => {
  const name = model || LLM_DEFAULT_MODEL;
  let streamErr = null;
  emitLlmProgress({ status: 'starting', progress: 0, active: true });
  try {
    await ollamaStream('/api/pull', { name, stream: true }, (chunk) => {
      if (chunk.error) { streamErr = chunk.error; return; }
      let progress = 0;
      if (chunk.total && chunk.completed) progress = Math.round((chunk.completed / chunk.total) * 100);
      emitLlmProgress({
        status: chunk.status || '', progress,
        total: chunk.total || 0, completed: chunk.completed || 0, active: true
      });
    }, { register: (req) => { llmActiveReq = req; } });
  } finally {
    llmActiveReq = null;
    emitLlmProgress({ active: false, done: true });
  }
  if (streamErr) throw new Error(streamErr);
  return { pulled: name };
}));

// Ask a question about the current repository. Streams the answer back token-by-token
// over llm:token ({ text } per chunk, { done:true } at the end).
ipcMain.handle('llm:ask', wrap(async (_, opts) => {
  const { question, model, historyLimit, useRetrieval, embedModel, topK } = opts || {};
  if (!question || !String(question).trim()) throw new Error('Question is empty.');
  const q = String(question).trim();
  const g = ensureGit();

  // Retrieve relevant diffs/content first (if enabled and an index exists). When we have
  // retrieved content, keep the overview compact so the prompt budget goes to real code.
  let retrieved = null;
  if (useRetrieval) {
    try { retrieved = await retrieveContext(currentRepoPath, embedModel || LLM_DEFAULT_EMBED_MODEL, q, topK || 8); }
    catch (e) { /* no index yet, or embed model missing — fall back to overview only */ }
  }
  // Actual file contents / exact line counts when the question is about files (deterministic).
  let fileCtx = null;
  try { fileCtx = await gatherFileContext(g, currentRepoPath, q); } catch (e) {}

  const meta = await gatherGitContext(g, Math.min(Math.max(parseInt(historyLimit, 10) || 120, 10), 500), !!(retrieved || fileCtx));
  const prompt = buildLlmPrompt(meta, retrieved, fileCtx, q);

  let answer = '';
  let streamErr = null;
  llmCanceled = false;
  try {
    await ollamaStream('/api/generate', {
      model: model || LLM_DEFAULT_MODEL,
      prompt, stream: true,
      // Ollama defaults num_ctx to ~2048, which silently truncates the context we build.
      // Raise it so the file contents / retrieved diffs actually reach the model, with
      // headroom left for the generated answer.
      options: { temperature: 0.2, num_ctx: 12288 }
    }, (chunk) => {
      if (chunk.error) { streamErr = chunk.error; return; }
      if (chunk.response) { answer += chunk.response; emitLlmToken({ text: chunk.response }); }
    }, { register: (req) => { llmActiveReq = req; } });
  } catch (e) {
    // A user-initiated cancel destroys the socket — that's expected, not an error.
    if (!llmCanceled) throw e;
  } finally {
    llmActiveReq = null;
    emitLlmToken({ done: true });
  }
  if (streamErr) throw new Error(streamErr);
  return { answer, canceled: llmCanceled, usedRetrieval: !!retrieved };
}));

// Abort an in-flight answer, download, or index build.
ipcMain.handle('llm:cancel', wrap(async () => {
  llmCanceled = true;
  if (llmActiveReq) { try { llmActiveReq.destroy(); } catch (e) {} llmActiveReq = null; }
  return { canceled: true };
}));

// ---- Commit message suggestions --------------------------------------------------------
// The Changes tab's ✦ button. Shows the model what the next commit would contain — the
// staged diff, or for an amend the previous commit plus whatever is staged on top — and
// reads back a summary and description. The prompt and the parsing are in
// lib/commit-suggest.js; this half only gathers.

// Like gitRun, but stops reading (and kills git) once `maxBytes` have arrived. A staged
// Unity scene or a non-LFS binary can make a diff of hundreds of megabytes, and the prompt
// will use a few kilobytes of it — collecting the rest would only risk the main process.
function gitRunCapped(args, maxBytes) {
  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const proc = spawn('git', ['-c', 'core.quotePath=false', ...args], {
      cwd: currentRepoPath,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' })
    });
    const bufs = [];
    let got = 0;
    let truncated = false;
    proc.stdout.on('data', d => {
      if (truncated) return;
      bufs.push(d);
      got += d.length;
      if (got >= maxBytes) { truncated = true; proc.kill(); }
    });
    proc.stderr.on('data', () => {});
    proc.on('error', reject);
    proc.on('close', () => resolve({ out: Buffer.concat(bufs).toString('utf8').slice(0, maxBytes), truncated }));
  });
}

ipcMain.handle('llm:suggestCommit', wrap(async (_, opts) => {
  const { model, amend } = opts || {};
  const g = ensureGit();
  // Reset here, not at the stream: Stop can be pressed while the diff is still being read.
  llmCanceled = false;
  // --no-textconv: git-lfs installs a textconv driver, and its output describes the pointer
  // file as prose rather than showing what changed. --no-ext-diff for the same reason.
  const diffFlags = ['--no-color', '--no-ext-diff', '--no-textconv', '-U2'];

  let base = [];
  let previousMessage = '';
  if (amend) {
    previousMessage = (await g.raw(['log', '-1', '--format=%B'])).trim();
    // rev-parse --verify --quiet exits non-zero with no stderr for a root commit, which
    // simple-git resolves rather than rejects — so an empty answer is the "no parent" case.
    let parent = '';
    try { parent = (await g.raw(['rev-parse', '--verify', '--quiet', 'HEAD^'])).trim(); } catch (e) { parent = ''; }
    if (!parent) {
      const r = await gitRun(['hash-object', '-t', 'tree', '--stdin'], null, 10000, '');
      parent = r.out.trim();
    }
    base = [parent];
  }

  let source = 'staged';
  let stat = (await g.raw(['diff', '--cached', '--stat=100', ...base])).trim();
  let diffArgs = ['diff', '--cached', ...diffFlags, ...base];
  if (!stat && !amend) {
    // Nothing staged: describe the working tree instead, so the button is still useful
    // before staging. The renderer says which one it was.
    source = 'unstaged';
    stat = (await g.raw(['diff', '--stat=100'])).trim();
    diffArgs = ['diff', ...diffFlags];
    const untracked = (await g.raw(['ls-files', '--others', '--exclude-standard'])).trim();
    if (untracked) {
      const names = untracked.split('\n');
      stat += `${stat ? '\n' : ''}New untracked files: ${names.slice(0, 40).join(', ')}${names.length > 40 ? `, … (${names.length} total)` : ''}`;
    }
  }
  if (!stat) throw new Error('There are no changes to describe.');

  const raw = await gitRunCapped(diffArgs, 256 * 1024);
  let recentSubjects = '';
  try { recentSubjects = (await g.raw(['log', '-n', '8', '--format=%s'])).trim(); } catch (e) { /* no commits yet */ }

  const prompt = buildCommitSuggestPrompt({
    stat, diff: trimDiffForPrompt(raw.out), amend: !!amend, previousMessage, recentSubjects, source
  });

  if (llmCanceled) return { canceled: true };

  let answer = '';
  let streamErr = null;
  try {
    await ollamaStream('/api/generate', {
      model: model || LLM_DEFAULT_MODEL,
      prompt, stream: true, format: 'json',
      options: { temperature: 0.2, num_ctx: 8192 }
    }, (chunk) => {
      if (chunk.error) { streamErr = chunk.error; return; }
      if (chunk.response) answer += chunk.response;
    }, { register: (req) => { llmActiveReq = req; } });
  } catch (e) {
    if (!llmCanceled) throw e;
  } finally {
    llmActiveReq = null;
  }
  if (streamErr) throw new Error(streamErr);
  if (llmCanceled) return { canceled: true };
  return Object.assign(parseCommitSuggestion(answer), { source });
}));

// Status of the retrieval index for the current repo.
ipcMain.handle('llm:indexStatus', wrap(async () => {
  if (!currentRepoPath) return { exists: false };
  const index = loadLlmIndex(currentRepoPath);
  if (!index) return { exists: false };
  return {
    exists: true,
    chunks: (index.chunks || []).length,
    commits: (index.indexedHashes || []).length,
    embedModel: index.embedModel,
    updatedAt: index.updatedAt || index.createdAt || null
  };
}));

// Build or update the retrieval index. Streams progress over llm:progress.
ipcMain.handle('llm:buildIndex', wrap(async (_, opts) => {
  const g = ensureGit();
  llmCanceled = false;
  try {
    return await buildLlmIndexImpl(g, currentRepoPath, opts || {});
  } finally {
    emitLlmProgress({ active: false, done: true });
  }
}));

// Delete the retrieval index for the current repo.
ipcMain.handle('llm:clearIndex', wrap(async () => {
  if (!currentRepoPath) return { cleared: false };
  try {
    const p = llmIndexPathFor(currentRepoPath);
    if (fs.existsSync(p)) fs.unlinkSync(p);
  } catch (e) {}
  return { cleared: true };
}));

// ============================================
// PARTIAL STAGING — hunk & line level
// ============================================
// The renderer builds a synthetic unified patch containing only the hunks/lines the
// user selected (see buildPartialPatch in 04-diff.js) and sends it here to be applied
// with `git apply`. Three combinations are used:
//   stage hunk    → { cached: true,  reverse: false }  patch built from `git diff`
//   unstage hunk  → { cached: true,  reverse: true  }  patch built from `git diff --cached`
//   discard hunk  → { cached: false, reverse: true  }  patch built from `git diff`
//
// The patch is written to a temp file byte-for-byte (no line-ending translation) because
// `git apply` matches context exactly — a CRLF file's diff carries the CR inside each
// line, and rewriting it would make every hunk fail to apply.
ipcMain.handle('repo:applyPatch', wrap(async (_, { patch, cached, reverse }) => {
  const g = ensureGit();
  if (!patch || !patch.trim()) throw new Error('Empty patch — nothing selected.');
  const tmp = path.join(os.tmpdir(), `gitgood-patch-${Date.now()}-${Math.random().toString(36).slice(2)}.diff`);
  // Git requires the patch to end with a newline.
  const body = patch.endsWith('\n') ? patch : patch + '\n';
  fs.writeFileSync(tmp, body, { encoding: 'utf8' });
  try {
    // --recount lets git derive the hunk line counts from the body instead of trusting
    // our arithmetic. Our counts are computed correctly, but a hand-built patch is
    // exactly what --recount exists for, so it costs nothing and removes a whole class
    // of "corrupt patch at line N" failures.
    const args = ['apply', '--whitespace=nowarn', '--recount', '--unidiff-zero'];
    if (cached) args.push('--cached');
    if (reverse) args.push('-R');
    args.push(tmp);
    await g.raw(args);
    return { applied: true };
  } catch (err) {
    const msg = err.message || String(err);
    if (/patch does not apply|corrupt patch/i.test(msg)) {
      throw new Error(
        'The selection could not be applied — the file changed since this diff was loaded. ' +
        'Refresh and try again.\n\nOriginal error: ' + msg
      );
    }
    throw err;
  } finally {
    try { fs.unlinkSync(tmp); } catch (e) { /* best effort */ }
  }
}));

// Make an untracked file diffable so its hunks can be staged individually. `git add -N`
// records the path in the index with an empty blob, which makes `git diff` emit a normal
// "new file" diff for it without actually staging any content.
ipcMain.handle('repo:intentToAdd', wrap(async (_, files) => {
  const g = ensureGit();
  const list = Array.isArray(files) ? files : [files];
  if (!list.length) return { added: 0 };
  await forEachPathChunk(list, chunk => g.raw(['add', '-N', '--', ...chunk]));
  return { added: list.length };
}));

// ============================================
// AMEND
// ============================================
// Details of HEAD, used to prefill the commit box when Amend is toggled on and to warn
// when the commit being rewritten has already been published.
ipcMain.handle('repo:headCommit', wrap(async () => {
  const g = ensureGit();
  let raw;
  try {
    raw = await g.raw(['log', '-1', '--pretty=format:%H%x1f%s%x1f%b']);
  } catch (e) {
    // No commits yet (unborn HEAD) — nothing to amend.
    return { exists: false };
  }
  const [hash, subject, body] = (raw || '').split('\x1f');
  if (!hash) return { exists: false };

  // "Published" = some remote-tracking ref contains this commit. Amending then requires a
  // force-push, so the UI warns first.
  let pushed = false;
  try {
    const contains = await g.raw(['branch', '-r', '--contains', hash.trim()]);
    pushed = !!(contains && contains.trim());
  } catch (e) { /* no remotes / detached — treat as unpublished */ }

  return {
    exists: true,
    hash: hash.trim(),
    subject: subject || '',
    body: (body || '').replace(/\s+$/, ''),
    pushed
  };
}));

// ============================================
// REBASE
// ============================================
// The commits that a rebase onto `onto` would replay, oldest first — the same set and
// order git would put in the interactive todo file.
ipcMain.handle('repo:rebaseTodo', wrap(async (_, { onto }) => {
  const g = ensureGit();
  if (!onto) throw new Error('A target to rebase onto is required');

  const status = await g.status();
  const current = status.current;

  let base = '';
  try { base = (await g.raw(['merge-base', 'HEAD', onto])).trim(); } catch (e) {}
  if (!base) throw new Error(`No common ancestor between HEAD and "${onto}" — these histories are unrelated.`);

  const ontoHash = (await g.revparse([onto])).trim();
  const headHash = (await g.revparse(['HEAD'])).trim();
  if (base === headHash) {
    return { commits: [], base, current, alreadyUpToDate: true, upToDateReason: 'behind' };
  }
  if (base === ontoHash) {
    // HEAD already contains everything on `onto`; a rebase would be a no-op.
    return { commits: [], base, current, alreadyUpToDate: true, upToDateReason: 'ahead' };
  }

  const SEP = '\x1f';
  const raw = await g.raw([
    'log', '--reverse', '--no-merges',
    `--pretty=format:%H${SEP}%h${SEP}%s${SEP}%an${SEP}%aI${SEP}%B%x1e`,
    `${base}..HEAD`
  ]);
  const commits = (raw || '').split(/\x1e\r?\n?/).map(s => s.trim()).filter(Boolean).map(line => {
    const [hash, short, subject, author, date, message] = line.split(SEP);
    return { hash, short, subject, author, date, message: (message || '').trim() };
  });

  // Lines starting with this are dropped from a message edited during a rebase, as from any
  // message that went through an editor ("auto" picks one the message doesn't use).
  let commentChar = '#';
  try { commentChar = (await g.raw(['config', '--get', 'core.commentChar'])).trim() || '#'; } catch (e) {}
  if (commentChar === 'auto') commentChar = null;

  // Merges are excluded from the list above (a default rebase drops them), so tell the
  // UI if any exist between base and HEAD — they will not survive the rebase.
  let mergeCount = 0;
  try {
    const m = await g.raw(['rev-list', '--count', '--merges', `${base}..HEAD`]);
    mergeCount = parseInt((m || '0').trim(), 10) || 0;
  } catch (e) {}

  return { commits, base, current, mergeCount, commentChar, alreadyUpToDate: false };
}));

// Write the helper used as GIT_SEQUENCE_EDITOR / GIT_EDITOR during an interactive rebase and
// return how to run it. Git invokes the editor as `<editor> <file>` through its own shell; we
// point it at Electron running in plain-Node mode (ELECTRON_RUN_AS_NODE) so we don't depend
// on a `node` or `cp` being on PATH inside a packaged app. The path is quoted: it usually has
// spaces on Windows.
function writeRebaseEditorScript(todoPath, messagesPath) {
  const script = path.join(os.tmpdir(), `gitgood-rebase-editor-${Date.now()}-${Math.random().toString(36).slice(2)}.js`);
  fs.writeFileSync(script, rebaseEditorScript(todoPath, messagesPath), 'utf8');
  const editor = `"${process.execPath}" "${script}"`;
  return { script, env: { ELECTRON_RUN_AS_NODE: '1', GIT_EDITOR: editor, GIT_SEQUENCE_EDITOR: editor } };
}

// The messages a paused rebase still has to give out, in git's own folder for that rebase.
const rebaseMessagesPath = () => path.join(resolveGitDir(currentRepoPath), 'rebase-merge', MESSAGES_FILE);

// A rebase inherits the whole ambient environment (it needs PATH, SystemRoot, HOME…) minus
// what simple-git would refuse — see withoutGuardedEnv. A local rebase needs none of those,
// and GIT_TERMINAL_PROMPT=0 leaves nothing for an askpass helper to answer anyway.
function rebaseSafeEnv() {
  return withoutGuardedEnv(process.env);
}

// Run a rebase. Two modes:
//   plain       → git rebase <onto>
//   interactive → git rebase -i <onto> with a todo list supplied by the UI
// `todo` is [{ hash, subject, action, message? }] in the final (possibly reordered) order.
// Actions: pick | reword | squash | fixup | drop.
ipcMain.handle('repo:rebase', wrap(async (_, opts) => {
  ensureGit();
  const { onto, todo, autostash } = opts || {};
  if (!onto) throw new Error('A target to rebase onto is required');

  const args = ['rebase'];
  if (autostash) args.push('--autostash');

  const env = Object.assign({}, rebaseSafeEnv(), { GIT_TERMINAL_PROMPT: '0' });
  let todoPath = null, messagesPath = null, scriptPath = null;

  if (Array.isArray(todo) && todo.length) {
    const kept = todo.filter(t => t && t.hash && t.action);
    if (!kept.length) throw new Error('The rebase plan is empty.');
    if (kept.every(t => t.action === 'drop')) {
      throw new Error('The plan drops every commit — that would leave nothing to rebase.');
    }
    const firstKept = kept.find(t => t.action !== 'drop');
    if (firstKept && (firstKept.action === 'squash' || firstKept.action === 'fixup')) {
      throw new Error('The first commit in the plan cannot be a squash or fixup — there is nothing before it to squash into.');
    }

    const plan = planRebase(kept);

    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    todoPath = path.join(os.tmpdir(), `gitgood-rebase-todo-${stamp}`);
    messagesPath = path.join(os.tmpdir(), `gitgood-rebase-msgs-${stamp}.json`);
    fs.writeFileSync(todoPath, plan.text, 'utf8');
    fs.writeFileSync(messagesPath, JSON.stringify(plan.entries), 'utf8');
    const editor = writeRebaseEditorScript(todoPath, messagesPath);
    scriptPath = editor.script;
    Object.assign(env, editor.env);
    args.push('-i');
  }

  args.push(onto);

  // A dedicated instance so the interactive-rebase env doesn't leak into other commands.
  //
  // simple-git blocks GIT_EDITOR / GIT_SEQUENCE_EDITOR by default, because an editor
  // pulled from untrusted env is arbitrary code execution. That reasoning doesn't apply
  // here: the editor is a script this process just wrote to its own temp dir, invoked
  // through our own Electron binary, with nothing user-supplied in the command. The
  // exemption is scoped to this one instance — the module-level `git` keeps the guard.
  const rg = simpleGit(currentRepoPath, { config: SG_CONFIG, unsafe: { allowUnsafeEditor: true } }).env(env);
  try {
    const output = await rg.raw(args);
    return { rebased: true, output, conflicted: false };
  } catch (err) {
    const msg = err.message || String(err);
    // A conflict is an expected outcome, not a failure — the conflict resolver takes over.
    if (rebaseInProgress(currentRepoPath)) return { rebased: false, conflicted: true, output: msg };
    if (/unstaged changes|please commit or stash/i.test(msg)) {
      throw new Error('You have uncommitted changes. Commit or stash them first, or enable "Stash changes automatically".\n\nOriginal error: ' + msg);
    }
    throw err;
  } finally {
    for (const p of [todoPath, messagesPath, scriptPath]) {
      if (p) { try { fs.unlinkSync(p); } catch (e) { /* best effort */ } }
    }
  }
}));

// Skip the current commit in an in-progress rebase or cherry-pick. (Merge and revert have
// no --skip; continue/abort are handled by repo:operationContinue / repo:operationAbort.)
ipcMain.handle('repo:operationSkip', wrap(async () => {
  ensureGit();
  // A rebase first: stopped on a commit, it can have a CHERRY_PICK_HEAD of its own.
  const op = rebaseInProgress(currentRepoPath) ? 'rebase' : operationInProgress(currentRepoPath);
  if (op !== 'rebase' && op !== 'cherry-pick') throw new Error('Nothing to skip — no rebase or cherry-pick in progress.');
  let undo = () => {};
  if (op === 'rebase') {
    // The skipped commit's message goes with it. Before the skip: it may open the editor.
    try {
      const file = rebaseMessagesPath();
      const had = fs.readFileSync(file, 'utf8');
      const entries = JSON.parse(had);
      const skipped = lastDoneHash(fs.readFileSync(path.join(path.dirname(file), 'done'), 'utf8'));
      fs.writeFileSync(file, JSON.stringify(dropSkipped(entries, skipped)), 'utf8');
      undo = () => { try { fs.writeFileSync(file, had, 'utf8'); } catch (e) { /* the rebase is gone */ } };
    } catch (e) { /* no messages of ours */ }
  }
  const before = pausedAt();
  let r;
  try { r = await advanceOperation([op, '--skip']); } catch (e) {
    if (pausedAt() === before) undo();      // nothing was skipped after all
    throw e;
  }
  return { operation: op, skipped: true, ...r };
}));

// ============================================
// BLAME & FILE HISTORY
// ============================================
// `git blame --porcelain` output, parsed into one entry per line. The porcelain format
// emits a full commit header the first time a commit appears and only the hash on
// subsequent lines, so we keep a map of commits seen so far and back-fill from it.
ipcMain.handle('repo:blame', wrap(async (_, { path: filePath, rev }) => {
  const g = ensureGit();
  if (!filePath) throw new Error('A file path is required');

  const args = ['blame', '--porcelain'];
  if (rev) args.push(rev);
  args.push('--', filePath);

  let raw;
  try {
    raw = await g.raw(args);
  } catch (err) {
    const msg = err.message || String(err);
    if (/no such path|does not exist|no such file/i.test(msg)) {
      throw new Error(`"${filePath}" is not tracked at this revision, so it cannot be blamed.`);
    }
    if (/binary/i.test(msg)) throw new Error(`"${filePath}" is a binary file — there are no lines to blame.`);
    throw err;
  }

  const parsed = parseBlamePorcelain(raw, filePath);
  return { file: filePath, rev: rev || 'HEAD', lines: parsed.lines, commitCount: parsed.commitCount };
}));

// Parse `git blame --porcelain` into one entry per line. Split out from the handler so
// it can be exercised directly against recorded git output.
function parseBlamePorcelain(raw, filePath) {
  const commits = {};   // hash -> { author, authorMail, authorTime, summary, ... }
  const lines = [];
  const src = (raw || '').split('\n');
  let i = 0;
  while (i < src.length) {
    // "<sha> <origLine> <finalLine> [<numLinesInGroup>]"
    const m = src[i].match(/^([0-9a-f]{40})\s+(\d+)\s+(\d+)(?:\s+(\d+))?$/);
    if (!m) { i++; continue; }
    const hash = m[1];
    const origLine = parseInt(m[2], 10);
    const finalLine = parseInt(m[3], 10);
    i++;

    const info = commits[hash] || (commits[hash] = {});
    // Consume the key/value header block up to the TAB-prefixed content line.
    while (i < src.length && !src[i].startsWith('\t')) {
      const line = src[i];
      const sp = line.indexOf(' ');
      const key = sp === -1 ? line : line.slice(0, sp);
      const value = sp === -1 ? '' : line.slice(sp + 1);
      if (key === 'author') info.author = value;
      else if (key === 'author-mail') info.authorMail = value.replace(/^<|>$/g, '');
      else if (key === 'author-time') info.authorTime = parseInt(value, 10);
      else if (key === 'summary') info.summary = value;
      else if (key === 'previous') info.previous = value.split(' ')[0];
      else if (key === 'filename') info.filename = value;
      i++;
    }
    // The content line itself (TAB-prefixed); strip the single leading TAB.
    const content = i < src.length ? src[i].slice(1) : '';
    i++;

    lines.push({
      hash,
      short: hash.slice(0, 7),
      origLine,
      line: finalLine,
      content,
      author: info.author || '',
      authorMail: info.authorMail || '',
      authorTime: info.authorTime || 0,
      summary: info.summary || '',
      filename: info.filename || filePath,
      // An all-zero sha is git's marker for a line that isn't committed yet.
      uncommitted: /^0+$/.test(hash)
    });
  }

  return { lines, commitCount: Object.keys(commits).length };
}

// Commits that touched a single file, newest first. `--follow` traces the file across
// renames (git only supports it for one path, which is all we ever pass).
ipcMain.handle('repo:fileHistory', wrap(async (_, { path: filePath, limit, follow }) => {
  const g = ensureGit();
  if (!filePath) throw new Error('A file path is required');
  const max = Math.max(1, Math.min(1000, limit || 200));

  const SEP = '\x1f';
  const args = [
    'log', `--max-count=${max}`,
    // The record separator goes at the START of the format, not the end: with
    // --name-status git prints the file list *after* the pretty output, so a trailing
    // separator would cut each record between its metadata and its own file list,
    // attaching every commit's status block to the next commit.
    `--pretty=format:%x1e%H${SEP}%h${SEP}%s${SEP}%an${SEP}%ae${SEP}%aI`,
    '--name-status'
  ];
  if (follow !== false) args.push('--follow');
  args.push('--', filePath);

  const raw = await g.raw(args);
  const entries = (raw || '').split(/\x1e\r?\n?/).map(s => s.trim()).filter(Boolean);
  const commits = entries.map(entry => {
    const nl = entry.indexOf('\n');
    const metaLine = nl === -1 ? entry : entry.slice(0, nl);
    const rest = nl === -1 ? '' : entry.slice(nl + 1);
    const [hash, short, subject, author, email, date] = metaLine.split(SEP);
    // The name-status block says how this commit touched the file and, for a rename,
    // what it used to be called — which is how the view can show the path changing.
    let status = 'M', oldPath = null, newPath = null;
    for (const line of rest.split('\n')) {
      const t = line.trim();
      if (!t) continue;
      const parts = t.split('\t');
      const code = parts[0];
      if (/^R/.test(code) && parts.length >= 3) { status = 'R'; oldPath = parts[1]; newPath = parts[2]; }
      else if (parts.length >= 2) { status = code[0]; newPath = parts[1]; }
      break;
    }
    return { hash, short, subject, author, email, date, status, oldPath, newPath };
  });

  return { file: filePath, commits };
}));

// The diff one commit made to one file — used by the file-history view so clicking a
// commit shows just that file's change rather than the whole commit.
ipcMain.handle('repo:fileDiffAtCommit', wrap(async (_, { hash, path: filePath, ignoreWhitespace }) => {
  const g = ensureGit();
  if (!hash || !filePath) throw new Error('A commit and a file path are required');
  // `<hash>^!` means "this commit against its first parent", and still works for a root
  // commit (where it degenerates to the full tree).
  return await g.raw(['show', '--format=', '--patch', ...wsArgs({ ignoreWhitespace }), `${hash}^!`, '--', filePath]);
}));

// ============================================
// REFLOG / UNDO
// ============================================
// The reflog is git's record of every value HEAD has held, which makes it the app's undo
// stack: entry N is the state HEAD was left in by operation N, so restoring entry 1 undoes
// the most recent operation. Everything the UI needs to *act* on an entry already exists
// (reset / branch), so these handlers only have to read and classify.

// Turn a reflog subject ("commit (amend): fix typo", "reset: moving to HEAD~1") into a
// coarse operation type plus a human-readable detail. The type drives the icon and colour
// in the panel; the detail is what the user reads.
function classifyReflogSubject(gs) {
  const s = String(gs || '');
  const after = (prefix) => s.slice(prefix.length).trim();

  if (s.startsWith('commit (amend):')) return { type: 'amend', detail: after('commit (amend):') };
  if (s.startsWith('commit (initial):')) return { type: 'commit', detail: after('commit (initial):') };
  if (s.startsWith('commit (merge):')) return { type: 'merge', detail: after('commit (merge):') };
  if (s.startsWith('commit (cherry-pick):')) return { type: 'cherry-pick', detail: after('commit (cherry-pick):') };
  if (s.startsWith('commit:')) return { type: 'commit', detail: after('commit:') };
  if (s.startsWith('reset:')) return { type: 'reset', detail: after('reset:') };
  if (s.startsWith('checkout:')) return { type: 'checkout', detail: after('checkout:') };
  if (s.startsWith('clone:')) return { type: 'clone', detail: after('clone:') };
  if (s.startsWith('pull')) return { type: 'pull', detail: s };
  if (s.startsWith('merge ')) return { type: 'merge', detail: s };
  if (s.startsWith('revert:')) return { type: 'revert', detail: after('revert:') };
  if (s.startsWith('cherry-pick')) return { type: 'cherry-pick', detail: s };
  // Rebase entries come in many shapes: "rebase (start)", "rebase -i (pick)",
  // "rebase (finish): returning to refs/heads/main", "rebase (squash)"…
  if (/^rebase\b/.test(s)) return { type: 'rebase', detail: s };
  if (/^branch:/.test(s)) return { type: 'branch', detail: after('branch:') };
  if (/^Branch:/.test(s)) return { type: 'branch', detail: after('Branch:') };
  if (/^stash|^applying stash|^WIP on/i.test(s)) return { type: 'stash', detail: s };
  return { type: 'other', detail: s || '(unknown)' };
}

// HEAD's reflog, newest first. The ordinal is the array position, which is exactly the N
// in HEAD@{N} because `git log -g` walks the entries in order — we don't try to parse it
// out of %gd, since --date=iso replaces the index with a timestamp there.
ipcMain.handle('repo:reflog', wrap(async (_, opts) => {
  const g = ensureGit();
  const limit = Math.max(1, Math.min(1000, (opts && opts.limit) || 200));

  const SEP = '\x1f';
  let raw = '';
  try {
    raw = await g.raw([
      'log', '-g', '--date=iso',
      `--pretty=format:%H${SEP}%gd${SEP}%gs${SEP}%gn${SEP}%s%x1e`,
      `-n`, String(limit)
    ]);
  } catch (e) {
    // A repo with no commits yet has no reflog at all.
    return { entries: [], current: null, headHash: null };
  }

  const entries = (raw || '').split(/\x1e\r?\n?/).map(s => s.trim()).filter(Boolean).map((line, i) => {
    const [hash, selector, gs, who, subject] = line.split(SEP);
    const { type, detail } = classifyReflogSubject(gs);
    // %gd under --date=iso looks like "HEAD@{2026-07-27 17:56:09 +0300}".
    const m = /@\{(.+)\}$/.exec(selector || '');
    const date = m ? m[1] : '';
    return {
      ordinal: i,
      selector: `HEAD@{${i}}`,
      hash,
      short: (hash || '').slice(0, 7),
      date,
      raw: gs || '',
      type,
      detail,
      who: who || '',
      subject: subject || ''
    };
  });

  const status = await g.status();
  let headHash = null;
  try { headHash = (await g.revparse(['HEAD'])).trim(); } catch (e) {}

  return {
    entries,
    current: status.current || null,
    detached: !!status.detached,
    headHash,
    dirty: (status.files || []).length > 0
  };
}));

// Move the current branch to a commit from the reflog. This is a reset, so it is the one
// genuinely destructive action in the panel — hence the optional backup branch, stamped at
// the current HEAD before anything moves, using the same naming scheme as squash so both
// features leave recognisable escape hatches.
ipcMain.handle('repo:reflogRestore', wrap(async (_, { hash, mode, backup }) => {
  const g = ensureGit();
  if (!hash) throw new Error('A commit to restore to is required');
  const resetMode = ['hard', 'mixed', 'soft'].includes(mode) ? mode : 'hard';

  // Refuse mid-operation: resetting during a rebase or merge leaves a mess that is much
  // harder to explain than the error.
  if (operationInProgress(currentRepoPath)) {
    throw new Error('An operation (merge, rebase, cherry-pick or revert) is in progress. Finish or abort it before restoring from the reflog.');
  }

  const status = await g.status();
  let backupRef = null;
  if (backup) {
    const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '');
    const safeBranch = (status.current || 'detached').replace(/[^A-Za-z0-9._-]/g, '-');
    backupRef = `gitgood-backup/${safeBranch}/${stamp}`;
    await g.raw(['branch', backupRef, 'HEAD']);
  }

  await g.raw(['reset', `--${resetMode}`, hash]);
  let newHead = null;
  try { newHead = (await g.revparse(['HEAD'])).trim(); } catch (e) {}
  return { restored: true, mode: resetMode, backupRef, newHead };
}));

// ============================================
// WORKING-TREE WATCHER
// ============================================
// Until now the app only refreshed when the window regained focus, so edits made by a
// build, a script, or another terminal stayed invisible until you alt-tabbed. That got
// more costly with partial staging, where people sit inside the diff pane for minutes and
// a stale diff makes `git apply` reject their hunks.
//
// One recursive fs.watch covers the working tree. Most of the work here is deciding what
// to IGNORE: .git/objects churns on every operation, .git/logs churns on every ref update,
// and node_modules can be enormous — watching those produces a storm of useless events.

let _watcher = null;
let _gitWatchers = [];          // the git directory, when it is not under the working tree
let _watcherRepo = null;
let _watchDebounce = null;
let _watchPending = { worktree: false, gitDir: false };
let _watcherDisabled = false;   // set after an unrecoverable watch error (e.g. inotify limits)

// Directory names never worth watching. `.git` is handled separately — some paths inside
// it matter a great deal (HEAD, refs, index) and others are pure noise.
const WATCH_IGNORE_DIRS = new Set([
  'node_modules', '.gitgood-tmp', 'dist', 'build', 'out', 'target',
  '.next', '.nuxt', '.turbo', '.cache', '.gradle', '.idea', '.vs', '__pycache__',
  // Unity-shaped repos live under this project's parent folder; these are generated and
  // change constantly during an editor session.
  'Library', 'Temp', 'Obj', 'Logs'
]);

// Inside .git, only these tell us something the UI cares about: which branch we're on,
// where refs point, what's staged, and whether an operation is mid-flight.
function gitDirPathMatters(rel) {
  const p = rel.replace(/\\/g, '/');
  if (p === '.git' || p === '.git/') return false;
  if (/^\.git\/(objects|logs|lfs|modules|hooks|info|filter-repo)\//.test(p)) return false;
  if (/^\.git\/(COMMIT_EDITMSG|index\.lock|\S*\.lock)$/.test(p)) return false;
  return /^\.git\/(HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|index|packed-refs)$/.test(p)
      || /^\.git\/refs\//.test(p)
      || /^\.git\/(rebase-merge|rebase-apply)(\/|$)/.test(p);
}

function shouldIgnoreWatchPath(rel) {
  if (!rel) return true;
  const p = rel.replace(/\\/g, '/');
  if (p.startsWith('.git/') || p === '.git') return !gitDirPathMatters(p);
  // Any ignored directory anywhere in the path.
  for (const seg of p.split('/')) {
    if (WATCH_IGNORE_DIRS.has(seg)) return true;
  }
  // Editor scratch files that appear and vanish.
  if (/(^|\/)(\.#|~\$)/.test(p)) return true;
  if (/\.(swp|swx|tmp|temp|partial)$/i.test(p)) return true;
  if (/(^|\/)4913$/.test(p)) return true;   // vim's atomic-write probe file
  return false;
}

function emitFsChanged(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('repo:fsChanged', payload);
  }
}

function stopRepoWatcher() {
  if (_watcher) {
    try { _watcher.close(); } catch (e) { /* already gone */ }
  }
  _watcher = null;
  for (const w of _gitWatchers) { try { w.close(); } catch (e) { /* already gone */ } }
  _gitWatchers = [];
  _watcherRepo = null;
  clearTimeout(_watchDebounce);
  _watchDebounce = null;
  _watchPending = { worktree: false, gitDir: false };
}

function startRepoWatcher(repoPath) {
  stopRepoWatcher();
  if (_watcherDisabled || !repoPath) return;
  const prefs = getAppSettings();
  if (prefs.watchFileSystem === false) return;

  try {
    // recursive:true is supported on Windows and macOS, and on Linux from Node 20 (which
    // is what Electron 31 ships). If the platform refuses, we fall back below.
    _watcher = fs.watch(repoPath, { recursive: true, persistent: false }, (eventType, filename) => {
      if (!filename) return;
      const rel = String(filename).replace(/\\/g, '/');
      if (shouldIgnoreWatchPath(rel)) return;
      if (rel.startsWith('.git/')) _watchPending.gitDir = true;
      else _watchPending.worktree = true;
      scheduleWatchFlush();
    });
  } catch (err) {
    // Common causes: inotify watch limit on Linux, or recursive watching unavailable.
    // Fall back to watching just the repo root and .git (non-recursive) so branch
    // switches and top-level edits are still noticed, and never retry the recursive form.
    try {
      _watcher = fs.watch(repoPath, { persistent: false }, (eventType, filename) => {
        const rel = String(filename || '').replace(/\\/g, '/');
        if (shouldIgnoreWatchPath(rel)) return;
        _watchPending.worktree = true;
        scheduleWatchFlush();
      });
    } catch (err2) {
      _watcherDisabled = true;
      emitFsChanged({ unavailable: true, error: err2.message || String(err2) });
      return;
    }
  }

  if (_watcher) {
    _watcher.on('error', (err) => {
      // The folder was deleted (a worktree removed while open): the end of this watcher, but
      // no reason to stop watching the next repository.
      const gone = !fs.existsSync(repoPath);
      stopRepoWatcher();
      if (gone) return;
      // A watcher that has errored is not coming back; stop rather than leak events.
      _watcherDisabled = true;
      emitFsChanged({ unavailable: true, error: err.message || String(err) });
    });
  }
  _watcherRepo = repoPath;

  // A linked worktree or a submodule: staging, commits and merges made elsewhere happen in a
  // git directory the watcher above cannot see. These are extras — one that fails or dies (the
  // worktree being removed) is dropped quietly and the working tree is still watched.
  for (const t of externalGitWatches(repoPath)) {
    try {
      const w = fs.watch(t.dir, { recursive: t.recursive, persistent: false }, (eventType, filename) => {
        const rel = t.toGitPath(filename);
        if (!rel || !gitDirPathMatters(rel)) return;
        _watchPending.gitDir = true;
        scheduleWatchFlush();
      });
      w.on('error', () => {
        try { w.close(); } catch (e) { /* already gone */ }
        _gitWatchers = _gitWatchers.filter(x => x !== w);
      });
      _gitWatchers.push(w);
    } catch (e) { /* not there, or recursive watching unavailable */ }
  }
}

// Coalesce a burst of events into one notification. Builds and checkouts touch hundreds of
// files; the renderer only needs to know that *something* changed.
function scheduleWatchFlush() {
  if (_watchDebounce) return;
  _watchDebounce = setTimeout(() => {
    _watchDebounce = null;
    const payload = { worktree: _watchPending.worktree, gitDir: _watchPending.gitDir };
    _watchPending = { worktree: false, gitDir: false };
    if (payload.worktree || payload.gitDir) emitFsChanged(payload);
  }, 500);
}

// ============================================
// PERIODIC AUTO-FETCH
// ============================================
// A quiet background `git fetch` so the ahead/behind counts mean something without the
// user having to remember to fetch. Deliberately silent: no progress bar, no toast on
// success, and it gives up for the session after repeated failures rather than retrying a
// broken remote (or a credential prompt) every few minutes.
let _autoFetchTimer = null;
let _autoFetchFailures = 0;
let _autoFetchSuspended = false;
const AUTO_FETCH_MAX_FAILURES = 2;

function stopAutoFetch() {
  if (_autoFetchTimer) clearInterval(_autoFetchTimer);
  _autoFetchTimer = null;
}

function restartAutoFetch() {
  stopAutoFetch();
  _autoFetchSuspended = false;
  _autoFetchFailures = 0;
  const prefs = getAppSettings();
  const minutes = Number(prefs.autoFetchMinutes);
  if (!minutes || minutes <= 0) return;
  const ms = Math.max(1, Math.min(180, minutes)) * 60 * 1000;
  _autoFetchTimer = setInterval(runAutoFetch, ms);
}

async function runAutoFetch() {
  if (_autoFetchSuspended || !git || !currentRepoPath) return;

  // Never fetch in the middle of an operation — the user is mid-conflict and a fetch
  // moving remote refs underneath them is at best confusing.
  if (operationInProgress(currentRepoPath)) return;

  try {
    const remotes = await git.getRemotes(false);
    if (!remotes || !remotes.length) return;   // nothing to fetch from
  } catch (e) { return; }

  try {
    // A plain instance with prompting disabled: no progress events, so the status-bar
    // widget stays quiet for a fetch the user didn't ask for.
    const qg = simpleGit(currentRepoPath, { config: SG_CONFIG }).env(
      Object.assign({}, rebaseSafeEnv(), { GIT_TERMINAL_PROMPT: '0' })
    );
    await qg.raw(['fetch', '--all', '--prune', '--tags']);
    _autoFetchFailures = 0;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('repo:autoFetched', { at: Date.now() });
    }
  } catch (err) {
    _autoFetchFailures++;
    if (_autoFetchFailures >= AUTO_FETCH_MAX_FAILURES) {
      _autoFetchSuspended = true;
      stopAutoFetch();
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('repo:autoFetched', {
          suspended: true,
          error: err.message || String(err)
        });
      }
    }
  }
}

// Repo lifecycle hooks. repo:open / repo:init / repo:clone all end up switching
// currentRepoPath, so the renderer calls this once the repo is actually open.
ipcMain.handle('repo:startWatching', wrap(async () => {
  if (!currentRepoPath) return { watching: false };
  startRepoWatcher(currentRepoPath);
  restartAutoFetch();
  const prefs = getAppSettings();
  return {
    watching: !!_watcher,
    watcherDisabled: _watcherDisabled,
    autoFetchMinutes: Number(prefs.autoFetchMinutes) || 0
  };
}));

ipcMain.handle('repo:stopWatching', wrap(async () => {
  stopRepoWatcher();
  stopAutoFetch();
  return { stopped: true };
}));

// ============================================
// FILE BLOBS (image diff)
// ============================================
// Binary files previously showed only "Binary files ... differ". For images that's a
// wasted opportunity, so the renderer asks for both sides as data URIs and shows them.
// `rev` null/'WORKTREE' means the file on disk; anything else is resolved as <rev>:<path>.
const IMAGE_MIME = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  bmp: 'image/bmp', webp: 'image/webp', ico: 'image/x-icon', svg: 'image/svg+xml',
  avif: 'image/avif',
  // Audio and video share the same before/after viewer (smart diff in 04-diff.js).
  wav: 'audio/wav', mp3: 'audio/mpeg', ogg: 'audio/ogg', oga: 'audio/ogg', flac: 'audio/flac',
  m4a: 'audio/mp4', aac: 'audio/aac', opus: 'audio/ogg',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime'
};

// Cap what we're willing to inline. A data URI is ~33% larger than the bytes, and this
// crosses the IPC boundary as a string, so a huge asset would stall the renderer.
const MAX_BLOB_BYTES = 12 * 1024 * 1024;
// Unity YAML is parsed in main and only the summary crosses IPC, so it can afford more.
const MAX_UNITY_BYTES = 48 * 1024 * 1024;

// Where git-lfs keeps object contents: <common git dir>/lfs/objects/aa/bb/<oid>. The common
// dir, not .git — in a linked worktree .git is a file and the store is the main repository's.
const _lfsStoreFor = new Map();
async function lfsObjectPath(oid) {
  if (!_lfsStoreFor.has(currentRepoPath)) {
    let dir = null;
    try { dir = path.resolve(currentRepoPath, (await ensureGit().raw(['rev-parse', '--git-common-dir'])).trim(), 'lfs', 'objects'); } catch (e) {}
    _lfsStoreFor.set(currentRepoPath, dir);
  }
  const store = _lfsStoreFor.get(currentRepoPath);
  return store ? path.join(store, oid.slice(0, 2), oid.slice(2, 4), oid) : null;
}

// One version of a file, as its real bytes: `rev` is WORKTREE (or empty), INDEX, or any
// revision. Returns { exists, bytes, buf?, tooLarge?, lfs?, lfsMissing? }.
//
// An LFS-tracked file is stored in git as a ~130-byte pointer, so `git show` on a commit
// hands back the pointer, not the image. The pointer names the object by sha256 and git-lfs
// keeps the contents in a local store, so it is read from there — no smudge process and no
// network. An object that was never downloaded is reported as such (`lfsMissing`) rather
// than fetched: a diff pane is no place to start a download of unknown size.
async function readRevBytes(rev, filePath, maxBytes) {
  let buf = null, size = 0;
  if (!rev || rev === 'WORKTREE') {
    const abs = path.join(currentRepoPath, filePath);
    if (!fs.existsSync(abs)) return { exists: false };
    size = fs.statSync(abs).size;
    if (size <= 1024 || size <= maxBytes) buf = fs.readFileSync(abs);
  } else {
    const spec = (rev === 'INDEX' ? '' : rev) + ':' + filePath;
    try { size = Number((await ensureGit().raw(['cat-file', '-s', spec])).trim()); } catch (e) { return { exists: false }; }
    if (!Number.isFinite(size)) return { exists: false };
    // Small enough to be a pointer, or small enough to want: read it. Otherwise the size is
    // all anyone gets — a 2 GB asset must never be pulled into memory to say it is too big.
    if (size <= 1024 || size <= maxBytes) {
      try { buf = await gitCatBlob(spec); } catch (e) { return { exists: false }; }
    }
  }

  const lfs = buf && buf.length <= 1024 ? parseLfsPointer(buf.toString('utf8')) : null;
  if (lfs) {
    const obj = await lfsObjectPath(lfs.oid);
    if (!obj || !fs.existsSync(obj)) return { exists: true, bytes: lfs.size, lfs, lfsMissing: true };
    if (lfs.size > maxBytes) return { exists: true, bytes: lfs.size, lfs, tooLarge: true };
    return { exists: true, bytes: lfs.size, lfs, buf: fs.readFileSync(obj) };
  }
  if (size > maxBytes) return { exists: true, bytes: size, tooLarge: true };
  return { exists: true, bytes: size, buf };
}

ipcMain.handle('repo:fileBlob', wrap(async (_, { rev, path: filePath }) => {
  ensureGit();
  if (!filePath) throw new Error('A file path is required');
  const ext = (filePath.split('.').pop() || '').toLowerCase();
  const mime = IMAGE_MIME[ext] || 'application/octet-stream';

  const r = await readRevBytes(rev, filePath, MAX_BLOB_BYTES);
  if (!r.exists) return { exists: false };
  const meta = { exists: true, mime, bytes: r.bytes, lfs: r.lfs || null };
  if (r.lfsMissing) return Object.assign(meta, { lfsMissing: true });
  if (r.tooLarge) return Object.assign(meta, { tooLarge: true });
  return Object.assign(meta, { dataUri: `data:${mime};base64,${r.buf.toString('base64')}` });
}));

// One side of a diff as text, for the pop-out's "full file" view, which draws the lines
// between hunks around the diff. Same revision vocabulary as repo:fileBlob (WORKTREE,
// INDEX or a commit-ish). Binary content is reported, never decoded into mojibake.
const FILE_TEXT_MAX_BYTES = 5 * 1024 * 1024;
ipcMain.handle('repo:fileText', wrap(async (_, { rev, path: filePath }) => {
  ensureGit();
  if (!filePath) throw new Error('A file path is required');
  const r = await readRevBytes(rev, filePath, FILE_TEXT_MAX_BYTES);
  if (!r.exists) return { exists: false };
  if (r.lfsMissing) return { exists: true, lfsMissing: true };
  if (r.tooLarge) return { exists: true, tooLarge: true, bytes: r.bytes };
  if (r.buf.subarray(0, 8000).includes(0)) return { exists: true, binary: true };
  return { exists: true, text: r.buf.toString('utf8') };
}));

// Asset paths for GUIDs, read from the .meta files in the working tree. One `git grep` for
// the whole batch; cached per repository, because GUIDs are stable for an asset's lifetime.
const _guidPaths = new Map();
async function resolveGuids(guids) {
  if (!_guidPaths.has(currentRepoPath)) _guidPaths.set(currentRepoPath, new Map());
  const cache = _guidPaths.get(currentRepoPath);
  const want = guids.filter(g => !cache.has(g)).slice(0, 300);
  if (want.length) {
    let out = '';
    // git grep exits 1 on no match without writing stderr, which simple-git resolves — so
    // "nothing found" arrives as empty output, not a throw.
    try { out = await ensureGit().raw(['grep', '-F', '--no-color', ...want.flatMap(g => ['-e', 'guid: ' + g]), '--', '*.meta']); } catch (e) {}
    for (const line of out.split('\n')) {
      const m = /^(.*?\.meta):guid: ([0-9a-f]{32})\s*$/.exec(line);
      if (m) cache.set(m[2], m[1].replace(/\.meta$/, ''));
    }
    for (const g of want) if (!cache.has(g)) cache.set(g, null);
  }
  const res = {};
  for (const g of guids) if (cache.get(g)) res[g] = cache.get(g);
  return res;
}

// The structured half of the smart diff (the renderer draws images, audio and video itself
// from repo:fileBlob). For a Unity YAML asset: which objects were added, removed or changed,
// property by property. For anything else: the size and LFS facts of each side, which is
// all an unknown binary can honestly say.
ipcMain.handle('repo:smartDiff', wrap(async (_, { path: filePath, oldRev, newRev }) => {
  ensureGit();
  if (!filePath) throw new Error('A file path is required');
  const kind = smartKind(filePath) === 'unity' ? 'unity' : 'binary';
  const limit = kind === 'unity' ? MAX_UNITY_BYTES : 0;
  const [a, b] = await Promise.all([readRevBytes(oldRev, filePath, limit), readRevBytes(newRev, filePath, limit)]);
  const side = (r) => ({ exists: !!r.exists, bytes: r.bytes || 0, lfs: r.lfs || null, lfsMissing: !!r.lfsMissing, tooLarge: !!(r.tooLarge && limit) });
  const out = { kind, before: side(a), after: side(b) };
  if (kind !== 'unity') return out;

  // Text only. A NUL in the first 8000 bytes is git's own rule for "binary", and here it
  // means Asset Serialization is set to Binary or Mixed — there is no YAML to read.
  const text = (r) => {
    if (!r.exists) return '';
    if (!r.buf) return null;
    const head = r.buf.subarray(0, 8000);
    if (head.includes(0)) { out.unityBinary = true; return null; }
    return r.buf.toString('utf8');
  };
  const ta = text(a), tb = text(b);
  if (ta === null || tb === null) return out;
  out.unity = await unityDiffPayload(ta, tb);
  return out;
}));

// Two Unity YAML texts → the object-level diff the renderer draws, with every GUID it can
// name already named. Shared by the diff panes and the conflict resolver's merge preview.
async function unityDiffPayload(ta, tb, opts = {}) {
  const before = parseUnityYaml(ta), after = parseUnityYaml(tb);
  const refGuids = referencedGuids(before, after);
  const guidPaths = withPackageGuids(await resolveGuids(refGuids), refGuids);
  const unity = diffUnity(before, after, Object.assign({}, opts, { guidPaths }));
  // Every asset a changed value points at (a material slot, a sprite, an override's
  // objectReference), so the inspector shows "Rock.mat" rather than a GUID.
  const valueGuids = changedValueGuids(unity);
  const assetPaths = withPackageGuids(await resolveGuids(valueGuids), valueGuids);
  Object.assign(assetPaths, guidPaths);
  unity.assetPaths = assetPaths;
  // Whatever is left may live in a package; the renderer asks repo:unityPackageGuids for
  // those after drawing, because indexing the package cache cold can take many seconds.
  unity.unresolvedGuids = [...new Set([...refGuids, ...valueGuids])].filter(g => !assetPaths[g] && !BUILTIN_GUID.test(g));
  return unity;
}

// The conflict resolver's "how will this scene end up" preview. `text` is the file as the
// renderer would save it with the picks made so far (an unresolved hunk filled with Ours,
// and its document ids sent as `pending`); it is diffed against one of the conflict's own
// index stages, so the hierarchy shows what the merge does to that side. Nothing is
// written: the working tree still holds the markers until Save.
ipcMain.handle('repo:unityMergePreview', wrap(async (_, { path: filePath, text, against, pending }) => {
  ensureGit();
  if (!filePath) throw new Error('A file path is required');
  if (typeof text !== 'string') throw new Error('No merge result to preview');
  const stage = { base: ':1', ours: ':2', theirs: ':3' }[against] || ':2';
  const r = await readRevBytes(stage, filePath, MAX_UNITY_BYTES);
  const bytes = Buffer.byteLength(text, 'utf8');
  const out = {
    kind: 'unity',
    before: { exists: !!r.exists, bytes: r.bytes || 0, lfs: r.lfs || null, lfsMissing: !!r.lfsMissing, tooLarge: !!r.tooLarge },
    after: { exists: true, bytes, lfs: null, lfsMissing: false, tooLarge: bytes > MAX_UNITY_BYTES },
  };
  if (out.after.tooLarge || (r.exists && !r.buf)) return out;
  const isBinary = (s) => s.slice(0, 8000).includes('\u0000');
  const ta = r.exists ? r.buf.toString('utf8') : '';
  if ((r.exists && r.buf.subarray(0, 8000).includes(0)) || isBinary(text)) { out.unityBinary = true; return out; }
  out.unity = await unityDiffPayload(ta, text, { pending: Array.isArray(pending) ? pending.map(String) : [] });
  return out;
}));

// A texture's Unity import settings at both sides of a diff, from `<path>.meta`
// (lib/texture-import.js). Not a Unity project, or not a texture's .meta → both null, and
// the image diff shows nothing extra. The renderer turns these into imported sizes, since
// it is the side that knows the source dimensions.
ipcMain.handle('repo:textureImport', wrap(async (_, { path: filePath, oldRev, newRev }) => {
  ensureGit();
  if (!filePath) throw new Error('A file path is required');
  const read = async (rev) => {
    const r = await readRevBytes(rev, filePath + '.meta', 512 * 1024);
    return r.exists && r.buf ? parseTextureImport(r.buf.toString('utf8')) : null;
  };
  const [before, after] = await Promise.all([read(oldRev), read(newRev)]);
  return { before, after, changes: diffTextureImport(before, after) };
}));

// ---------- Editing Unity assets from the Changes tab ----------
// The smart diff's inspector and the texture import panel can write back what they show
// (lib/unity-edit.js). Always the *working tree* copy — never the index or a commit — and only
// ever one value per line rewritten, so the change that appears in Changes is exactly the edit.
// Unity notices the file on its next focus: a .meta reimports the texture, a scene that is open
// in the Editor asks whether to reload.

function worktreeFile(relPath) {
  if (!currentRepoPath) throw new Error('No repository open');
  if (!relPath) throw new Error('Path required');
  const root = path.resolve(currentRepoPath);
  const full = path.resolve(root, relPath);
  if (!full.startsWith(root + path.sep)) throw new Error('Path is outside the repository');
  return full;
}

// A working-tree Unity text file, or a reason it must not be edited. Decoding is strict
// UTF-8 (as the smart merge's): a file that is not valid would come back with U+FFFD in it.
const _utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function readWorktreeUnityText(relPath) {
  const full = worktreeFile(relPath);
  if (!fs.existsSync(full)) throw new Error(`${relPath} is not on disk`);
  if (fs.statSync(full).size > MAX_UNITY_BYTES) throw new Error(`${relPath} is too large to edit here`);
  const buf = fs.readFileSync(full);
  if (buf.length <= 1024 && parseLfsPointer(buf.toString('utf8'))) {
    throw new Error(`${relPath} is an LFS pointer — its content was never downloaded (git lfs pull)`);
  }
  if (buf.subarray(0, 8000).includes(0)) {
    throw new Error(`${relPath} is serialized as binary — set Asset Serialization to Force Text to edit it here`);
  }
  let text;
  try { text = _utf8Strict.decode(buf); } catch (e) { throw new Error(`${relPath} is not valid UTF-8 — not edited`); }
  return { full, text };
}

// Written beside the file and renamed over it, so Unity (or a crash) never sees half a scene.
function writeWorktreeText(full, text) {
  const tmp = full + '.gitgood-edit';
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, full);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    fs.writeFileSync(full, text, 'utf8');   // a rename refused (file held open): write in place
  }
}

// Names for a set of property values: asset GUIDs → paths, and in-file fileIDs → "Owner (Type)".
async function unityValueNames(docs, values, guidPaths) {
  const guids = new Set(), fids = new Set();
  for (const v of values) {
    const m = /^\{fileID: (-?\d+)(?:, guid: ([0-9a-f]{32}), type: \d+)?\}$/.exec(v || '');
    if (!m || m[1] === '0') continue;
    if (m[2]) guids.add(m[2]); else fids.add(m[1]);
  }
  const g = [...guids].slice(0, 300);
  const assetPaths = Object.assign(withPackageGuids(await resolveGuids(g), g), guidPaths);
  const objectNames = {};
  for (const id of fids) {
    const d = docs.get(id);
    if (!d) continue;
    const owner = hierarchyNodeOf(docs, id);
    const on = owner && docs.get(owner) && docs.get(owner).name;
    const label = docLabel(d, guidPaths);
    objectNames[id] = owner && owner !== id && on ? `${on} (${label})` : (d.name || label);
  }
  return { assetPaths, objectNames };
}

// Write property values. files: [{ path, edits: [{ doc, prop, value, expect }] }] →
// [{ path, results: [{ ok, error? }], error? }]. A file is written only if an edit landed.
ipcMain.handle('unity:setValues', wrap(async (_, { files }) => {
  ensureGit();
  const out = [];
  for (const f of (files || []).slice(0, 500)) {
    try {
      const { full, text } = readWorktreeUnityText(f.path);
      const r = setUnityValues(text, f.edits || []);
      if (r.results.some(x => x.ok) && r.text !== text) writeWorktreeText(full, r.text);
      out.push({ path: f.path, results: r.results });
    } catch (e) {
      out.push({ path: f.path, error: e.message, results: (f.edits || []).map(() => ({ ok: false, error: e.message })) });
    }
  }
  return out;
}));

// Every component of one object in the working-tree file, every property — the inspector's
// "All properties", which the diff alone cannot show (it only carries what changed).
// `maxProps` lifts the per-component cap ("Show all"); a document-less file (a .meta) is
// read whole, its importer as one component (metaComponents), and `node` is ignored.
const OBJECT_PROPS_MAX = 50000;
ipcMain.handle('unity:objectProps', wrap(async (_, { path: filePath, node, maxProps }) => {
  ensureGit();
  const { text } = readWorktreeUnityText(filePath);
  const cap = Math.max(1, Math.min(OBJECT_PROPS_MAX, Number(maxProps) || 600));
  if (!hasDocs(text)) {
    const components = metaComponents(text, cap);
    const names = await unityValueNames(new Map(), components.flatMap(c => c.props.map(p => p[1])), {});
    return Object.assign({ components, meta: true }, names);
  }
  const docs = parseUnityYaml(text);
  const refGuids = referencedGuids(docs);
  const guidPaths = withPackageGuids(await resolveGuids(refGuids), refGuids);
  const components = objectDocs(docs, node, guidPaths, cap);
  const names = await unityValueNames(docs, components.flatMap(c => c.props.map(p => p[1])), guidPaths);
  return Object.assign({ components }, names);
}));

// Import settings of several textures, as they are on disk now (the editor's starting point).
// paths are the textures, not their .meta files.
ipcMain.handle('unity:textureSettings', wrap(async (_, { paths }) => {
  ensureGit();
  return (paths || []).slice(0, 2000).map(p => {
    try {
      const full = worktreeFile(p + '.meta');
      if (!fs.existsSync(full)) return { path: p, error: 'No .meta file (not in a Unity project, or Unity has not imported it yet)' };
      const settings = parseTextureImport(fs.readFileSync(full, 'utf8'));
      return settings ? { path: p, settings } : { path: p, error: 'The .meta holds no texture import settings' };
    } catch (e) { return { path: p, error: e.message }; }
  });
}));

// Apply import-setting changes ({ field, value, platform? }) to every texture's .meta.
ipcMain.handle('unity:setTextureSettings', wrap(async (_, { paths, changes }) => {
  ensureGit();
  if (!Array.isArray(changes) || !changes.length) throw new Error('Nothing to change');
  return (paths || []).slice(0, 2000).map(p => {
    try {
      const { full, text } = readWorktreeUnityText(p + '.meta');
      const r = applyTextureChanges(text, changes);
      if (r.error) return { path: p, error: r.error };
      if (r.text !== text) writeWorktreeText(full, r.text);
      return { path: p, ok: true, settings: parseTextureImport(r.text) };
    } catch (e) { return { path: p, error: e.message }; }
  });
}));

// Several Unity assets at once: every property that changed (HEAD → working tree) in any of
// them, with its value in each selected file that has it (lib/unity-edit.js multiAssetRows).
const MULTI_ASSET_MAX_FILES = 100;
ipcMain.handle('unity:multiAssets', wrap(async (_, { paths }) => {
  ensureGit();
  const files = [], errors = [];
  const list = (paths || []).slice(0, MULTI_ASSET_MAX_FILES);
  for (const p of list) {
    try {
      const { text } = readWorktreeUnityText(p);
      const head = await readRevBytes('HEAD', p, MAX_UNITY_BYTES);
      let before = null;
      if (head.exists && head.buf && !head.buf.subarray(0, 8000).includes(0)) before = parseUnityYaml(head.buf.toString('utf8'));
      files.push({ path: p, before, after: parseUnityYaml(text) });
    } catch (e) { errors.push({ path: p, error: e.message }); }
  }
  const refGuids = [...new Set(files.flatMap(f => referencedGuids(f.before, f.after)))];
  const guidPaths = withPackageGuids(await resolveGuids(refGuids), refGuids);
  for (const f of files) f.guidPaths = guidPaths;
  const res = multiAssetRows(files);
  const values = res.rows.flatMap(r => r.entries.map(e => e.value));
  const { assetPaths } = await unityValueNames(new Map(), values, guidPaths);
  return Object.assign(res, { errors, assetPaths, skipped: Math.max(0, (paths || []).length - list.length) });
}));

// ⚙ Properties with several files of one kind selected: every property they all share, changed
// or not, with each file's value (lib/unity-edit.js multiAllProps) — Unity's multi-object
// editing. Scenes/prefabs/assets are matched by object path + component, .meta files by key.
const MULTI_PROPS_MAX_BYTES = 96 * 1024 * 1024;
ipcMain.handle('unity:multiProps', wrap(async (_, { paths }) => {
  ensureGit();
  const files = [], errors = [];
  const list = (paths || []).slice(0, MULTI_ASSET_MAX_FILES);
  // Reading is synchronous, so the whole selection is held to a byte budget: past it, the
  // rest are listed as left out rather than stalling every other IPC call behind them.
  let budget = MULTI_PROPS_MAX_BYTES;
  for (const p of list) {
    try {
      let size = 0;
      try { size = fs.statSync(worktreeFile(p)).size; } catch (e) {}
      if (files.length && size > budget) { errors.push({ path: p, error: 'Left out — the selection is too large to read at once' }); continue; }
      budget -= size;
      const { text } = readWorktreeUnityText(p);
      files.push(hasDocs(text) ? { path: p, docs: parseUnityYaml(text) } : { path: p, meta: metaComponents(text, OBJECT_PROPS_MAX) });
    } catch (e) { errors.push({ path: p, error: e.message }); }
  }
  // A selection mixing .meta files and assets has nothing in common to show.
  const kinds = new Set(files.map(f => (f.meta ? 'meta' : 'docs')));
  if (kinds.size > 1) throw new Error('These files are not of one kind');
  const refGuids = [...new Set(files.flatMap(f => (f.docs ? referencedGuids(f.docs) : [])))];
  const guidPaths = withPackageGuids(await resolveGuids(refGuids), refGuids);
  const res = multiAllProps(files, { guidPaths });
  const values = res.groups.flatMap(g => g.rows.flatMap(r => r.entries.map(e => e.value)));
  const { assetPaths } = await unityValueNames(new Map(), values, guidPaths);
  return Object.assign(res, { files: files.map(f => f.path), errors, assetPaths, skipped: Math.max(0, (paths || []).length - list.length) });
}));

// Every object in one working-tree Unity file — changed or not — for the ⚙ Properties view.
// Only the list crosses IPC; an object's properties are read when it is expanded
// (unity:objectProps), since a scene can hold tens of thousands of them.
ipcMain.handle('unity:fileObjects', wrap(async (_, { path: filePath }) => {
  ensureGit();
  const { text } = readWorktreeUnityText(filePath);
  if (!hasDocs(text)) return { meta: true, objects: [] };
  const docs = parseUnityYaml(text);
  const refGuids = referencedGuids(docs);
  const guidPaths = withPackageGuids(await resolveGuids(refGuids), refGuids);
  return { meta: false, objects: fileObjectList(docs, guidPaths) };
}));

// ---------- File properties (Changes → ⚙ Properties) ----------
// What a file *is*, beyond its content: on disk (size, read-only), in the index (the
// executable bit, assume-unchanged / skip-worktree), to .gitattributes (LFS, text/eol) and in
// its bytes (line endings, byte-order mark). Pure half: lib/file-props.js. Every property is
// the working-tree file's, whichever Changes section it was selected in.

const FILE_TEXT_SCAN = 8 * 1024 * 1024;     // counted for the panel; past it, a sample
const FILE_TEXT_EDIT_MAX = 64 * 1024 * 1024; // rewritten for line endings / BOM

// One path, as git names it: literal, so `[Big].png` is not a glob.
const litPath = (p) => ':(literal)' + p;

async function gitConfigValue(key) {
  try { return (await ensureGit().raw(['config', '--get', key])).trim() || null; } catch (e) { return null; }
}

async function filePropsOf(relPath) {
  ensureGit();
  const full = worktreeFile(relPath);
  const g = ensureGit();
  const out = { path: relPath, exists: false };
  let st = null;
  try { st = fs.lstatSync(full); } catch (e) {}
  if (st) {
    out.exists = true;
    out.isDir = st.isDirectory();
    out.symlink = st.isSymbolicLink();
    out.size = st.size;
    out.mtime = st.mtimeMs;
    out.readOnly = !(st.mode & 0o200);
    out.execOnDisk = process.platform !== 'win32' && !!(st.mode & 0o100);
  }
  if (st && st.isFile()) {
    const n = Math.min(st.size, FILE_TEXT_SCAN);
    const buf = Buffer.alloc(n);
    const fd = fs.openSync(full, 'r');
    try { fs.readSync(fd, buf, 0, n, 0); } finally { fs.closeSync(fd); }
    out.text = fprops.textFacts(buf);
    out.text.sampled = st.size > n;
    out.text.editable = st.size <= FILE_TEXT_EDIT_MAX;
    out.lfsPointer = st.size <= 1024 ? parseLfsPointer(buf.toString('utf8')) : null;
  }
  const [stage, tags, headTree, attrs, autocrlf, coreEol, fileMode, lfsClean] = await Promise.all([
    g.raw(['ls-files', '-s', '-z', '--', litPath(relPath)]).catch(() => ''),
    g.raw(['ls-files', '-v', '-z', '--', litPath(relPath)]).catch(() => ''),
    // ls-tree's paths are literal already (no pathspec magic there).
    g.raw(['ls-tree', '-z', 'HEAD', '--', relPath]).catch(() => ''),
    g.raw(['check-attr', '-z', '-a', '--', relPath]).catch(() => ''),
    gitConfigValue('core.autocrlf'), gitConfigValue('core.eol'), gitConfigValue('core.filemode'),
    gitConfigValue('filter.lfs.clean'),
  ]);
  out.index = fprops.parseIndexEntry(stage);
  const tag = fprops.parseLsFilesTags(tags)[0];
  out.assumeUnchanged = !!(tag && tag.assumeUnchanged);
  out.skipWorktree = !!(tag && tag.skipWorktree);
  const hm = /^(\d{6}) \w+ [0-9a-f]+\t/.exec(headTree.split('\0')[0] || '');
  out.head = hm ? { mode: hm[1], executable: hm[1] === '100755' } : null;
  out.attrs = fprops.parseCheckAttr(attrs);
  const attr = (name) => { const a = out.attrs.find(x => x.name === name); return a ? a.value : null; };
  out.lfs = attr('filter') === 'lfs';
  out.lfsInstalled = !!lfsClean;
  out.lfsLines = fs.existsSync(path.join(currentRepoPath, '.gitattributes'))
    ? fprops.linesForPath(fs.readFileSync(path.join(currentRepoPath, '.gitattributes'), 'utf8'), relPath) : [];
  out.config = { autocrlf, eol: coreEol, fileMode, sparse: (await gitConfigValue('core.sparsecheckout')) === 'true' };
  out.unity = {
    yaml: smartKind(relPath) === 'unity' || /\.meta$/i.test(relPath),
    meta: /\.meta$/i.test(relPath),
    metaPath: !/\.meta$/i.test(relPath) && fs.existsSync(full + '.meta') ? relPath + '.meta' : null,
  };
  return out;
}

ipcMain.handle('file:properties', wrap(async (_, { path: relPath }) => filePropsOf(relPath)));

// The same facts for many files at once (⚙ Properties with several selected). filePropsOf is
// nine git calls and an 8 MB synchronous read per file: for a 200-file selection that queued
// 1800 git processes behind simple-git's five slots and blocked the main process, so every
// diff, status and discard after it waited (measured: status 0.16 s → 14 s). Here the index,
// the flags and the attributes are one call each for the whole list (chunked under the
// command-line cap), the config is read once, and each file is sampled asynchronously.
const FILE_MULTI_SAMPLE = 256 * 1024;
ipcMain.handle('file:propertiesMany', wrap(async (_, { paths }) => {
  const g = ensureGit();
  const list = [...new Set((paths || []).filter(p => typeof p === 'string' && p))].slice(0, 2000);
  const stage = [], tags = [], attrs = [];
  await forEachPathChunk(list.map(litPath), async (chunk) => {
    stage.push(await g.raw(['ls-files', '-s', '-z', '--', ...chunk]).catch(() => ''));
    tags.push(await g.raw(['ls-files', '-v', '-z', '--', ...chunk]).catch(() => ''));
  });
  // check-attr takes plain paths, not pathspecs.
  await forEachPathChunk(list, async (chunk) => {
    attrs.push(await g.raw(['check-attr', '-z', '-a', '--', ...chunk]).catch(() => ''));
  });
  const index = fprops.parseIndexEntries(stage.join('\0'));
  const flags = new Map(fprops.parseLsFilesTags(tags.join('\0')).map(t => [t.path, t]));
  const attrMap = fprops.parseCheckAttrMany(attrs.join('\0'));
  const lfsInstalled = !!(await gitConfigValue('filter.lfs.clean'));
  const one = async (relPath) => {
    const full = worktreeFile(relPath);
    const out = { path: relPath, exists: false };
    let st = null;
    try { st = await fs.promises.lstat(full); } catch (e) {}
    if (st) {
      out.exists = true;
      out.isDir = st.isDirectory();
      out.size = st.size;
      out.readOnly = !(st.mode & 0o200);
    }
    if (st && st.isFile()) {
      const n = Math.min(st.size, FILE_MULTI_SAMPLE);
      const buf = Buffer.alloc(n);
      const fh = await fs.promises.open(full, 'r');
      try { await fh.read(buf, 0, n, 0); } finally { await fh.close(); }
      out.text = fprops.textFacts(buf);
      out.text.sampled = st.size > n;
      out.text.editable = st.size <= FILE_TEXT_EDIT_MAX;
      out.lfsPointer = st.size <= 1024 ? parseLfsPointer(buf.toString('utf8')) : null;
    }
    out.index = index.get(relPath) || null;
    const t = flags.get(relPath);
    out.assumeUnchanged = !!(t && t.assumeUnchanged);
    out.skipWorktree = !!(t && t.skipWorktree);
    const a = (attrMap.get(relPath) || []).find(x => x.name === 'filter');
    out.lfs = !!(a && a.value === 'lfs');
    out.lfsInstalled = lfsInstalled;
    out.unity = { metaPath: !/\.meta$/i.test(relPath) && st && fs.existsSync(full + '.meta') ? relPath + '.meta' : null };
    return out;
  };
  // A few files at a time: enough to overlap the disk, never a few hundred open handles.
  const res = new Array(list.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(16, list.length) }, async () => {
    while (next < list.length) {
      const i = next++;
      try { res[i] = await one(list[i]); } catch (e) { res[i] = { path: list[i], exists: false, error: e.message }; }
    }
  }));
  return res;
}));

// Rewrite a working-tree file's bytes, keeping its permissions (a rename would not).
function writeWorktreeBytes(full, buf) {
  const mode = fs.statSync(full).mode;
  const tmp = full + '.gitgood-edit';
  try {
    fs.writeFileSync(tmp, buf, { mode });
    fs.renameSync(tmp, full);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    fs.writeFileSync(full, buf);
  }
}

// One path into LFS (on) or out of it (off), through the root .gitattributes — the steps
// withLfsLine's comment describes, each checked with check-attr, rolled back if a nested
// .gitattributes still decides otherwise. The index is re-cleaned only when it can be done
// without staging anything new: the file is tracked and had no unstaged changes.
async function setFileLfs(relPath, on) {
  const g = ensureGit();
  if (on && !(await gitConfigValue('filter.lfs.clean'))) throw new Error('Git LFS is not installed for this user — run `git lfs install` first');
  const full = worktreeFile(relPath);
  if (!on && fs.existsSync(full) && fs.statSync(full).size <= 1024 && parseLfsPointer(fs.readFileSync(full, 'utf8'))) {
    throw new Error(`${relPath} is still an LFS pointer on disk (never downloaded) — git lfs pull it first, or its pointer text would be committed as the file`);
  }
  const tracked = !!fprops.parseIndexEntry(await g.raw(['ls-files', '-s', '-z', '--', litPath(relPath)]).catch(() => ''));
  // Asked before .gitattributes changes: afterwards the clean filter differs and every
  // LFS file would look modified.
  const unstaged = tracked ? (await g.raw(['diff', '--name-only', '-z', '--', litPath(relPath)])).length > 0 : true;
  const ga = path.join(currentRepoPath, '.gitattributes');
  const had = fs.existsSync(ga);
  const orig = had ? fs.readFileSync(ga, 'utf8') : '';
  const isLfs = async () => {
    const a = fprops.parseCheckAttr(await g.raw(['check-attr', '-z', 'filter', '--', relPath]));
    return !!a.find(x => x.name === 'filter' && x.value === 'lfs');
  };
  if ((await isLfs()) === on) return { changed: false };
  // Emptied and not tracked (this view created it): removed rather than left as an empty file.
  const gaTracked = had && !!fprops.parseIndexEntry(await g.raw(['ls-files', '-s', '-z', '--', '.gitattributes']).catch(() => ''));
  const write = (t) => { if (!t && !gaTracked) { try { fs.unlinkSync(ga); } catch (e) {} } else fs.writeFileSync(ga, t, 'utf8'); };
  let text = fprops.removePathLines(orig, relPath);
  write(text);
  if ((await isLfs()) !== on) {
    text = fprops.withLfsLine(orig, relPath, on);
    write(text);
    if ((await isLfs()) !== on) {
      write(orig);
      throw new Error(`A .gitattributes in a sub-folder decides ${relPath}'s LFS state and outranks the root one — edit that file instead`);
    }
  }
  let restaged = false;
  if (tracked && !unstaged) {
    await g.raw(['add', '--renormalize', '--', litPath(relPath)]);
    restaged = true;
  }
  return { changed: true, restaged };
}

ipcMain.handle('file:setProperty', wrap(async (_, { path: relPath, prop, value }) => {
  const g = ensureGit();
  const full = worktreeFile(relPath);
  const on = !!value;
  const needTracked = async () => {
    const e = fprops.parseIndexEntry(await g.raw(['ls-files', '-s', '-z', '--', litPath(relPath)]).catch(() => ''));
    if (!e) throw new Error(`${relPath} is not tracked yet — stage it first; git keeps this flag in the index`);
    return e;
  };
  const needFile = () => {
    if (!fs.existsSync(full)) throw new Error(`${relPath} is not on disk`);
    const st = fs.lstatSync(full);
    if (!st.isFile()) throw new Error(`${relPath} is not a regular file`);
    return st;
  };
  let note = null;
  switch (prop) {
    case 'readOnly': {
      const st = needFile();
      fs.chmodSync(full, on ? st.mode & ~0o222 : st.mode | 0o200);
      break;
    }
    case 'executable': {
      const e = await needTracked();
      if (e.symlink || e.gitlink) throw new Error('Only a regular file has an executable bit');
      await g.raw(['update-index', on ? '--chmod=+x' : '--chmod=-x', '--', relPath]);
      // Where the file system keeps modes, the working tree must agree, or the next status
      // reports the opposite change as unstaged.
      if (process.platform !== 'win32' && fs.existsSync(full)) {
        const m = fs.statSync(full).mode;
        fs.chmodSync(full, on ? m | ((m & 0o444) >> 2) : m & ~0o111);
      }
      note = 'The mode change is staged';
      break;
    }
    case 'assumeUnchanged':
    case 'skipWorktree': {
      await needTracked();
      const flag = prop === 'assumeUnchanged' ? 'assume-unchanged' : 'skip-worktree';
      await g.raw(['update-index', on ? `--${flag}` : `--no-${flag}`, '--', relPath]);
      break;
    }
    case 'eol':
    case 'bom': {
      const st = needFile();
      if (st.size > FILE_TEXT_EDIT_MAX) throw new Error(`${relPath} is too large to rewrite here`);
      if (!(st.mode & 0o200)) throw new Error(`${relPath} is read-only — untick Read-only first`);
      const buf = fs.readFileSync(full);
      const facts = fprops.textFacts(buf);
      if (facts.binary) throw new Error(`${relPath} is binary`);
      if (facts.wide) throw new Error(`${relPath} is ${facts.bom.toUpperCase()} — only UTF-8 and ASCII files are rewritten here`);
      if (buf.length <= 1024 && parseLfsPointer(buf.toString('utf8'))) throw new Error(`${relPath} is an LFS pointer, not its content`);
      const next = prop === 'eol' ? fprops.convertEol(buf, value) : fprops.setUtf8Bom(buf, on);
      if (!next.equals(buf)) writeWorktreeBytes(full, next);
      break;
    }
    case 'lfs': {
      const r = await setFileLfs(relPath, on);
      note = !r.changed ? null
        : r.restaged ? `.gitattributes updated and the file re-staged ${on ? 'into' : 'out of'} LFS — commit both`
        : `.gitattributes updated — the file goes ${on ? 'to LFS' : 'into plain git'} when you stage it`;
      break;
    }
    default: throw new Error(`Unknown property: ${prop}`);
  }
  return { props: await filePropsOf(relPath), note };
}));

// Files hidden from Changes by assume-unchanged or skip-worktree. Nothing else lists them, so
// this is the only way back for a flag set from the Properties view.
// In a sparse checkout skip-worktree is how the files outside the cone are kept off disk —
// clearing it would make each read as deleted — so those are counted, never offered.
ipcMain.handle('file:hiddenList', wrap(async () => {
  const out = await ensureGit().raw(['ls-files', '-v', '-z']);
  const sparse = (await gitConfigValue('core.sparsecheckout')) === 'true';
  let all = fprops.parseLsFilesTags(out).filter(x => x.assumeUnchanged || x.skipWorktree);
  const sparseHidden = sparse ? all.filter(x => x.skipWorktree && !x.assumeUnchanged).length : 0;
  if (sparse) all = all.filter(x => x.assumeUnchanged);
  return { total: all.length, files: all.slice(0, 5000), sparse, sparseHidden };
}));

// Unity's built-in resources (default meshes, Default-Material, Arial) have fixed GUIDs and
// no .meta anywhere; the renderer names them itself.
const BUILTIN_GUID = /^0{16}[ef]0{15}$/;

// Package assets — uGUI's Button and Slider, TextMeshPro's fonts — keep their .meta files in
// <project>/Library/PackageCache, which is never tracked, so git grep cannot see them. The
// cache is indexed from disk once per repository (8–9k files in a typical project: well
// under a second warm, but tens of seconds on a cold disk, hence never on the diff's own path).
// Paths are reported as Unity shows them: Packages/<name>/…, without the @version folder.
const _packageGuids = new Map();   // repo → { promise, index }
function packageGuidIndex() {
  const repo = currentRepoPath;
  if (_packageGuids.has(repo)) return _packageGuids.get(repo).promise;
  const entry = { index: null };
  entry.promise = (async () => {
    const index = new Map();
    let roots = '';
    try { roots = await ensureGit().raw(['ls-files', '-z', '--', '*ProjectSettings/ProjectVersion.txt']); } catch (e) {}
    for (const rel of roots.split('\0').filter(Boolean)) {
      const project = path.join(repo, path.dirname(path.dirname(rel)));
      const cache = path.join(project, 'Library', 'PackageCache');
      const metas = [];
      const walk = async (dir) => {
        let entries;
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch (e) { return; }
        for (const e of entries) {
          const p = path.join(dir, e.name);
          if (e.isDirectory()) await walk(p);
          else if (e.name.endsWith('.meta')) metas.push(p);
        }
      };
      await walk(cache);
      for (let i = 0; i < metas.length; i += 64) {
        await Promise.all(metas.slice(i, i + 64).map(async (m) => {
          try {
            const g = /guid: ([0-9a-f]{32})/.exec(await fsp.readFile(m, 'latin1'));
            if (!g || index.has(g[1])) return;
            const inCache = path.relative(cache, m.replace(/\.meta$/, '')).split(path.sep);
            inCache[0] = inCache[0].replace(/@[^@]*$/, '');
            index.set(g[1], 'Packages/' + inCache.join('/'));
          } catch (e) {}
        }));
      }
    }
    entry.index = index;
    return index;
  })();
  _packageGuids.set(repo, entry);
  return entry.promise;
}

// Fill GUIDs git grep could not resolve from the package index — only if it is already built.
function withPackageGuids(paths, guids) {
  const entry = _packageGuids.get(currentRepoPath);
  if (entry && entry.index) for (const g of guids) if (!paths[g] && entry.index.has(g)) paths[g] = entry.index.get(g);
  return paths;
}

ipcMain.handle('repo:unityPackageGuids', wrap(async (_, { guids }) => {
  ensureGit();
  const index = await packageGuidIndex();
  const res = {};
  for (const g of (guids || []).slice(0, 2000)) if (index.has(g)) res[g] = index.get(g);
  return res;
}));

// ============================================
// SUBMODULES
// ============================================
// A submodule is a "gitlink": a mode-160000 index entry holding one commit hash. Left to
// itself the app treated it as an ordinary modified file, which produces a diff of two raw
// 40-character SHAs and no way to see what actually moved. Worse, line-level discard on a
// gitlink reported success while changing nothing — `git apply -R` cannot check out a
// commit inside a submodule, but it exits 0 anyway.

function gitmodulesFile() {
  return path.join(currentRepoPath, '.gitmodules');
}

// The configured submodule paths. Gated on .gitmodules existing so a repo without
// submodules pays nothing but one stat() call.
async function submodulePathList() {
  if (!currentRepoPath || !fs.existsSync(gitmodulesFile())) return [];
  const g = ensureGit();
  try {
    // --get-regexp exits 1 when nothing matches, which simple-git turns into a throw.
    const raw = await g.raw(['config', '-f', '.gitmodules', '--get-regexp', '^submodule\\..*\\.path$']);
    return String(raw || '').split('\n').filter(Boolean).map(line => {
      const sp = line.indexOf(' ');
      return { key: line.slice(0, sp), path: line.slice(sp + 1).trim() };
    }).filter(e => e.path);
  } catch (e) {
    return [];
  }
}

// "<prefix><sha1> <path> (<describe>)" — prefix is '-' uninitialised, '+' checked out at a
// different commit than the index records, 'U' merge conflicts, ' ' in sync.
function parseSubmoduleStatus(raw) {
  const out = {};
  for (const line of String(raw || '').split('\n')) {
    if (!line.trim()) continue;
    const m = line.match(/^([-+U ])([0-9a-f]{7,40})\s+(.+?)(?:\s+\((.*)\))?$/);
    if (!m) continue;
    out[m[3]] = { state: m[1], hash: m[2], describe: m[4] || null };
  }
  return out;
}

const SUBMODULE_STATE_LABEL = {
  '-': 'uninitialized', '+': 'pointer-moved', 'U': 'conflicted', ' ': 'in-sync'
};

ipcMain.handle('repo:submodules', wrap(async () => {
  const g = ensureGit();
  const configured = await submodulePathList();
  if (!configured.length) return [];

  const statusMap = parseSubmoduleStatus(await g.raw(['submodule', 'status']));

  // Whether each submodule has uncommitted work inside it, from the outer repo in one call.
  // porcelain=v2 carries a dedicated submodule field "S<c><m><u>": commit changed, modified
  // content, untracked content. That distinguishes "the pointer moved" from "there are
  // uncommitted files in there", which the v1 format conflates into a single " M" entry.
  const insideDirty = new Set();
  try {
    const raw = await g.raw(['status', '--porcelain=v2']);
    for (const line of String(raw || '').split('\n')) {
      if (!line.startsWith('1 ')) continue;        // ordinary change; submodules aren't renames
      const parts = line.split(' ');
      const sub = parts[2] || '';
      if (sub[0] !== 'S') continue;                // not a submodule
      const subPath = parts.slice(8).join(' ').replace(/^"|"$/g, '');
      if (sub[2] === 'M' || sub[3] === 'U') insideDirty.add(subPath);
    }
  } catch (e) { /* dirtiness is a nicety; the rest of the entry still stands */ }

  return Promise.all(configured.map(async ({ key, path: subPath }) => {
    const name = key.replace(/^submodule\./, '').replace(/\.path$/, '');
    let url = null, branch = null;
    try { url = (await g.raw(['config', '-f', '.gitmodules', `submodule.${name}.url`])).trim(); } catch (e) {}
    try { branch = (await g.raw(['config', '-f', '.gitmodules', `submodule.${name}.branch`])).trim(); } catch (e) {}
    const st = statusMap[subPath] || { state: '-', hash: null, describe: null };
    return {
      name, path: subPath, url, branch,
      state: SUBMODULE_STATE_LABEL[st.state] || 'unknown',
      initialized: st.state !== '-' && fs.existsSync(path.join(currentRepoPath, subPath, '.git')),
      hash: st.hash,
      describe: st.describe,
      contentDirty: insideDirty.has(subPath)
    };
  }));
}));

// Everything needed to render one submodule's change as something a human can read: which
// way the pointer moved, and the commits it moved across.
ipcMain.handle('repo:submoduleSummary', wrap(async (_, opts) => {
  const g = ensureGit();
  const subPath = opts && opts.path;
  if (!subPath) throw new Error('A submodule path is required');
  const abs = path.join(currentRepoPath, subPath);
  const sub = (args) => makeGit(abs).raw(args);

  const initialized = fs.existsSync(path.join(abs, '.git'));

  // Three versions of the pointer: what HEAD committed, what the index has staged, and
  // what the checked-out submodule is actually on.
  const readGitlink = async (rev) => {
    try {
      const out = await g.raw(['ls-tree', rev, '--', subPath]);
      const m = String(out || '').match(/^160000 commit ([0-9a-f]{40})/);
      return m ? m[1] : null;
    } catch (e) { return null; }
  };
  const headHash = await readGitlink('HEAD');
  let indexHash = null;
  try {
    const out = await g.raw(['ls-files', '-s', '--', subPath]);
    const m = String(out || '').match(/^160000 ([0-9a-f]{40})/);
    indexHash = m ? m[1] : null;
  } catch (e) {}
  let workHash = null;
  if (initialized) {
    try { workHash = (await sub(['rev-parse', 'HEAD'])).trim(); } catch (e) {}
  }

  // Commits between two pointers, read from inside the submodule. Either end can be
  // missing locally (the submodule was never fetched that far), which is not an error —
  // it just means we can describe the move without listing it.
  const commitsBetween = async (from, to) => {
    if (!initialized || !from || !to || from === to) return { commits: [], truncated: false, unavailable: false };
    const F = '\x1f';
    try {
      const raw = await sub(['log', '--no-merges', '-n', '51',
        `--pretty=format:%H${F}%h${F}%s${F}%an${F}%aI`, `${from}..${to}`]);
      const lines = String(raw || '').split('\n').filter(Boolean);
      const truncated = lines.length > 50;
      return {
        commits: lines.slice(0, 50).map(l => {
          const [hash, short, subject, author, date] = l.split(F);
          return { hash, short, subject, author, date };
        }),
        truncated,
        unavailable: false
      };
    } catch (e) {
      return { commits: [], truncated: false, unavailable: true };
    }
  };

  // How far apart the two pointers are, in each direction.
  //
  // Deliberately NOT `merge-base --is-ancestor`: that command answers entirely through its
  // exit code, and simple-git RESOLVES rather than rejects when git exits non-zero without
  // writing to stderr — so the answer is lost and every comparison looks true. (Same trap
  // as `rev-parse --verify --quiet` earlier in this file.) rev-list --count puts the answer
  // on stdout, where it can actually be read.
  const countBetween = async (a, b) => {
    if (!initialized || !a || !b) return null;
    try {
      const out = await sub(['rev-list', '--count', `${a}..${b}`]);
      const n = parseInt(String(out || '').trim(), 10);
      return Number.isNaN(n) ? null : n;
    } catch (e) {
      return null;      // one of the commits isn't in this clone
    }
  };

  const from = indexHash || headHash;
  const to = workHash;
  let direction = 'unchanged';
  let ahead = null, behind = null;
  if (from && to && from !== to) {
    ahead = await countBetween(from, to);    // commits this move brings in
    behind = await countBetween(to, from);   // commits this move drops
    if (ahead === null || behind === null) direction = 'unknown';
    else if (ahead > 0 && behind === 0) direction = 'ahead';
    else if (behind > 0 && ahead === 0) direction = 'behind';
    else if (ahead > 0 && behind > 0) direction = 'diverged';
  }

  const log = direction === 'behind'
    ? await commitsBetween(to, from)      // list what would be lost, newest first
    : await commitsBetween(from, to);

  // Uncommitted work inside the submodule is invisible from the outer repo's diff.
  let dirtyFiles = [];
  if (initialized) {
    try {
      const raw = await sub(['status', '--porcelain']);
      dirtyFiles = String(raw || '').split('\n').filter(Boolean).slice(0, 100)
        .map(l => ({ code: l.slice(0, 2).trim(), path: l.slice(3).trim() }));
    } catch (e) {}
  }

  return {
    path: subPath, initialized, headHash, indexHash, workHash,
    direction, ahead, behind,
    commits: log.commits, truncated: log.truncated, commitsUnavailable: log.unavailable,
    dirtyFiles,
    staged: !!(headHash && indexHash && headHash !== indexHash)
  };
}));

ipcMain.handle('repo:submoduleUpdate', wrap(async (_, opts) => {
  ensureGit();
  const pg = makeProgressGit(currentRepoPath);
  const args = ['submodule', 'update'];
  if (!opts || opts.init !== false) args.push('--init');
  if (opts && opts.recursive) args.push('--recursive');
  // --remote moves the pointer to the branch tip instead of restoring the recorded commit;
  // they are opposite intentions, so the caller has to ask for it explicitly.
  if (opts && opts.remote) args.push('--remote');
  if (opts && opts.path) args.push('--', opts.path);
  try {
    return await pg.raw(args);
  } finally {
    emitOpProgress({ active: false, done: true });
  }
}));

// ============================================
// TAGS — PUBLISHING
// ============================================
// Creating and deleting tags was always local-only: a tag forged here never reached the
// remote, and deleting one left it on the server for everyone else. Publishing a tag is a
// separate refspec push, and `git push --follow-tags` deliberately carries only ANNOTATED
// tags reachable from the pushed commits — so lightweight tags still need an explicit
// push. Both paths exist below for that reason.
//
// Every push here goes through --porcelain. Plain `git push` writes its summary to
// STDERR, which simple-git's raw() discards, so we could not tell "pushed" from "already
// there". --porcelain puts a machine-readable line per ref on STDOUT with a leading flag.

// Prefer "origin", else the first remote. Mirrors what the renderer's push flow picks, so
// a tag lands on the same remote the branch did.
async function defaultRemoteName(explicit) {
  if (explicit) return explicit;
  const g = ensureGit();
  const remotes = await g.getRemotes(false);
  if (!remotes.length) throw new Error('No remote is configured for this repository.');
  return (remotes.find(r => r.name === 'origin') || remotes[0]).name;
}

// parsePushPorcelain (and the flag table it reads) lives in ./lib/push-porcelain.js.

// List local tags, newest first. objecttype tells annotated ("tag") from lightweight
// ("commit"); for an annotated tag `objectname` is the tag object, so the commit it points
// at comes from the dereferenced `*objectname`.
ipcMain.handle('repo:tags', wrap(async () => {
  const g = ensureGit();
  const F = '\x1f';
  const raw = await g.raw(['for-each-ref', '--sort=-creatordate',
    `--format=%(refname:short)${F}%(objecttype)${F}%(objectname)${F}%(*objectname)${F}%(creatordate:iso8601-strict)${F}%(contents:subject)`,
    'refs/tags']);
  return String(raw || '').split('\n').filter(Boolean).map(line => {
    const [name, objectType, objectName, derefName, date, subject] = line.split(F);
    return {
      name,
      annotated: objectType === 'tag',
      hash: derefName || objectName,     // the commit, either way
      tagObject: objectType === 'tag' ? objectName : null,
      date: date || null,
      subject: subject || ''
    };
  });
}));

// Which tags the remote already has. This is a network call (there is no local record of
// remote tags — fetched tags land in the same refs/tags namespace as your own), so the
// renderer asks for it explicitly rather than on every refresh.
ipcMain.handle('repo:remoteTags', wrap(async (_, remote) => {
  const g = ensureGit();
  const name = await defaultRemoteName(remote);
  // --refs drops the "^{}" peeled duplicates annotated tags would otherwise add.
  const raw = await g.raw(['ls-remote', '--tags', '--refs', name]);
  const tags = String(raw || '').split('\n').filter(Boolean).map(line => {
    const [hash, ref] = line.split('\t');
    return { name: (ref || '').replace(/^refs\/tags\//, ''), hash: (hash || '').trim() };
  }).filter(t => t.name);
  return { remote: name, tags };
}));

ipcMain.handle('repo:pushTag', wrap(async (_, opts) => {
  ensureGit();
  const tag = opts && opts.tag;
  if (!tag) throw new Error('A tag name is required');
  const remote = await defaultRemoteName(opts && opts.remote);
  const args = ['push', '--porcelain', '--progress'];
  if (opts && opts.force) args.push('--force');
  args.push(remote, `refs/tags/${tag}`);
  try {
    const out = await runTransfer('push', 'push', { rev: 'refs/tags/' + tag, remote }, pg => pg.raw(args));
    const refs = parsePushPorcelain(out);
    const ref = refs[0] || null;
    return { remote, tag, result: ref ? ref.result : 'pushed', summary: ref ? ref.summary : '', refs };
  } catch (e) {
    // The remote already has this name pointing somewhere else. Say so plainly — the
    // renderer offers a force push from here, which is the only thing that can fix it.
    const msg = String(e && e.message || e);
    if (/already exists|cannot lock ref|stale info|non-fast-forward|rejected/i.test(msg)) {
      const conflict = new Error(
        `The remote "${remote}" already has a tag named "${tag}" pointing at a different commit.`);
      conflict.tagConflict = true;
      throw conflict;
    }
    throw e;
  }
}));

ipcMain.handle('repo:deleteRemoteTag', wrap(async (_, opts) => {
  const g = ensureGit();
  const tag = opts && opts.tag;
  if (!tag) throw new Error('A tag name is required');
  const remote = await defaultRemoteName(opts && opts.remote);

  // Check the remote actually has it first. Deleting a ref that isn't there only makes git
  // print "warning: deleting a non-existent ref" and exit 0, reporting "[deleted]" in the
  // porcelain output — so without this we would tell the user we deleted something that
  // was never there. Worth one extra round trip on a deliberate, destructive action.
  const existing = await g.raw(['ls-remote', '--tags', '--refs', remote, `refs/tags/${tag}`]);
  if (!String(existing || '').trim()) {
    const gone = new Error(`The remote "${remote}" has no tag named "${tag}".`);
    gone.tagMissing = true;
    throw gone;
  }

  const pg = makeProgressGit(currentRepoPath);
  try {
    const out = await pg.raw(['push', '--porcelain', remote, '--delete', `refs/tags/${tag}`]);
    const refs = parsePushPorcelain(out);
    return { remote, tag, result: refs[0] ? refs[0].result : 'deleted', refs };
  } finally {
    emitOpProgress({ active: false, done: true });
  }
}));

// A blob's raw bytes by object name (`<rev>:<path>`, or `:<path>` for the index). Like
// gitShowBinary below, a direct spawn: simple-git would decode the bytes as UTF-8.
function gitCatBlob(spec) {
  return new Promise((resolve, reject) => {
    const proc = require('child_process').spawn('git', ['cat-file', 'blob', spec], {
      cwd: currentRepoPath,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_LITERAL_PATHSPECS: '1' })
    });
    const chunks = [];
    let err = '';
    proc.stdout.on('data', d => chunks.push(d));
    proc.stderr.on('data', d => { err += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(err.trim() || `git cat-file exited ${code}`)));
  });
}

// Read a blob at a revision as raw bytes. simple-git decodes stdout as text, which
// mangles binary content, so this spawns git directly and collects Buffers.
function gitShowBinary(rev, filePath) {
  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const proc = spawn('git', ['show', `${rev}:${filePath}`], {
      cwd: currentRepoPath,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' })
    });
    const chunks = [];
    let err = '';
    proc.stdout.on('data', d => chunks.push(d));
    proc.stderr.on('data', d => { err += d.toString(); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(err.trim() || `git show exited ${code}`));
      resolve(Buffer.concat(chunks));
    });
  });
}

// ============================================
// COMMIT & TAG SIGNING (OpenPGP / SSH / X.509)
// ============================================
// Signing is entirely git's own machinery: we never hold a key or a passphrase. What this
// section does is (a) read and write the config keys that turn it on, (b) tell the user
// *before* they commit whether their setup actually works, and (c) verify signatures on
// demand.
//
// Two things shape the design:
//
// • Verification is NOT free. `%G?` runs the whole signature check — a gpg or ssh-keygen
//   process per commit — so it must never go into repo:graphLog, which asks for hundreds
//   of commits at once. The renderer verifies one commit at a time, when it is selected.
//
// • gpg can block forever. If the key has a passphrase and no graphical pinentry is
//   reachable, gpg sits waiting on a tty this process does not have. Every command here
//   runs through runSignCmd with a timeout for exactly that reason, and the error text
//   for it is rewritten into something a user can act on (see signingErrorHelp).

// Run a command to completion, capturing both streams. Never rejects: signing tools use
// exit codes as answers ("no such key", "bad signature"), and a throw would lose the
// stderr that says which. `timeout` kills the child — the pinentry deadlock above.
function runSignCmd(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const { execFile } = require('child_process');
    const child = execFile(cmd, args, {
      cwd: opts.cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', ...(opts.env || {}) },
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      timeout: opts.timeout || 25000
    }, (err, stdout, stderr) => {
      resolve({
        ok: !err,
        code: err && typeof err.code === 'number' ? err.code : (err ? 1 : 0),
        killed: !!(err && err.killed),
        stdout: stdout || '',
        stderr: stderr || '',
        message: err ? (err.message || String(err)) : ''
      });
    });
    if (opts.input !== undefined && child.stdin) {
      try { child.stdin.end(opts.input); } catch (e) { /* child already gone */ }
    }
  });
}

// Turn a raw signing failure into something the user can act on. These account for nearly
// every "it works in my terminal but not in the app" report: a GUI process has no
// controlling terminal, so a passphrase prompt that works in a shell has nowhere to appear.
function signingErrorHelp(text) {
  const t = String(text || '');
  if (/Inappropriate ioctl for device|No pinentry|pinentry.*(not found|failed)/i.test(t)) {
    return 'gpg could not ask for your passphrase. GitGood has no terminal to prompt in, so gpg needs a *graphical* pinentry.\n' +
      '• Windows: install Gpg4win (it ships pinentry-w32) and make sure gpg-agent is running.\n' +
      '• macOS: `brew install pinentry-mac`, then add `pinentry-program /opt/homebrew/bin/pinentry-mac` to ~/.gnupg/gpg-agent.conf.\n' +
      '• Linux: install pinentry-gtk2 or pinentry-qt.\n' +
      'Then run `gpgconf --kill gpg-agent` and try again.';
  }
  if (/secret key not available|No secret key|failed to sign the data/i.test(t)) {
    return 'git could not sign with that key. Check that user.signingkey names a key you hold the *secret* half of (`gpg --list-secret-keys`), and that gpg.format matches the key type.';
  }
  if (/timed out|ETIMEDOUT/i.test(t)) {
    return 'The signing command never finished. That usually means gpg is waiting on a passphrase prompt which never appeared — see the pinentry notes above.';
  }
  return '';
}

// Read one config scope as a flat map. Deliberately not ensureGit(): global config must be
// readable with no repository open, which is when most people set signing up.
async function signConfigScope(scope) {
  const out = {};
  const r = await runSignCmd('git', ['config', `--${scope}`, '--list'], {
    cwd: scope === 'local' ? currentRepoPath : undefined,
    timeout: 10000
  });
  // A missing config file exits 1 with no output — an empty map is the right answer.
  String(r.stdout || '').split('\n').filter(Boolean).forEach(line => {
    const eq = line.indexOf('=');
    if (eq > 0) out[line.slice(0, eq)] = line.slice(eq + 1);
  });
  return out;
}

const SIGN_TRUE = /^(true|yes|on|1)$/i;

// The secret keys gpg can actually sign with. --with-colons is the only stable gpg output
// format; the human-readable one changes between versions. A `sec` record starts a key and
// the `fpr`/`uid` records that follow belong to it until the next `sec`.
async function listGpgKeys() {
  const r = await runSignCmd('gpg', ['--list-secret-keys', '--with-colons', '--keyid-format=long'], { timeout: 15000 });
  if (!r.ok && !r.stdout) return [];
  const keys = [];
  let cur = null;
  for (const line of String(r.stdout || '').split('\n')) {
    const f = line.split(':');
    if (f[0] === 'sec') {
      cur = {
        keyId: f[4] || '',
        fingerprint: '',
        uid: '',
        created: f[5] ? Number(f[5]) * 1000 : null,
        expires: f[6] ? Number(f[6]) * 1000 : null,
        expired: f[1] === 'e',
        revoked: f[1] === 'r',
        // Capability field: an 's' means this key can sign. Encryption-only keys can't.
        canSign: /s/.test(f[11] || 's')
      };
      keys.push(cur);
    } else if (f[0] === 'fpr' && cur && !cur.fingerprint) {
      cur.fingerprint = f[9] || '';
    } else if (f[0] === 'uid' && cur && !cur.uid) {
      cur.uid = (f[9] || '').replace(/\\x3a/gi, ':');   // gpg escapes ':' in uids
    }
  }
  return keys.filter(k => k.canSign && !k.revoked);
}

// Public keys in ~/.ssh that could be used for SSH signing. git wants the *public* key path
// in user.signingkey; the private half has to sit beside it or be loaded in an agent, so
// `hasPrivate` is reported rather than filtered on — agent-only keys are legitimate.
function listSshSigningKeys() {
  const dir = path.join(os.homedir(), '.ssh');
  const out = [];
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.pub')) continue;
      const pub = path.join(dir, name);
      let content = '';
      try { content = fs.readFileSync(pub, 'utf8').trim(); } catch (e) { continue; }
      const parts = content.split(/\s+/);
      const type = parts[0] || '';
      if (!/^(ssh-|sk-|ecdsa-)/.test(type)) continue;
      out.push({
        path: pub,
        type,
        comment: parts.slice(2).join(' '),
        hasPrivate: fs.existsSync(pub.slice(0, -4))
      });
    }
  } catch (e) { /* no ~/.ssh at all */ }
  return out;
}

// Everything the Signing settings panel needs, in one round trip.
ipcMain.handle('signing:status', wrap(async () => {
  const [globalCfg, localCfg] = await Promise.all([
    signConfigScope('global'),
    currentRepoPath ? signConfigScope('local') : Promise.resolve({})
  ]);
  const effective = { ...globalCfg, ...localCfg };

  const format = (effective['gpg.format'] || 'openpgp').toLowerCase();
  const [gpgVer, sshHelp, gitVer] = await Promise.all([
    runSignCmd('gpg', ['--version'], { timeout: 10000 }),
    runSignCmd('ssh-keygen', ['-Y', 'sign'], { timeout: 10000 }),
    runSignCmd('git', ['--version'], { timeout: 10000 })
  ]);
  // ssh-keygen has no --version and no help flag: `-Y sign` with no arguments exits
  // non-zero but prints a usage line naming -Y on any build that supports signing, which
  // is exactly the capability being probed.
  const sshSigns = /-Y\s|namespace/i.test(sshHelp.stderr + sshHelp.stdout);

  // git lowercases config keys on read, but a hand-edited file may hold either casing.
  const allowedPath = effective['gpg.ssh.allowedsignersfile'] || effective['gpg.ssh.allowedSignersFile'] || '';
  const expandedAllowed = allowedPath ? allowedPath.replace(/^~(?=[\\/])/, os.homedir()) : '';
  let allowedEntries = 0;
  if (expandedAllowed && fs.existsSync(expandedAllowed)) {
    try {
      allowedEntries = fs.readFileSync(expandedAllowed, 'utf8')
        .split('\n').filter(l => l.trim() && !l.trim().startsWith('#')).length;
    } catch (e) { /* unreadable — report 0 rather than failing the whole panel */ }
  }

  return {
    hasRepo: !!currentRepoPath,
    effective: {
      commitSign: SIGN_TRUE.test(effective['commit.gpgsign'] || ''),
      tagSign: SIGN_TRUE.test(effective['tag.gpgsign'] || ''),
      format,
      key: effective['user.signingkey'] || '',
      program: effective['gpg.program'] || effective['gpg.' + format + '.program'] || '',
      email: effective['user.email'] || ''
    },
    // Which scope each value came from, so the panel can say what it is about to override.
    scopes: {
      global: {
        commitSign: globalCfg['commit.gpgsign'], tagSign: globalCfg['tag.gpgsign'],
        format: globalCfg['gpg.format'], key: globalCfg['user.signingkey']
      },
      local: {
        commitSign: localCfg['commit.gpgsign'], tagSign: localCfg['tag.gpgsign'],
        format: localCfg['gpg.format'], key: localCfg['user.signingkey']
      }
    },
    gpg: {
      available: gpgVer.ok,
      version: (gpgVer.stdout || '').split('\n')[0] || '',
      keys: gpgVer.ok ? await listGpgKeys() : []
    },
    ssh: {
      available: sshSigns,
      keys: listSshSigningKeys(),
      allowedSignersFile: allowedPath,
      allowedSignersExists: !!(expandedAllowed && fs.existsSync(expandedAllowed)),
      allowedSignersEntries: allowedEntries,
      defaultAllowedSignersPath: path.join(os.homedir(), '.ssh', 'allowed_signers')
    },
    gitVersion: (gitVer.stdout || '').trim()
  };
}));

// Write the signing config. Every field is optional: `undefined` leaves the key alone,
// `null` or '' unsets it in that scope (which is how you fall back to global).
ipcMain.handle('signing:configure', wrap(async (_, opts) => {
  const o = opts || {};
  const scope = o.scope === 'local' ? 'local' : 'global';
  if (scope === 'local' && !currentRepoPath) throw new Error('No repository is open — cannot write local config');

  const writes = [];
  const add = (key, value) => { if (value !== undefined) writes.push({ key, value }); };
  if (o.commitSign !== undefined) add('commit.gpgsign', o.commitSign === null ? null : (o.commitSign ? 'true' : 'false'));
  if (o.tagSign !== undefined) add('tag.gpgsign', o.tagSign === null ? null : (o.tagSign ? 'true' : 'false'));
  add('gpg.format', o.format);
  add('user.signingkey', o.key);
  add('gpg.ssh.allowedSignersFile', o.allowedSignersFile);
  add('gpg.program', o.program);

  const failed = [];
  for (const w of writes) {
    const args = (w.value === null || w.value === '')
      ? ['config', '--' + scope, '--unset', w.key]
      : ['config', '--' + scope, w.key, String(w.value)];
    const r = await runSignCmd('git', args, { cwd: scope === 'local' ? currentRepoPath : undefined, timeout: 10000 });
    // --unset on a key that was never set exits 5. That is the state we asked for.
    if (!r.ok && r.code !== 5) failed.push(w.key + ' (' + (r.stderr || r.message || '').trim() + ')');
  }
  if (failed.length) throw new Error('Could not write: ' + failed.join('; '));
  return { scope, wrote: writes.map(w => w.key) };
}));

// Prove the setup works *before* the user stakes a commit on it. `commit-tree` performs a
// real signature over a real object using the repo's own config, but writes a dangling
// object and touches no ref, no index and no working tree — nothing to undo afterwards.
ipcMain.handle('signing:test', wrap(async () => {
  const cwd = currentRepoPath;
  if (!cwd) throw new Error('Open a repository first — signing config is read from it.');

  // The empty tree, computed rather than hardcoded: its hash differs in a SHA-256 repo.
  const empty = await runSignCmd('git', ['hash-object', '-t', 'tree', '--stdin'], { cwd, input: '', timeout: 10000 });
  const tree = String(empty.stdout || '').trim();
  if (!tree) throw new Error('Could not create a test object: ' + (empty.stderr || empty.message));

  const r = await runSignCmd('git', ['commit-tree', '-S', '-m', 'GitGood signing test', tree], { cwd, timeout: 40000 });
  if (r.ok) {
    const hash = String(r.stdout || '').trim();
    // Read back what git makes of its own signature: signing can succeed while verifying
    // comes back "cannot check" (no public key locally), and that distinction matters.
    const F = '\x1f';
    const v = await runSignCmd('git', ['log', '-1', '--format=%G?' + F + '%GS' + F + '%GK', hash], { cwd, timeout: 25000 });
    const [status, signer, keyId] = String(v.stdout || '').trim().split(F);
    return { ok: true, hash, status: status || '?', signer: signer || '', keyId: keyId || '' };
  }
  const raw = (r.stderr || r.message || '').trim();
  return { ok: false, error: raw || 'Signing failed', help: signingErrorHelp(raw + (r.killed ? ' timed out' : '')) };
}));

// git's own single-letter verdicts (%G?), mapped once here so the renderer never has to
// know them. Order of severity matters to the UI: bad > warn > unknown > none > good.
const SIG_STATUS = {
  G: { level: 'good',    label: 'Good signature' },
  U: { level: 'warn',    label: 'Good signature, untrusted key' },
  X: { level: 'warn',    label: 'Good signature, now expired' },
  Y: { level: 'warn',    label: 'Good signature by an expired key' },
  R: { level: 'bad',     label: 'Good signature by a REVOKED key' },
  B: { level: 'bad',     label: 'BAD signature' },
  E: { level: 'unknown', label: 'Signature cannot be checked (key not available)' },
  N: { level: 'none',    label: 'Not signed' }
};

ipcMain.handle('repo:verifyCommit', wrap(async (_, opts) => {
  const cwd = currentRepoPath;
  if (!cwd) throw new Error('No repository opened.');
  const hash = opts && opts.hash;
  if (!hash) throw new Error('A commit hash is required');
  const F = '\x1f';
  // %GT (trust level) is deliberately absent: older git prints the placeholder back
  // verbatim instead of expanding it, and nothing in the UI uses it.
  const r = await runSignCmd('git',
    ['log', '-1', '--format=%G?' + F + '%GS' + F + '%GK' + F + '%GF', hash],
    { cwd, timeout: 30000 });
  if (!r.ok && !r.stdout) throw new Error((r.stderr || r.message || 'git log failed').trim());
  const [code, signer, keyId, fingerprint] = String(r.stdout || '').trim().split(F);
  const meta = SIG_STATUS[code] || SIG_STATUS.N;
  return {
    hash,
    code: code || 'N',
    level: meta.level,
    label: meta.label,
    signer: signer || '',
    keyId: keyId || '',
    fingerprint: fingerprint || ''
  };
}));

// Append an SSH public key to the allowed_signers file, creating it — and pointing git at
// it — if needed. Without this file every SSH signature verifies as "cannot check": the
// file *is* the trust store for SSH signing, and nothing creates it for you.
ipcMain.handle('signing:addAllowedSigner', wrap(async (_, opts) => {
  const o = opts || {};
  const identity = String(o.identity || '').trim();
  if (!identity) throw new Error('An identity (usually your commit email) is required');

  let keyLine = String(o.publicKey || '').trim();
  if (!keyLine && o.publicKeyPath) keyLine = fs.readFileSync(o.publicKeyPath, 'utf8').trim();
  if (!/^(ssh-|sk-|ecdsa-)/.test(keyLine)) throw new Error('That does not look like an SSH public key');
  // The trailing comment is free-form noise here; the type + blob are what identify a key.
  const [type, blob] = keyLine.split(/\s+/);

  let file = String(o.file || '').trim();
  if (!file) {
    const cfg = await signConfigScope('global');
    file = cfg['gpg.ssh.allowedsignersfile'] || path.join(os.homedir(), '.ssh', 'allowed_signers');
  }
  const expanded = file.replace(/^~(?=[\\/])/, os.homedir());
  fs.mkdirSync(path.dirname(expanded), { recursive: true });

  const existing = fs.existsSync(expanded) ? fs.readFileSync(expanded, 'utf8') : '';
  if (blob && existing.includes(blob)) return { file: expanded, added: false, reason: 'That key is already listed.' };

  const entry = identity + ' namespaces="git" ' + type + ' ' + blob;
  fs.writeFileSync(expanded, existing + (existing && !existing.endsWith('\n') ? '\n' : '') + entry + '\n');

  // Point git at the file if nothing has yet. git wants a real path, not a ~ path.
  const cfg = await signConfigScope('global');
  if (!cfg['gpg.ssh.allowedsignersfile']) {
    await runSignCmd('git', ['config', '--global', 'gpg.ssh.allowedSignersFile', expanded], { timeout: 10000 });
  }
  return { file: expanded, added: true };
}));

// ============================================
// WORKTREES
// ============================================
// A linked worktree is a second checkout of the same repository: its own working tree and
// HEAD, sharing one object store and one set of refs. That sharing is the whole point and
// also the whole hazard — a branch can only be checked out in one worktree at a time, which
// is why `git worktree add` refuses branches that are already out somewhere else.
//
// GitGood treats every worktree as an ordinary repository (repo:open works on one: its
// `.git` is a *file* pointing into the parent's .git/worktrees/<name>, and fs.existsSync
// is true for a file just as for a directory). So "open" here is just repo:open.

// `git worktree list --porcelain` emits a blank-line-separated record per worktree:
//   worktree /path/to/tree
//   HEAD deadbeef…
//   branch refs/heads/main        (absent when detached, replaced by a bare `detached` line)
//   locked <reason>               (only when locked; reason may be empty)
//   prunable <reason>             (only when the tree is gone from disk)
// The porcelain form is used rather than the human one because paths with spaces make the
// default output ambiguous.
// parseWorktreeList lives in ./lib/worktree-list.js.

ipcMain.handle('worktree:list', wrap(async () => {
  const g = ensureGit();
  const raw = await g.raw(['worktree', 'list', '--porcelain']);
  const trees = parseWorktreeList(raw);

  // Which one are we looking at? Comparing resolved paths, because currentRepoPath came
  // from a file dialog (`D:\repo`) while git reports its own normalised form.
  const norm = (p) => {
    try { return fs.realpathSync.native(p).replace(/[\\/]+$/, '').toLowerCase(); }
    catch (e) { return path.resolve(p).replace(/[\\/]+$/, '').toLowerCase(); }
  };
  const here = currentRepoPath ? norm(currentRepoPath) : '';
  // The first record is always the main worktree; the rest are linked.
  trees.forEach((t, i) => {
    t.main = i === 0;
    t.current = !!here && norm(t.path) === here;
    t.name = path.basename(t.path);
    t.exists = fs.existsSync(t.path);
  });
  return trees;
}));

ipcMain.handle('worktree:add', wrap(async (_, opts) => {
  const g = ensureGit();
  const o = opts || {};
  const target = String(o.path || '').trim();
  if (!target) throw new Error('A folder for the new worktree is required');
  if (fs.existsSync(target) && fs.readdirSync(target).length) {
    throw new Error(`"${target}" already exists and is not empty. git worktree add needs a new or empty folder.`);
  }

  const args = ['worktree', 'add'];
  if (o.newBranch) {
    // -B rather than -b so re-creating a worktree for a branch name that already exists
    // is not a hard error; the caller has already confirmed the intent.
    args.push(o.force ? '-B' : '-b', o.newBranch);
  } else if (o.detach) {
    args.push('--detach');
  }
  if (o.noCheckout) args.push('--no-checkout');
  args.push(target);
  // The commit-ish to base it on: a branch name, a tag, a hash, or nothing (HEAD).
  if (o.ref) args.push(o.ref);

  try {
    const out = await g.raw(args);
    return { path: target, output: String(out || '').trim() };
  } catch (e) {
    const msg = String((e && e.message) || e);
    // The single most common failure, and git's own wording buries the fix.
    if (/already (checked out|used by worktree)/i.test(msg)) {
      throw new Error(
        `That branch is already checked out in another worktree. A branch can only be out in one place at a time — ` +
        `either switch to that worktree, or create the new one on a new branch.\n\nOriginal error: ${msg}`);
    }
    throw e;
  }
}));

ipcMain.handle('worktree:remove', wrap(async (_, opts) => {
  const g = ensureGit();
  const o = opts || {};
  const target = String(o.path || '').trim();
  if (!target) throw new Error('Which worktree?');
  // Refusing here rather than letting git do it: removing the tree you are looking at
  // would leave the app pointed at a deleted folder.
  if (currentRepoPath && path.resolve(target) === path.resolve(currentRepoPath)) {
    throw new Error('That is the worktree GitGood currently has open. Switch to another one first.');
  }
  const args = ['worktree', 'remove'];
  if (o.force) args.push('--force');
  args.push(target);
  try {
    await g.raw(args);
    return { removed: target };
  } catch (e) {
    const msg = String((e && e.message) || e);
    if (/contains modified or untracked files/i.test(msg)) {
      const err = new Error(`"${path.basename(target)}" has uncommitted changes or untracked files. Removing it deletes them.`);
      err.needsForce = true;
      throw err;
    }
    throw e;
  }
}));

ipcMain.handle('worktree:lock', wrap(async (_, opts) => {
  const g = ensureGit();
  const o = opts || {};
  if (!o.path) throw new Error('Which worktree?');
  // Locking marks a worktree as "do not prune" — for trees on removable drives or network
  // shares, which look deleted (and so prunable) whenever the volume is not mounted.
  const args = ['worktree', o.unlock ? 'unlock' : 'lock'];
  if (!o.unlock && o.reason) args.push('--reason', o.reason);
  args.push(o.path);
  await g.raw(args);
  return { path: o.path, locked: !o.unlock };
}));

ipcMain.handle('worktree:prune', wrap(async () => {
  const g = ensureGit();
  // --dry-run first so the caller can report what it is about to do; the administrative
  // files being pruned are all that is left of worktrees whose folders are already gone.
  const preview = await g.raw(['worktree', 'prune', '--dry-run', '-v']);
  const out = await g.raw(['worktree', 'prune', '-v']);
  const lines = String(preview || out || '').split('\n').map(s => s.trim()).filter(Boolean);
  return { pruned: lines.length, detail: lines };
}));

// ============================================
// FORGE INTEGRATION (GitHub & GitLab)
// ============================================
// Everything here talks to a *hosting* API — pull/merge requests, issues, CI — which is the
// one part of this app that is not git. Three rules keep that contained:
//
// • The token never reaches the renderer. It is stored encrypted (Electron safeStorage,
//   which is the OS keychain/DPAPI) under a top-level settings key that getAppSettings does
//   not expose, and only ever leaves this file inside an Authorization header.
// • Which forge you are on is derived from the remote URL, not configured. A host that is
//   neither github.com nor obviously GitLab can be pinned per host (forgeHosts) — that is
//   the only manual step, and only for self-hosted installs.
// • Every response is normalised before it crosses IPC. GitHub's "pull request" and
//   GitLab's "merge request" differ in name, shape and vocabulary; the renderer sees one
//   shape and one word.

const https = require('https');
const { URL } = require('url');

// ---- token storage -------------------------------------------------------------------

// safeStorage is unavailable on a Linux box with no keyring. Falling back to plaintext
// would quietly downgrade a credential the user believes is protected, so instead the
// token is refused and the failure is explained.
function forgeStorageAvailable() {
  try {
    const { safeStorage } = require('electron');
    return !!(safeStorage && safeStorage.isEncryptionAvailable());
  } catch (e) { return false; }
}

function loadForgeTokens() {
  const all = loadSettings();
  return all.forgeTokens || {};
}

function saveForgeToken(host, token) {
  const { safeStorage } = require('electron');
  const all = loadSettings();
  all.forgeTokens = all.forgeTokens || {};
  all.forgeTokens[host] = { enc: safeStorage.encryptString(token).toString('base64') };
  saveSettings(all);
}

function readForgeToken(host) {
  const rec = loadForgeTokens()[host];
  if (!rec || !rec.enc) return '';
  try {
    const { safeStorage } = require('electron');
    return safeStorage.decryptString(Buffer.from(rec.enc, 'base64'));
  } catch (e) {
    // Encrypted on another machine, or the OS key changed. Treat as absent — the user is
    // told to re-enter it rather than being shown a decryption stack trace.
    return '';
  }
}

// ---- remote parsing ------------------------------------------------------------------

// Pull { host, path } out of any of the URL shapes git accepts. scp-like syntax
// (git@host:owner/repo) is not a URL, which is why this is hand-parsed.
function parseRemoteUrl(url) {
  if (!url) return null;
  let u = String(url).trim().replace(/\.git\/?$/, '');
  const scp = /^([^@/]+@)?([^:/]+):(?!\/)(.+)$/.exec(u);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    return { host: scp[2].toLowerCase(), path: scp[3].replace(/^\/+/, '') };
  }
  try {
    const parsed = new URL(u);
    return { host: parsed.hostname.toLowerCase(), path: parsed.pathname.replace(/^\/+/, '') };
  } catch (e) { return null; }
}

// github.com and gitlab.com identify themselves; anything else is a self-hosted install
// that can be pinned in settings. Guessing from the hostname beyond "it says gitlab" would
// be wrong often enough to be worse than asking.
function providerForHost(host) {
  const all = loadSettings();
  const pinned = (all.forgeHosts || {})[host];
  if (pinned) return pinned;
  if (host === 'github.com' || host === 'www.github.com') return 'github';
  if (host === 'gitlab.com') return 'gitlab';
  if (/(^|\.)gitlab\./.test(host) || /^gitlab\./.test(host)) return 'gitlab';
  if (/(^|\.)github\./.test(host)) return 'github';
  return '';
}

function apiBaseFor(provider, host) {
  if (provider === 'github') {
    return host === 'github.com' || host === 'www.github.com'
      ? 'https://api.github.com'
      : `https://${host}/api/v3`;          // GitHub Enterprise Server
  }
  if (provider === 'gitlab') return `https://${host}/api/v4`;
  return '';
}

// The repository this window is pointed at, as the forge understands it.
async function forgeRepoContext(remoteName) {
  if (!currentRepoPath) throw new Error('No repository opened.');
  const g = ensureGit();
  const remotes = await g.getRemotes(true);
  if (!remotes.length) throw new Error('This repository has no remotes, so there is no forge to talk to.');
  const chosen = (remoteName && remotes.find(r => r.name === remoteName))
    || remotes.find(r => r.name === 'origin')
    || remotes[0];
  const url = (chosen.refs && (chosen.refs.fetch || chosen.refs.push)) || '';
  const parsed = parseRemoteUrl(url);
  if (!parsed) throw new Error(`Could not read the remote URL: ${url}`);

  const provider = providerForHost(parsed.host);
  const owner = parsed.path.split('/')[0] || '';
  // GitLab groups nest, so everything after the host is the project path; GitHub is always
  // exactly owner/repo.
  const repo = provider === 'gitlab' ? parsed.path : parsed.path.split('/').slice(1).join('/');
  return {
    remote: chosen.name,
    url,
    host: parsed.host,
    provider,
    owner,
    repo,
    projectPath: parsed.path,
    apiBase: apiBaseFor(provider, parsed.host),
    webUrl: `https://${parsed.host}/${parsed.path}`
  };
}

// ---- HTTP ----------------------------------------------------------------------------

function forgeHttp(ctx, u, method, headers, payload) {
  return new Promise((resolve, reject) => {
    const req = https.request({
      hostname: u.hostname,
      port: u.port || 443,
      path: u.pathname + u.search,
      method,
      headers,
      timeout: 20000
    }, (res) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = text ? JSON.parse(text) : null; } catch (e) { /* not JSON — keep text */ }
        resolve({ status: res.statusCode, headers: res.headers, json, text });
      });
    });
    req.on('timeout', () => { req.destroy(new Error(`${ctx.host} did not respond within 20s`)); });
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

// Two hosts are the same forge if they differ only by a leading "www." — that is the one
// canonicalisation both gitlab.com and github.com actually perform, and treating it as a
// different host would mean dropping the token on every request.
function sameForgeHost(a, b) {
  const strip = h => String(h || '').toLowerCase().replace(/^www\./, '');
  return strip(a) === strip(b);
}

const FORGE_MAX_REDIRECTS = 5;

// Node's HTTP client does not follow redirects, and a forge API redirects in several
// situations the user cannot see coming: a repository or group that was renamed (both
// forges keep the old path alive as a redirect), a host that canonicalises itself, or a
// reverse proxy in front of a self-hosted install. Without this, every one of those reaches
// the user as a bare "returned 301" with nothing to act on.
//
// Two rules, both about the token. It only ever goes to the host GitGood itself addressed —
// a redirect is an easy way to ask a client to hand its credential to somebody else — so a
// redirect that leaves that host stops here and says so instead. And only GET, plus the
// method-preserving redirects (307/308), are followed: replaying a POST as a GET is how a
// comment or a merge silently turns into a no-op that reports success.
//
// "The host GitGood addressed" is the API host, not the remote's. On github.com those are
// different names — the repository is at github.com and its API is at api.github.com — so
// comparing against ctx.host would drop the Authorization header on every GitHub request
// and every one of them would come back 401.
async function forgeRequest(ctx, method, urlPath, body) {
  urlPath = glMovedRewrite(ctx, urlPath);
  const res = await forgeRequestRaw(ctx, method, urlPath, body);
  if (ctx.provider === 'gitlab' && method !== 'GET' && res.status === 405
      && /moved objects/i.test(res.text || '') && glOwnProjectPath(ctx, urlPath) !== null) {
    // The 405 means nothing was performed, so retrying under the project's id is safe.
    const id = await glResolveMoved(ctx);
    if (id) return forgeRequestRaw(ctx, method, glMovedRewrite(ctx, urlPath), body);
  }
  return res;
}

// A renamed or transferred GitLab project keeps its old path alive for reads only: a GET
// under the old path is a 301 to the new one (followed below), but every write is refused
// with "405 Non GET methods are not allowed for moved objects" — so with a remote URL that
// still names the old path, the lists load and every comment, edit or close fails. The
// numeric project id survives a move, and every API route accepts it in place of the path,
// so once a move is detected the old path is swapped for the id. Keyed by host + the path
// the remote names; seeded by forge:info's project read, or on the first 405.
const glMovedProjects = new Map();

function glMovedKey(ctx) { return ctx.host + '\n' + ctx.projectPath; }

// The rest of urlPath after "/projects/<this repository's encoded path>", or null when
// urlPath addresses something else (another project, /user, an absolute paging link).
function glOwnProjectPath(ctx, urlPath) {
  if (!ctx.projectPath || urlPath.startsWith('http')) return null;
  const prefix = '/projects/' + encodeURIComponent(ctx.projectPath);
  if (!urlPath.startsWith(prefix)) return null;
  const rest = urlPath.slice(prefix.length);
  return rest === '' || rest[0] === '/' || rest[0] === '?' ? rest : null;
}

function glMovedRewrite(ctx, urlPath) {
  if (ctx.provider !== 'gitlab') return urlPath;
  const id = glMovedProjects.get(glMovedKey(ctx));
  if (!id) return urlPath;
  const rest = glOwnProjectPath(ctx, urlPath);
  return rest === null ? urlPath : `/projects/${id}${rest}`;
}

// Read the project through its old path (the GET follows GitLab's redirect) and remember
// its id if it has really moved.
async function glResolveMoved(ctx) {
  try {
    const r = await forgeRequestRaw(ctx, 'GET', '/projects/' + encodeURIComponent(ctx.projectPath));
    if (r.status >= 200 && r.status < 300 && r.json) glNoteProject(ctx, r.json);
  } catch (e) { /* fall through: the caller reports the original 405 */ }
  return glMovedProjects.get(glMovedKey(ctx)) || null;
}

function glNoteProject(ctx, p) {
  if (!p || typeof p.id !== 'number' || !p.path_with_namespace) return;
  if (String(p.path_with_namespace).toLowerCase() !== String(ctx.projectPath).toLowerCase()) {
    glMovedProjects.set(glMovedKey(ctx), p.id);
  }
}

async function forgeRequestRaw(ctx, method, urlPath, body) {
  const token = readForgeToken(ctx.host);
  const payload = body ? Buffer.from(JSON.stringify(body)) : null;
  let url = urlPath.startsWith('http') ? urlPath : ctx.apiBase + urlPath;
  const apiHost = new URL(url).hostname;

  for (let hop = 0; ; hop++) {
    const u = new URL(url);
    const headers = {
      'User-Agent': 'GitGood',
      'Accept': ctx.provider === 'github' ? 'application/vnd.github+json' : 'application/json'
    };
    if (payload) {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = payload.length;
    }
    if (token && sameForgeHost(u.hostname, apiHost)) {
      if (ctx.provider === 'gitlab') headers['PRIVATE-TOKEN'] = token;
      else headers['Authorization'] = 'Bearer ' + token;
    }

    const res = await forgeHttp(ctx, u, method, headers, payload);
    if (res.status < 300 || res.status >= 400) return res;

    const loc = res.headers && res.headers.location;
    if (!loc) return res;                       // no Location — forgeCheck explains the 3xx
    if (hop >= FORGE_MAX_REDIRECTS) {
      throw new Error(`${ctx.host} redirected more than ${FORGE_MAX_REDIRECTS} times — the API address in the remote URL is probably not where the API lives.`);
    }

    let next;
    try { next = new URL(loc, url); }
    catch (e) { throw new Error(`${ctx.host} answered ${res.status} with a redirect GitGood could not read: ${loc}`); }

    if (next.protocol !== 'https:') {
      throw new Error(`${ctx.host} redirected the API to ${next.protocol}//${next.host}. GitGood will not follow a forge redirect off HTTPS, because the token travels with it.`);
    }
    // Compared against where this started, not against the previous hop: hop-by-hop would
    // let a chain of same-looking steps walk the token off the API host one name at a time.
    if (!sameForgeHost(next.hostname, apiHost)) {
      throw new Error(`${ctx.host} redirected the API to ${next.hostname}. GitGood does not send your token to a different host — point this repository's remote at ${next.hostname}, and add a token for it in Settings → Forge.`);
    }
    if (method !== 'GET' && res.status !== 307 && res.status !== 308) {
      throw new Error(`${ctx.host} answered ${res.status} and redirected ${method} ${u.pathname} to ${next.pathname}. GitGood will not replay it as a GET, which is what that redirect asks for — the action was not performed.`);
    }
    url = next.href;
  }
}

// One place to turn an HTTP status into something worth showing a user. The distinction
// that matters most: 404 on a private repository means "your token cannot see it", which
// looks nothing like "not found" from the outside.
function forgeCheck(res, ctx, what) {
  if (res.status >= 200 && res.status < 300) return res.json;
  const apiMsg = (res.json && (res.json.message || res.json.error || res.json.error_description)) || '';
  if (res.status === 401) {
    throw new Error(`${ctx.host} rejected the token (401). It may be expired or revoked — add a new one in Settings → Forge.`);
  }
  if (res.status === 403) {
    const rl = res.headers && res.headers['x-ratelimit-remaining'];
    if (rl === '0') throw new Error(`${ctx.host} rate limit reached. It resets within the hour; adding a token raises the limit substantially.`);
    throw new Error(`${ctx.host} refused the request (403). The token is missing a scope — ${ctx.provider === 'github' ? '"repo" covers private repositories, pull requests and issues' : '"api" is the scope GitLab needs'}. ${apiMsg}`);
  }
  if (res.status === 404) {
    throw new Error(readForgeToken(ctx.host)
      ? `${what} not found on ${ctx.host}. If the repository is private, the token needs access to it.`
      : `${what} not found on ${ctx.host}. Private repositories need a token — add one in Settings → Forge.`);
  }
  if (res.status === 422 && res.json && res.json.errors) {
    throw new Error(apiMsg + ': ' + res.json.errors.map(e => e.message || `${e.field} ${e.code}`).join('; '));
  }
  // A 3xx that survived forgeRequest's redirect following had no Location to follow, so the
  // only useful thing left to say is where the API was being looked for. Almost always this
  // is a self-hosted install whose API is not at https://<remote host>/api/... — typically
  // one served under a path (https://host/gitlab/) or behind a proxy on another name.
  if (res.status >= 300 && res.status < 400) {
    throw new Error(`${ctx.host} redirected ${ctx.apiBase} (${res.status}) without saying where to. If this is a self-hosted ${ctx.provider === 'gitlab' ? 'GitLab' : 'GitHub'} that is not served at the root of ${ctx.host}, its API is not at ${ctx.apiBase} and GitGood cannot reach it from this remote URL.`);
  }
  throw new Error(`${ctx.host} returned ${res.status}${apiMsg ? ': ' + apiMsg : ''}`);
}

// ---- normalisation -------------------------------------------------------------------

function normalizeGithubPr(p) {
  return {
    kind: 'request',
    number: p.number,
    title: p.title,
    author: (p.user && p.user.login) || '',
    avatar: (p.user && p.user.avatar_url) || '',
    state: p.draft ? 'draft' : (p.state === 'closed' ? (p.merged_at ? 'merged' : 'closed') : 'open'),
    draft: !!p.draft,
    source: (p.head && p.head.ref) || '',
    target: (p.base && p.base.ref) || '',
    url: p.html_url,
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    comments: p.comments || 0,
    labels: forgeLabels(p.labels),
    // Both list endpoints carry the assignees, so a row can show who is on a request
    // without the extra round trip the detail view makes.
    assignees: forgeLogins(p.assignees),
    milestone: (p.milestone && p.milestone.title) || '',
    sha: (p.head && p.head.sha) || ''
  };
}

function normalizeGitlabMr(m, pal) {
  return {
    kind: 'request',
    number: m.iid,                        // iid is the per-project number shown in the UI
    title: m.title,
    author: (m.author && m.author.username) || '',
    avatar: (m.author && m.author.avatar_url) || '',
    state: m.draft || m.work_in_progress ? 'draft'
      : (m.state === 'merged' ? 'merged' : m.state === 'closed' ? 'closed' : 'open'),
    draft: !!(m.draft || m.work_in_progress),
    source: m.source_branch,
    target: m.target_branch,
    url: m.web_url,
    createdAt: m.created_at,
    updatedAt: m.updated_at,
    comments: m.user_notes_count || 0,
    labels: forgeLabels(m.labels, pal),
    assignees: forgeLogins(glAssignees(m)),
    milestone: (m.milestone && m.milestone.title) || '',
    sha: m.sha || ''
  };
}

// A label is a name, a background colour, and the ink that stays legible on it. GitHub
// embeds the colour in every label object and leaves the foreground to the reader; GitLab's
// list endpoints hand back bare strings and nothing else, so its colours arrive separately
// (glLabelPalette) and are merged in here. One shape either way, so the renderer never
// branches on provider.
//
// `ink` is only set when the forge stated it. Empty means "decide by luminance", which is
// what the renderer does — guessing is right for GitHub, and wrong to do when GitLab has
// already published its own answer.
function forgeLabels(raw, palette) {
  return (raw || []).map(l => {
    const name = typeof l === 'string' ? l : ((l && (l.name || l.title)) || '');
    const own = typeof l === 'string' ? '' : String((l && l.color) || '').replace(/^#/, '');
    const pal = (palette && palette.get(name)) || null;
    return {
      name,
      color: own || (pal ? pal.color : ''),
      ink: pal && pal.ink ? pal.ink : ''
    };
  }).filter(l => l.name);
}

// GitLab publishes label colours on one endpoint and nowhere else: every issue, merge
// request and board card names its labels as plain strings. So the project's palette is
// fetched once and looked up, rather than being read off the items themselves.
//
// Cached, because it is consulted on every list, detail and board render while a label's
// colour changes about as often as the project is renamed. A failure here is deliberately
// not an error the user sees — labels fall back to the app's own grey, which is exactly
// what every GitLab label looked like before this existed.
// The same fetch serves two callers with opposite needs, which is why the catalog and the
// palette are separate functions over one cache. The label *picker* must know why it is
// empty, so forgeLabelCatalog throws; the colours on a list must never turn a network
// hiccup into a failed render, so glLabelPalette swallows and hands back grey.
const forgeLabelCache = new Map();     // "host|project path" -> { at, data } | { at, failed, message }
const forgeMemberCache = new Map();    // same shape — who can be assigned
const forgeMilestoneCache = new Map(); // same shape — what can be milestoned
const FORGE_LABEL_TTL = 10 * 60 * 1000;
const FORGE_LABEL_FAIL_TTL = 60 * 1000;

// The three project catalogues (labels, members, milestones) are the same problem: a list
// that changes about as often as the project is renamed, consulted far more often than it
// changes, behind a rate-limited API. One cache shape serves all three — including the
// short-lived memory of a *failure*, without which a palette consulted on every render
// would re-attempt the same failing request each time.
async function forgeCachedCatalog(cache, ctx, fetch) {
  const key = `${ctx.host}|${ctx.projectPath}`;
  const hit = cache.get(key);
  if (hit && (Date.now() - hit.at) < (hit.failed ? FORGE_LABEL_FAIL_TTL : FORGE_LABEL_TTL)) {
    if (hit.failed) throw new Error(hit.message);
    return hit.data;
  }
  try {
    const data = await fetch(ctx);
    cache.set(key, { at: Date.now(), data });
    return data;
  } catch (e) {
    cache.set(key, { at: Date.now(), failed: true, message: e.message });
    throw e;
  }
}

async function forgeFetchLabels(ctx) {
  // include_ancestor_groups defaults to true on GitLab and that default is load-bearing: in
  // any organisation the interesting labels are defined on the parent group, not the project.
  const path = ctx.provider === 'github'
    ? `/repos/${ghRepo(ctx)}/labels?per_page=100`
    : `/projects/${glProject(ctx)}/labels?per_page=100&with_counts=false`;
  const res = await forgeRequest(ctx, 'GET', path);
  return (forgeCheck(res, ctx, 'Labels') || []).filter(l => l && l.name).map(l => ({
    name: l.name,
    color: String(l.color || '').replace(/^#/, ''),
    // GitLab works out the readable foreground itself and ships it alongside the background;
    // using its answer is what makes a label look here as it does there. GitHub sends no
    // such field, and forgeLabels leaves ink empty so luminance decides.
    ink: String(l.text_color || '').replace(/^#/, ''),
    description: l.description || ''
  }));
}

async function forgeLabelCatalog(ctx) {
  return forgeCachedCatalog(forgeLabelCache, ctx, forgeFetchLabels);
}

// Who this project will accept as an assignee. Not "everyone with an account": both forges
// refuse an assignee without access, so the picker offers the people who actually have it.
//
// GitHub answers with the repository's assignable users directly. GitLab has no such
// endpoint — /projects/:id/users is the members list, which is the same set for this
// purpose and, unlike /members, already includes people who inherit access from a parent
// group. In any organisation that inherited set is most of the team.
async function forgeFetchMembers(ctx) {
  const path = ctx.provider === 'github'
    ? `/repos/${ghRepo(ctx)}/assignees?per_page=100`
    : `/projects/${glProject(ctx)}/users?per_page=100`;
  const res = await forgeRequest(ctx, 'GET', path);
  return (forgeCheck(res, ctx, 'The list of people who can be assigned') || [])
    .filter(u => u && (u.login || u.username))
    .map(u => ({
      // The id is what GitLab writes with (it takes assignee_ids, never names); GitHub
      // writes logins and never needs it. Both are carried so one shape serves both.
      id: u.id,
      login: u.login || u.username,
      name: u.name || '',
      avatar: forgeAvatar(u)
    }));
}

async function forgeMemberCatalog(ctx) {
  return forgeCachedCatalog(forgeMemberCache, ctx, forgeFetchMembers);
}

// `id` is deliberately whatever that provider wants back when *setting* the milestone:
// GitHub takes the per-repository number, GitLab the global id — never its iid. Keeping the
// difference here means nothing downstream has to remember which is which.
async function forgeFetchMilestones(ctx) {
  const path = ctx.provider === 'github'
    ? `/repos/${ghRepo(ctx)}/milestones?state=all&per_page=100`
    // Ancestors again: in a group, the milestone everyone plans against belongs to the group.
    : `/projects/${glProject(ctx)}/milestones?per_page=100&include_ancestors=true`;
  const res = await forgeRequest(ctx, 'GET', path);
  return (forgeCheck(res, ctx, 'Milestones') || []).filter(m => m && m.title).map(m => ({
    id: ctx.provider === 'github' ? m.number : m.id,
    title: m.title,
    // GitLab calls an open milestone "active"; one word either way for the renderer.
    state: (m.state === 'closed') ? 'closed' : 'open',
    dueOn: (m.due_on || m.due_date || '').slice(0, 10),
    description: m.description || ''
  }));
}

async function forgeMilestoneCatalog(ctx) {
  return forgeCachedCatalog(forgeMilestoneCache, ctx, forgeFetchMilestones);
}

// GitLab publishes label colours on that endpoint and nowhere else: every issue, merge
// request and board card names its labels as plain strings. GitHub embeds the colour in
// every label object and needs none of this, so it is never fetched for GitHub.
async function glLabelPalette(ctx) {
  if (!ctx || ctx.provider !== 'gitlab') return null;
  let labels = [];
  try { labels = await forgeLabelCatalog(ctx); }
  catch (e) { /* offline, no token, or no permission — grey labels, no error */ }
  return new Map(labels.map(l => [l.name, { color: l.color, ink: l.ink }]));
}

// A token arriving or leaving changes what these endpoints will answer — a private project
// returns nothing at all without one — so everything cached for that host stops being the
// truth the moment either happens.
function forgeForgetLabels(host) {
  for (const cache of [forgeLabelCache, forgeMemberCache, forgeMilestoneCache]) {
    for (const key of cache.keys()) {
      if (key.slice(0, key.indexOf('|')) === host) cache.delete(key);
    }
  }
}

function forgeLogins(users) {
  return (users || []).map(u => (u && (u.login || u.username)) || '').filter(Boolean);
}

// The same people, with the parts a face needs. `assignees` stays a list of bare logins
// because everything that only lists names still reads it; this rides alongside for the
// places that draw an avatar.
function forgeUsers(users) {
  return (users || []).filter(u => u && (u.login || u.username)).map(u => ({
    id: u.id,
    login: u.login || u.username,
    name: u.name || '',
    avatar: forgeAvatar(u)
  }));
}

function forgeAvatar(u) {
  return (u && (u.avatar_url || u.avatarUrl)) || '';
}

function normalizeGithubIssue(i) {
  return {
    kind: 'issue',
    number: i.number,
    title: i.title,
    author: (i.user && i.user.login) || '',
    avatar: forgeAvatar(i.user),
    state: i.state === 'closed' ? 'closed' : 'open',
    url: i.html_url,
    body: i.body || '',
    createdAt: i.created_at,
    updatedAt: i.updated_at,
    closedAt: i.closed_at || '',
    comments: i.comments || 0,
    labels: forgeLabels(i.labels),
    assignees: forgeLogins(i.assignees),
    assigneeUsers: forgeUsers(i.assignees),
    milestone: (i.milestone && i.milestone.title) || '',
    // The *number*, which is what PATCHing a milestone takes — not the id GitHub also sends
    // on the same object, which that endpoint rejects.
    milestoneId: i.milestone && typeof i.milestone.number === 'number' ? i.milestone.number : null,
    locked: !!i.locked,
    lockReason: i.active_lock_reason || '',
    // "completed" or "not_planned" — the difference between a fixed issue and an abandoned
    // one, which GitHub draws with a different icon and nothing else records.
    stateReason: i.state_reason || ''
  };
}

function normalizeGitlabIssue(i, pal) {
  return {
    kind: 'issue',
    number: i.iid,
    title: i.title,
    author: (i.author && i.author.username) || '',
    avatar: forgeAvatar(i.author),
    state: i.state === 'opened' ? 'open' : i.state,
    url: i.web_url,
    body: i.description || '',
    createdAt: i.created_at,
    updatedAt: i.updated_at,
    closedAt: i.closed_at || '',
    comments: i.user_notes_count || 0,
    labels: forgeLabels(i.labels, pal),
    // A project without the multiple-assignees feature answers with a single `assignee` and
    // an empty `assignees`, so both are read and one list comes out.
    assignees: forgeLogins(glAssignees(i)),
    assigneeUsers: forgeUsers(glAssignees(i)),
    milestone: (i.milestone && i.milestone.title) || '',
    milestoneId: i.milestone && typeof i.milestone.id === 'number' ? i.milestone.id : null,
    dueDate: i.due_date || '',
    confidential: !!i.confidential,
    // Weight is a Premium field, and "null" is what both an unlicensed instance and an
    // unweighted issue look like. The *key* is the difference: GitLab omits it entirely
    // unless the plan has it, so its presence is the only honest way to know whether
    // offering the field would do anything.
    weight: typeof i.weight === 'number' ? i.weight : null,
    weightSupported: Object.prototype.hasOwnProperty.call(i, 'weight'),
    locked: !!i.discussion_locked,
    issueType: i.issue_type || '',
    timeEstimate: (i.time_stats && i.time_stats.time_estimate) || 0,
    timeSpent: (i.time_stats && i.time_stats.total_time_spent) || 0
  };
}

function glAssignees(i) {
  return i.assignees && i.assignees.length ? i.assignees : (i.assignee ? [i.assignee] : []);
}

// The list rows carry only what a row shows. The detail view needs the description, the
// review/merge state and the counts, which cost an extra round trip per request — so they
// are only fetched when a request is actually opened.
function normalizeGithubPrDetail(p) {
  return Object.assign(normalizeGithubPr(p), {
    kind: 'request',
    body: p.body || '',
    avatar: forgeAvatar(p.user),
    merged: !!p.merged,
    // GitHub computes mergeability in the background; null means "ask again shortly",
    // which is not the same as "cannot merge" and must not be shown as a conflict.
    mergeable: typeof p.mergeable === 'boolean' ? p.mergeable : null,
    mergeableState: p.mergeable_state || '',
    additions: p.additions || 0,
    deletions: p.deletions || 0,
    changedFiles: p.changed_files || 0,
    commitsCount: p.commits || 0,
    labels: forgeLabels(p.labels),
    assignees: forgeLogins(p.assignees),
    assigneeUsers: forgeUsers(p.assignees),
    reviewers: forgeLogins(p.requested_reviewers),
    reviewerUsers: forgeUsers(p.requested_reviewers),
    milestone: (p.milestone && p.milestone.title) || '',
    milestoneId: p.milestone && typeof p.milestone.number === 'number' ? p.milestone.number : null,
    locked: !!p.locked,
    lockReason: p.active_lock_reason || '',
    closedAt: p.closed_at || '',
    mergedAt: p.merged_at || '',
    // A fork's branch is not on this remote, so the "check it out" button has to fetch the
    // request ref rather than the branch name.
    isFork: !!(p.head && p.head.repo && p.base && p.base.repo &&
               p.head.repo.full_name !== p.base.repo.full_name),
    headLabel: (p.head && p.head.label) || ''
  });
}

function normalizeGitlabMrDetail(m, pal) {
  return Object.assign(normalizeGitlabMr(m, pal), {
    kind: 'request',
    body: m.description || '',
    avatar: forgeAvatar(m.author),
    merged: m.state === 'merged',
    // GitLab answers "can this merge" with a word. can_be_merged is the only yes; an
    // unchecked status is reported as unknown for the same reason as GitHub's null.
    mergeable: !m.merge_status || m.merge_status === 'unchecked' ? null : m.merge_status === 'can_be_merged',
    mergeableState: m.detailed_merge_status || m.merge_status || '',
    additions: 0,                 // GitLab only counts lines on the changes endpoint
    deletions: 0,
    changedFiles: parseInt(String(m.changes_count || '0'), 10) || 0,
    commitsCount: 0,
    labels: forgeLabels(m.labels, pal),
    assignees: forgeLogins(glAssignees(m)),
    assigneeUsers: forgeUsers(glAssignees(m)),
    reviewers: forgeLogins(m.reviewers),
    reviewerUsers: forgeUsers(m.reviewers),
    milestone: (m.milestone && m.milestone.title) || '',
    milestoneId: m.milestone && typeof m.milestone.id === 'number' ? m.milestone.id : null,
    locked: !!m.discussion_locked,
    closedAt: m.closed_at || '',
    mergedAt: m.merged_at || '',
    conflicts: !!m.has_conflicts,
    isFork: !!(m.source_project_id && m.target_project_id && m.source_project_id !== m.target_project_id),
    headLabel: m.source_branch || ''
  });
}

// ---- handlers ------------------------------------------------------------------------

ipcMain.handle('forge:info', wrap(async (_, opts) => {
  const ctx = await forgeRepoContext(opts && opts.remote);
  const hasToken = !!readForgeToken(ctx.host);
  const out = {
    remote: ctx.remote, host: ctx.host, provider: ctx.provider, owner: ctx.owner,
    repo: ctx.repo, projectPath: ctx.projectPath, webUrl: ctx.webUrl,
    hasToken, storageAvailable: forgeStorageAvailable(),
    user: null, defaultBranch: '', supported: !!ctx.provider
  };
  if (!ctx.provider || !hasToken) return out;

  // One call that proves the token works and one that gives us the default branch, which
  // the create-PR dialog needs as its base.
  try {
    const who = await forgeRequest(ctx, 'GET', ctx.provider === 'github' ? '/user' : '/user');
    if (who.status >= 200 && who.status < 300 && who.json) {
      out.user = { login: who.json.login || who.json.username || '', name: who.json.name || '' };
    } else if (who.status === 401) {
      out.tokenInvalid = true;
    }
  } catch (e) { out.offline = true; }

  try {
    const path = ctx.provider === 'github'
      ? `/repos/${ctx.owner}/${encodeURIComponent(ctx.repo)}`
      : `/projects/${encodeURIComponent(ctx.projectPath)}`;
    const r = await forgeRequest(ctx, 'GET', path);
    if (r.json) out.defaultBranch = r.json.default_branch || '';
    if (ctx.provider === 'gitlab' && r.status >= 200 && r.status < 300) {
      glNoteProject(ctx, r.json);
      if (glMovedProjects.has(glMovedKey(ctx))) out.movedTo = r.json.path_with_namespace;
    }
  } catch (e) { /* non-fatal: the dialog falls back to the local HEAD */ }

  return out;
}));

// forge:info without the network: is there a stored token for this repository's forge?
// The Changes tab asks this on every repository open to decide whether to show its
// "new issue" button, and the rate-limit rule (nothing reaches the forge until the Forge tab
// is opened) still holds. A stored token was validated when it was saved; one revoked since
// is caught by forge:info's 401, which the renderer feeds back to hide the button.
ipcMain.handle('forge:tokenStatus', wrap(async () => {
  let ctx;
  try { ctx = await forgeRepoContext(); } catch (e) { return { supported: false, hasToken: false }; }
  return { supported: !!ctx.provider, provider: ctx.provider, host: ctx.host, hasToken: !!(ctx.provider && readForgeToken(ctx.host)) };
}));

// Validate before storing: a token that does not work should fail here, in a dialog with a
// text field, rather than later inside an unrelated action.
ipcMain.handle('forge:setToken', wrap(async (_, opts) => {
  const o = opts || {};
  const host = String(o.host || '').trim().toLowerCase();
  const token = String(o.token || '').trim();
  if (!host) throw new Error('Which host is this token for?');
  if (!token) throw new Error('Paste a token');
  if (!forgeStorageAvailable()) {
    throw new Error('This system has no secure credential store available, so GitGood will not save the token. On Linux this usually means no keyring (gnome-keyring / kwallet) is running.');
  }

  let provider = o.provider || providerForHost(host);
  if (!provider) throw new Error('Tell GitGood whether this host is GitHub or GitLab first.');

  const ctx = { host, provider, apiBase: apiBaseFor(provider, host) };
  // readForgeToken is what forgeRequest consults, so stash it first and roll back on
  // failure — simpler than threading a candidate token through the request helper.
  const previous = loadForgeTokens()[host];
  saveForgeToken(host, token);
  forgeForgetLabels(host);
  try {
    const res = await forgeRequest(ctx, 'GET', '/user');
    if (res.status === 401 || res.status === 403) {
      throw new Error(`${host} rejected that token (${res.status}). Check it was copied whole, and that it has the ${provider === 'github' ? '"repo"' : '"api"'} scope.`);
    }
    if (res.status >= 400) throw new Error(`${host} returned ${res.status} when checking the token.`);
    const all = loadSettings();
    all.forgeHosts = all.forgeHosts || {};
    all.forgeHosts[host] = provider;
    saveSettings(all);
    const user = res.json || {};
    return { host, provider, user: { login: user.login || user.username || '', name: user.name || '' } };
  } catch (e) {
    const all = loadSettings();
    all.forgeTokens = all.forgeTokens || {};
    if (previous) all.forgeTokens[host] = previous; else delete all.forgeTokens[host];
    saveSettings(all);
    throw e;
  }
}));

ipcMain.handle('forge:clearToken', wrap(async (_, opts) => {
  const host = String((opts && opts.host) || '').trim().toLowerCase();
  const all = loadSettings();
  if (all.forgeTokens) delete all.forgeTokens[host];
  saveSettings(all);
  forgeForgetLabels(host);
  return { host, cleared: true };
}));

// ---- the lists: paging and filtering ---------------------------------------------------
//
// Both lists answer with a page plus what it takes to know the page is a page:
// `{ items, page, total, totalPages, hasMore, … }`. A bare array was the thing that made
// fifty of two hundred rows look like the whole list — the same failure the label chips
// already guard against with their "+N".

// FORGE_PAGE_SIZE / forgeLinkPage / forgePageInfo live in ./lib/forge-paging.js.

// Everything the filter controls can ask for. All of it optional — an empty filter is the
// unfiltered list, which still takes the plain list endpoints it always did.
//
// "mentioned" is deliberately not here: GitHub has it and GitLab's list endpoints do not,
// and a control that silently does nothing on one provider is worse than one that is absent.
function forgeFilterOf(o) {
  return {
    text: String(o.text || '').trim(),
    scope: ['assigned', 'created', 'review'].includes(o.scope) ? o.scope : '',
    label: String(o.label || '').trim(),
    milestone: String(o.milestone || '').trim()
  };
}

function forgeFilterActive(f) { return !!(f.text || f.scope || f.label || f.milestone); }

// GitHub's list endpoints filter unevenly: /issues takes assignee, creator, labels and
// milestone but has no text search, and /pulls takes none of them at all. The search API
// takes the lot for both kinds, so any active filter goes there — one path instead of four,
// and a total_count for free.
//
// The cost is worth naming: a pull request out of search carries no head/base, because
// GitHub's search index does not hold them. That is what `degraded` reports, so the row can
// drop its branch arrow rather than draw an empty one.
function ghSearchPath(ctx, kind, f, state, page, me) {
  const q = [`repo:${ctx.owner}/${ctx.repo}`, kind === 'issue' ? 'is:issue' : 'is:pr'];
  if (state === 'open') q.push('is:open');
  else if (state === 'closed') q.push('is:closed');
  if (f.scope === 'assigned') q.push(`assignee:${me}`);
  if (f.scope === 'created') q.push(`author:${me}`);
  if (f.scope === 'review') q.push(`review-requested:${me}`);
  // Quoted because both can contain spaces. Search matches a milestone by *title*, unlike
  // /issues which wants its number — another reason the two paths do not mix.
  if (f.label) q.push(`label:"${f.label}"`);
  if (f.milestone) q.push(`milestone:"${f.milestone}"`);
  if (f.text) q.push(f.text);
  return `/search/issues?q=${encodeURIComponent(q.join(' '))}` +
    `&per_page=${FORGE_PAGE_SIZE}&page=${page}&sort=updated&order=desc`;
}

// A pull request out of the search index is shaped like an issue, and the one field that
// difference loses visibly is merged_at — search puts it inside `pull_request` instead of
// at the top level, and without it every merged request in a filtered list would draw as
// "closed". The branches are simply not there to recover (see `degraded`).
function ghSearchPr(p) {
  const mergedAt = p.pull_request && p.pull_request.merged_at;
  return normalizeGithubPr(mergedAt && !p.merged_at ? Object.assign({}, p, { merged_at: mergedAt }) : p);
}

async function forgeList(o, kind) {
  const ctx = await forgeRepoContext(o.remote);
  if (!ctx.provider) throw new Error(`GitGood does not know whether ${ctx.host} is GitHub or GitLab. Set it in Settings → Forge.`);
  const f = forgeFilterOf(o);
  const active = forgeFilterActive(f);
  const page = Math.max(1, parseInt(o.page, 10) || 1);
  const want = o.state === 'all' ? 'all' : o.state === 'closed' ? 'closed' : 'open';
  const what = kind === 'issue' ? 'Issues' : ctx.provider === 'gitlab' ? 'Merge requests' : 'Pull requests';
  // The scope filters are all "…me", and only the renderer knows who that is — it already
  // holds forge:info's answer, so asking again here would be a request per keystroke.
  const me = String(o.me || '').trim();
  if (f.scope && !me) throw new Error(`GitGood does not know who you are on ${ctx.host} yet. Refresh the tab, or check the token in Settings → Forge.`);

  if (ctx.provider === 'github') {
    if (active) {
      const res = await forgeRequest(ctx, 'GET', ghSearchPath(ctx, kind, f, want, page, me));
      // Search has its own, far smaller budget than the rest of the API — about 30 a minute
      // against 5000 an hour — so forgeCheck's "resets within the hour" would be wrong here.
      if (res.status === 403 && (res.headers || {})['x-ratelimit-remaining'] === '0') {
        throw new Error(`${ctx.host} rate-limited the search. Searching has its own budget of roughly 30 a minute, separate from the rest of the API — it frees up within a minute.`);
      }
      const j = forgeCheck(res, ctx, what) || {};
      const items = (j.items || []).map(kind === 'issue' ? normalizeGithubIssue : ghSearchPr);
      return Object.assign({ items, filtered: true, degraded: kind !== 'issue' },
        forgePageInfo(res, (j.items || []).length, page,
          typeof j.total_count === 'number' ? j.total_count : undefined));
    }
    const path = kind === 'issue'
      ? `/repos/${ghRepo(ctx)}/issues?state=${want}&per_page=${FORGE_PAGE_SIZE}&page=${page}&sort=updated`
      : `/repos/${ghRepo(ctx)}/pulls?state=${want}&per_page=${FORGE_PAGE_SIZE}&page=${page}&sort=updated&direction=desc`;
    const res = await forgeRequest(ctx, 'GET', path);
    const raw = forgeCheck(res, ctx, what) || [];
    // GitHub returns pull requests from the issues endpoint too — they are issues under the
    // hood — and listing them twice in two panels is confusing, so drop them here. The page
    // info still counts the raw rows: dropping some does not mean the page was short.
    const items = kind === 'issue'
      ? raw.filter(i => !i.pull_request).map(normalizeGithubIssue)
      : raw.map(normalizeGithubPr);
    return Object.assign({ items, filtered: false, degraded: false },
      forgePageInfo(res, raw.length, page));
  }

  // GitLab needs none of that: one endpoint per kind, and every filter is a query parameter
  // it already understands.
  const state = want === 'all' ? 'all' : want === 'closed' ? 'closed' : 'opened';
  const qs = [`state=${state}`, `per_page=${FORGE_PAGE_SIZE}`, `page=${page}`, 'order_by=updated_at'];
  if (f.scope === 'assigned') qs.push(`assignee_username=${encodeURIComponent(me)}`);
  if (f.scope === 'created') qs.push(`author_username=${encodeURIComponent(me)}`);
  if (f.scope === 'review' && kind !== 'issue') qs.push(`reviewer_username=${encodeURIComponent(me)}`);
  if (f.label) qs.push(`labels=${encodeURIComponent(f.label)}`);
  if (f.milestone) qs.push(`milestone=${encodeURIComponent(f.milestone)}`);
  if (f.text) qs.push(`search=${encodeURIComponent(f.text)}`);

  const [res, pal] = await Promise.all([
    forgeRequest(ctx, 'GET', `/projects/${glProject(ctx)}/${kind === 'issue' ? 'issues' : 'merge_requests'}?${qs.join('&')}`),
    glLabelPalette(ctx)
  ]);
  const raw = forgeCheck(res, ctx, what) || [];
  const items = raw.map(x => kind === 'issue' ? normalizeGitlabIssue(x, pal) : normalizeGitlabMr(x, pal));
  return Object.assign({ items, filtered: active, degraded: false },
    forgePageInfo(res, raw.length, page));
}

ipcMain.handle('forge:pullRequests', wrap(async (_, opts) => forgeList(opts || {}, 'request')));
ipcMain.handle('forge:issues', wrap(async (_, opts) => forgeList(opts || {}, 'issue')));

ipcMain.handle('forge:createPullRequest', wrap(async (_, opts) => {
  const o = opts || {};
  const ctx = await forgeRepoContext(o.remote);
  if (!ctx.provider) throw new Error(`Unknown forge for ${ctx.host}.`);
  if (!readForgeToken(ctx.host)) throw new Error(`Add a ${ctx.host} token in Settings → Forge first — creating a request needs one.`);
  const title = String(o.title || '').trim();
  const head = String(o.head || '').trim();
  const base = String(o.base || '').trim();
  if (!title) throw new Error('A title is required');
  if (!head || !base) throw new Error('Both a source and a target branch are required');
  if (head === base) throw new Error('The source and target branches are the same');

  if (ctx.provider === 'github') {
    const res = await forgeRequest(ctx, 'POST', `/repos/${ctx.owner}/${encodeURIComponent(ctx.repo)}/pulls`, {
      title, head, base, body: o.body || '', draft: !!o.draft
    });
    // 422 here is nearly always "no commits between base and head" or "already exists" —
    // forgeCheck surfaces GitHub's own wording, which is accurate and specific.
    const pr = forgeCheck(res, ctx, 'Pull request');
    return normalizeGithubPr(pr);
  }
  const res = await forgeRequest(ctx, 'POST', `/projects/${encodeURIComponent(ctx.projectPath)}/merge_requests`, {
    // GitLab has no draft flag: a "Draft:" title prefix is the mechanism.
    title: o.draft && !/^draft:/i.test(title) ? 'Draft: ' + title : title,
    description: o.body || '',
    source_branch: head,
    target_branch: base,
    remove_source_branch: !!o.deleteBranch
  });
  return normalizeGitlabMr(forgeCheck(res, ctx, 'Merge request'), await glLabelPalette(ctx));
}));

// Issues are the one thing here with no git side at all — no branch to push first, nothing
// to check against the working tree. Title, body, labels, and the forge does the rest.
ipcMain.handle('forge:createIssue', wrap(async (_, opts) => {
  const o = opts || {};
  const ctx = await forgeCtxFor(o);
  if (!readForgeToken(ctx.host)) throw new Error(`Add a ${ctx.host} token in Settings → Forge first — opening an issue needs one.`);
  const title = String(o.title || '').trim();
  if (!title) throw new Error('A title is required');
  const labels = [...new Set((Array.isArray(o.labels) ? o.labels : [])
    .map(s => String(s == null ? '' : s).trim())
    .filter(Boolean))];

  // The same properties the editor sets, available at the moment the issue is opened —
  // assigning it afterwards is a second round trip and, more to the point, a second thing
  // to remember. Absent keys are simply not sent, so the old two-field call still works.
  const assignees = forgeNames(o.assignees);
  const milestone = (o.milestone === null || o.milestone === undefined || o.milestone === '')
    ? null : parseInt(o.milestone, 10);

  if (ctx.provider === 'github') {
    const payload = { title, body: o.body || '', labels };
    if (assignees.length) payload.assignees = assignees;
    if (milestone !== null) payload.milestone = milestone;
    const res = await forgeRequest(ctx, 'POST', `/repos/${ghRepo(ctx)}/issues`, payload);
    // A repository with the issue tracker switched off answers 410 Gone, which on its own
    // reads like the repository is missing rather than the feature being off.
    if (res.status === 410) {
      throw new Error(`Issues are turned off for this repository on ${ctx.host}. Enable them in the repository's settings first.`);
    }
    return normalizeGithubIssue(forgeCheck(res, ctx, 'Issue'));
  }

  const payload = {
    title,
    description: o.body || '',
    // Same comma-joined form the label picker uses; a comma is not legal in a GitLab label
    // name, so this can never be ambiguous.
    labels: labels.join(',')
  };
  if (assignees.length) payload.assignee_ids = await glUserIds(ctx, assignees);
  if (milestone !== null) payload.milestone_id = milestone;
  if (o.dueDate) payload.due_date = String(o.dueDate);
  if (o.confidential) payload.confidential = true;
  if (o.weight !== null && o.weight !== undefined && o.weight !== '') payload.weight = parseInt(o.weight, 10);
  if (o.issueType) payload.issue_type = String(o.issueType);

  const res = await forgeRequest(ctx, 'POST', `/projects/${glProject(ctx)}/issues`, payload);
  return normalizeGitlabIssue(forgeCheck(res, ctx, 'Issue'), await glLabelPalette(ctx));
}));

// CI state for one commit, normalised to a single verdict plus the runs behind it.
// GitHub splits this across two APIs — check-runs (Actions, most apps) and commit statuses
// (older integrations) — and a repository can use either or both, so both are read.
ipcMain.handle('forge:checks', wrap(async (_, opts) => {
  const o = opts || {};
  const sha = String(o.sha || '').trim();
  if (!sha) throw new Error('A commit hash is required');
  const ctx = await forgeRepoContext(o.remote);
  if (!ctx.provider) return { state: 'none', runs: [] };

  const runs = [];
  if (ctx.provider === 'github') {
    const base = `/repos/${ctx.owner}/${encodeURIComponent(ctx.repo)}/commits/${sha}`;
    const [checks, statuses] = await Promise.all([
      forgeRequest(ctx, 'GET', `${base}/check-runs?per_page=50`).catch(() => null),
      forgeRequest(ctx, 'GET', `${base}/status`).catch(() => null)
    ]);
    if (checks && checks.json && checks.json.check_runs) {
      for (const c of checks.json.check_runs) {
        runs.push({
          name: c.name,
          // A run that has not completed has no conclusion; report what it is doing instead.
          state: c.status !== 'completed' ? 'running' : ghConclusion(c.conclusion),
          url: c.html_url || c.details_url || '',
          detail: c.output && c.output.title ? c.output.title : (c.conclusion || c.status)
        });
      }
    }
    if (statuses && statuses.json && statuses.json.statuses) {
      for (const s of statuses.json.statuses) {
        runs.push({
          name: s.context,
          state: s.state === 'success' ? 'success' : s.state === 'pending' ? 'running' : 'failure',
          url: s.target_url || '',
          detail: s.description || s.state
        });
      }
    }
  } else {
    const res = await forgeRequest(ctx, 'GET',
      `/projects/${encodeURIComponent(ctx.projectPath)}/repository/commits/${sha}/statuses?per_page=50`).catch(() => null);
    if (res && Array.isArray(res.json)) {
      for (const s of res.json) {
        runs.push({
          name: s.name || s.stage || 'pipeline',
          state: s.status === 'success' ? 'success'
            : (s.status === 'running' || s.status === 'pending' || s.status === 'created') ? 'running'
            : s.status === 'skipped' || s.status === 'manual' ? 'neutral' : 'failure',
          url: s.target_url || '',
          detail: s.description || s.status
        });
      }
    }
  }

  // The summary verdict: any failure wins, then anything still running, then success.
  let state = 'none';
  if (runs.length) {
    if (runs.some(r => r.state === 'failure')) state = 'failure';
    else if (runs.some(r => r.state === 'running')) state = 'running';
    else if (runs.some(r => r.state === 'success')) state = 'success';
    else state = 'neutral';
  }
  return {
    state,
    sha,
    runs,
    counts: {
      success: runs.filter(r => r.state === 'success').length,
      failure: runs.filter(r => r.state === 'failure').length,
      running: runs.filter(r => r.state === 'running').length,
      total: runs.length
    }
  };
}));

function ghConclusion(c) {
  if (c === 'success') return 'success';
  if (c === 'neutral' || c === 'skipped') return 'neutral';
  if (c === 'cancelled' || c === 'timed_out' || c === 'failure' || c === 'action_required' || c === 'stale') return 'failure';
  return 'neutral';
}

// ============================================
// FORGE — READING A REQUEST OR ISSUE IN THE APP
// ============================================
// Everything below exists so that clicking a row opens the discussion *here* rather than
// handing the user to a browser. Same three rules as above: the token stays in main, the
// provider is derived, and every payload is normalised to one shape before it crosses IPC.
//
// The cost of that is one round trip per pane. The detail, the timeline, the commits and
// the files are four separate handlers rather than one fat one, because the renderer only
// asks for the pane you are actually looking at — a request with 200 changed files should
// not be downloaded to read a one-line comment.

function ghRepo(ctx) { return `${ctx.owner}/${encodeURIComponent(ctx.repo)}`; }
function glProject(ctx) { return encodeURIComponent(ctx.projectPath); }

// GitHub's issue endpoints serve pull requests too (a PR *is* an issue there), which is
// what makes one comment/close handler work for both kinds. GitLab keeps them apart.
function forgeResource(ctx, kind) {
  if (ctx.provider === 'github') return kind === 'issue' ? 'issues' : 'pulls';
  return kind === 'issue' ? 'issues' : 'merge_requests';
}

function forgeNumber(o) {
  const n = parseInt(o && o.number, 10);
  if (!n || n < 1) throw new Error('Which request or issue?');
  return n;
}

async function forgeCtxFor(o) {
  const ctx = await forgeRepoContext(o && o.remote);
  if (!ctx.provider) {
    throw new Error(`GitGood does not know whether ${ctx.host} is GitHub or GitLab. Set it in Settings → Forge.`);
  }
  return ctx;
}

ipcMain.handle('forge:detail', wrap(async (_, opts) => {
  const o = opts || {};
  const kind = o.kind === 'issue' ? 'issue' : 'request';
  const n = forgeNumber(o);
  const ctx = await forgeCtxFor(o);
  const what = `${kind === 'issue' ? 'Issue' : ctx.provider === 'gitlab' ? 'Merge request' : 'Pull request'} #${n}`;

  if (ctx.provider === 'github') {
    const res = await forgeRequest(ctx, 'GET', `/repos/${ghRepo(ctx)}/${kind === 'issue' ? 'issues' : 'pulls'}/${n}`);
    const j = forgeCheck(res, ctx, what);
    return kind === 'issue' ? normalizeGithubIssue(j) : normalizeGithubPrDetail(j);
  }
  const [res, pal] = await Promise.all([
    forgeRequest(ctx, 'GET', `/projects/${glProject(ctx)}/${kind === 'issue' ? 'issues' : 'merge_requests'}/${n}`),
    glLabelPalette(ctx)
  ]);
  const j = forgeCheck(res, ctx, what);
  return kind === 'issue' ? normalizeGitlabIssue(j, pal) : normalizeGitlabMrDetail(j, pal);
}));

// ---- timeline ------------------------------------------------------------------------

function normalizeGithubComment(c, kind) {
  return {
    id: 'gh-' + (kind || 'comment') + '-' + c.id,
    kind: kind || 'comment',
    author: (c.user && c.user.login) || '',
    avatar: forgeAvatar(c.user),
    body: c.body || '',
    createdAt: c.created_at || c.submitted_at || '',
    url: c.html_url || '',
    path: c.path || '',
    line: c.line || c.original_line || 0,
    diffHunk: c.diff_hunk || '',
    state: ''
  };
}

function normalizeGitlabNote(n) {
  const pos = n.position || null;
  return {
    id: 'gl-note-' + n.id,
    kind: n.system ? 'system' : pos ? 'inline' : 'comment',
    author: (n.author && n.author.username) || '',
    avatar: forgeAvatar(n.author),
    body: n.body || '',
    createdAt: n.created_at || '',
    url: '',
    path: pos ? (pos.new_path || pos.old_path || '') : '',
    line: pos ? (pos.new_line || pos.old_line || 0) : 0,
    diffHunk: '',
    state: ''
  };
}

// One chronological list of everything said on a request or issue. GitHub scatters that
// across three endpoints — the conversation, the review verdicts, and the inline notes
// attached to a diff — and shows them interleaved; so do we.
ipcMain.handle('forge:timeline', wrap(async (_, opts) => {
  const o = opts || {};
  const kind = o.kind === 'issue' ? 'issue' : 'request';
  const n = forgeNumber(o);
  const ctx = await forgeCtxFor(o);
  const out = [];

  if (ctx.provider === 'github') {
    const jobs = [forgeRequest(ctx, 'GET', `/repos/${ghRepo(ctx)}/issues/${n}/comments?per_page=100`)];
    if (kind === 'request') {
      jobs.push(forgeRequest(ctx, 'GET', `/repos/${ghRepo(ctx)}/pulls/${n}/reviews?per_page=100`));
      jobs.push(forgeRequest(ctx, 'GET', `/repos/${ghRepo(ctx)}/pulls/${n}/comments?per_page=100`));
    }
    const [comments, reviews, inline] = await Promise.all(jobs);
    for (const c of forgeCheck(comments, ctx, 'Comments') || []) out.push(normalizeGithubComment(c, 'comment'));
    for (const r of (reviews && Array.isArray(reviews.json) ? reviews.json : [])) {
      // A "COMMENTED" review with no body is just the envelope GitHub wraps a batch of
      // inline notes in — the notes themselves arrive below, so the envelope is noise.
      if (r.state === 'COMMENTED' && !(r.body || '').trim()) continue;
      const c = normalizeGithubComment(r, 'review');
      c.state = String(r.state || '').toLowerCase();   // approved | changes_requested | commented | dismissed
      out.push(c);
    }
    for (const c of (inline && Array.isArray(inline.json) ? inline.json : [])) {
      out.push(normalizeGithubComment(c, 'inline'));
    }
  } else {
    const res = await forgeRequest(ctx, 'GET',
      `/projects/${glProject(ctx)}/${kind === 'issue' ? 'issues' : 'merge_requests'}/${n}/notes?per_page=100&sort=asc&order_by=created_at`);
    for (const note of forgeCheck(res, ctx, 'Notes') || []) out.push(normalizeGitlabNote(note));
  }

  out.sort((a, b) => new Date(a.createdAt || 0) - new Date(b.createdAt || 0));
  return out;
}));

ipcMain.handle('forge:comment', wrap(async (_, opts) => {
  const o = opts || {};
  const kind = o.kind === 'issue' ? 'issue' : 'request';
  const n = forgeNumber(o);
  const body = String(o.body || '').trim();
  if (!body) throw new Error('Write something first.');
  const ctx = await forgeCtxFor(o);
  if (!readForgeToken(ctx.host)) throw new Error(`Commenting needs a ${ctx.host} token — add one in Settings → Forge.`);

  if (ctx.provider === 'github') {
    // Issues and pull requests share this endpoint on GitHub, which is why there is no
    // pull-request branch here.
    const res = await forgeRequest(ctx, 'POST', `/repos/${ghRepo(ctx)}/issues/${n}/comments`, { body });
    return normalizeGithubComment(forgeCheck(res, ctx, 'Comment'), 'comment');
  }
  const res = await forgeRequest(ctx, 'POST',
    `/projects/${glProject(ctx)}/${forgeResource(ctx, kind)}/${n}/notes`, { body });
  return normalizeGitlabNote(forgeCheck(res, ctx, 'Comment'));
}));

// ---- what is in the request ----------------------------------------------------------

ipcMain.handle('forge:requestCommits', wrap(async (_, opts) => {
  const o = opts || {};
  const n = forgeNumber(o);
  const ctx = await forgeCtxFor(o);

  if (ctx.provider === 'github') {
    const res = await forgeRequest(ctx, 'GET', `/repos/${ghRepo(ctx)}/pulls/${n}/commits?per_page=100`);
    return (forgeCheck(res, ctx, 'Commits') || []).map(c => ({
      hash: c.sha,
      message: ((c.commit && c.commit.message) || '').split('\n')[0],
      author: (c.author && c.author.login) || (c.commit && c.commit.author && c.commit.author.name) || '',
      date: (c.commit && c.commit.author && c.commit.author.date) || '',
      url: c.html_url || ''
    }));
  }
  const res = await forgeRequest(ctx, 'GET',
    `/projects/${glProject(ctx)}/merge_requests/${n}/commits?per_page=100`);
  return (forgeCheck(res, ctx, 'Commits') || []).map(c => ({
    hash: c.id,
    message: (c.title || c.message || '').split('\n')[0],
    author: c.author_name || '',
    date: c.created_at || c.committed_date || '',
    url: c.web_url || ''
  }));
}));

// Rebuild a real `diff --git` chunk from what the API returns. Both forges hand back only
// the hunks, without the header lines that name the file — and the renderer's diff parser
// (and every reader) works from those. Synthesizing them here keeps one diff pipeline for
// working-tree changes, commits and requests alike.
function forgeFileDiff(f) {
  const oldPath = f.oldPath || f.path;
  const newPath = f.path;
  const lines = [`diff --git a/${oldPath} b/${newPath}`];
  if (f.status === 'added') lines.push('new file mode 100644');
  else if (f.status === 'deleted') lines.push('deleted file mode 100644');
  else if (f.status === 'renamed') lines.push(`similarity index 100%`, `rename from ${oldPath}`, `rename to ${newPath}`);
  if (f.binary) {
    // The renderer detects binaries by this exact wording, which is also what git writes.
    // A file the forge judged too large to inline arrives here too — there is no patch to
    // show either way.
    lines.push(`Binary files a/${oldPath} and b/${newPath} differ`);
    return lines.join('\n');
  }
  // No patch and not binary means nothing changed inside the file — a pure rename or a
  // mode change. The header alone is the whole story.
  if (!f.patch) return lines.join('\n');
  lines.push(`--- ${f.status === 'added' ? '/dev/null' : 'a/' + oldPath}`);
  lines.push(`+++ ${f.status === 'deleted' ? '/dev/null' : 'b/' + newPath}`);
  lines.push(f.patch.replace(/\n$/, ''));
  return lines.join('\n');
}

ipcMain.handle('forge:requestFiles', wrap(async (_, opts) => {
  const o = opts || {};
  const n = forgeNumber(o);
  const ctx = await forgeCtxFor(o);
  let files = [];
  let truncated = false;

  if (ctx.provider === 'github') {
    const res = await forgeRequest(ctx, 'GET', `/repos/${ghRepo(ctx)}/pulls/${n}/files?per_page=100`);
    const raw = forgeCheck(res, ctx, 'Changed files') || [];
    // GitHub caps this at 3000 files and pages at 100; one page is as far as we go, and
    // saying so beats silently showing a third of a request.
    truncated = raw.length >= 100;
    files = raw.map(f => ({
      path: f.filename,
      oldPath: f.previous_filename || f.filename,
      status: f.status === 'removed' ? 'deleted' : f.status === 'added' ? 'added'
        : f.status === 'renamed' ? 'renamed' : 'modified',
      additions: f.additions || 0,
      deletions: f.deletions || 0,
      // No patch means either a binary/too-large file or a rename that changed nothing.
      // `changes` tells them apart: zero changed lines is the pure rename.
      binary: !f.patch && (f.changes || 0) > 0,
      patch: f.patch || ''
    }));
  } else {
    const res = await forgeRequest(ctx, 'GET', `/projects/${glProject(ctx)}/merge_requests/${n}/changes`);
    const j = forgeCheck(res, ctx, 'Changed files') || {};
    truncated = !!(j.changes_count && String(j.changes_count).endsWith('+'));
    files = (j.changes || []).map(c => ({
      path: c.new_path || c.old_path,
      oldPath: c.old_path || c.new_path,
      status: c.new_file ? 'added' : c.deleted_file ? 'deleted' : c.renamed_file ? 'renamed' : 'modified',
      // GitLab does not count lines per file; the renderer reads them off the hunks.
      additions: 0,
      deletions: 0,
      binary: !c.diff,
      patch: c.diff || ''
    }));
  }

  for (const f of files) {
    f.diff = forgeFileDiff(f);
    delete f.patch;
    if (!f.additions && !f.deletions && f.diff) {
      // Fill in the counts GitLab omits so both providers show the same +/- column.
      for (const line of f.diff.split('\n')) {
        if (line.startsWith('+') && !line.startsWith('+++')) f.additions++;
        else if (line.startsWith('-') && !line.startsWith('---')) f.deletions++;
      }
    }
  }
  return { files, truncated };
}));

// ---- acting on a request or issue ----------------------------------------------------

ipcMain.handle('forge:setState', wrap(async (_, opts) => {
  const o = opts || {};
  const kind = o.kind === 'issue' ? 'issue' : 'request';
  const n = forgeNumber(o);
  const close = o.state !== 'open';
  const ctx = await forgeCtxFor(o);
  if (!readForgeToken(ctx.host)) throw new Error(`This needs a ${ctx.host} token — add one in Settings → Forge.`);

  if (ctx.provider === 'github') {
    const res = await forgeRequest(ctx, 'PATCH',
      `/repos/${ghRepo(ctx)}/${forgeResource(ctx, kind)}/${n}`, { state: close ? 'closed' : 'open' });
    const j = forgeCheck(res, ctx, `#${n}`);
    return kind === 'issue' ? normalizeGithubIssue(j) : normalizeGithubPrDetail(j);
  }
  const res = await forgeRequest(ctx, 'PUT',
    `/projects/${glProject(ctx)}/${forgeResource(ctx, kind)}/${n}`, { state_event: close ? 'close' : 'reopen' });
  const j = forgeCheck(res, ctx, `#${n}`);
  const pal = await glLabelPalette(ctx);
  return kind === 'issue' ? normalizeGitlabIssue(j, pal) : normalizeGitlabMrDetail(j, pal);
}));

// Every label the project defines, for the picker to tick. Both providers answer with the
// same field names for the parts that matter, so forgeFetchLabels needs no normalisation
// beyond stripping the "#" GitLab puts on its colours.
ipcMain.handle('forge:labels', wrap(async (_, opts) => {
  const ctx = await forgeCtxFor(opts);
  const labels = await forgeLabelCatalog(ctx);
  // Alphabetical, case-insensitive: neither forge returns them in an order worth keeping,
  // and a picker is something you scan for a name you already have in mind.
  return labels.slice().sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}));

// The picker means "these are the labels this item has", so this replaces the set rather
// than applying a delta — one request either way, and what was ticked is what you get.
//
// The cost of that choice is worth naming: a label somebody else added while the picker was
// open is removed by applying it. That is the same bargain both forges' own bulk-edit UIs
// make, and the alternative (add/remove deltas) costs a request per label on GitHub.
ipcMain.handle('forge:setLabels', wrap(async (_, opts) => {
  const o = opts || {};
  const kind = o.kind === 'issue' ? 'issue' : 'request';
  const n = forgeNumber(o);
  const ctx = await forgeCtxFor(o);
  if (!readForgeToken(ctx.host)) throw new Error(`Changing labels needs a ${ctx.host} token — add one in Settings → Forge.`);

  const names = [...new Set((Array.isArray(o.labels) ? o.labels : [])
    .map(s => String(s == null ? '' : s).trim())
    .filter(Boolean))];

  if (ctx.provider === 'github') {
    // A pull request *is* an issue on GitHub, so the issues endpoint labels both. PUT
    // replaces the whole set; an empty array clears it.
    const res = await forgeRequest(ctx, 'PUT', `/repos/${ghRepo(ctx)}/issues/${n}/labels`, { labels: names });
    const j = forgeCheck(res, ctx, `Labels on #${n}`);
    return { labels: forgeLabels(Array.isArray(j) ? j : (j && j.labels) || []) };
  }

  // GitLab takes the replacement set as one comma-joined string, and "" clears it. A comma
  // is not legal in a GitLab label name, so joining can never be ambiguous.
  const res = await forgeRequest(ctx, 'PUT',
    `/projects/${glProject(ctx)}/${forgeResource(ctx, kind)}/${n}`, { labels: names.join(',') });
  const j = forgeCheck(res, ctx, `Labels on #${n}`);
  return { labels: forgeLabels((j && j.labels) || [], await glLabelPalette(ctx)) };
}));

// ---- properties: assignees, milestone, and everything else the item carries ------------
//
// Labels have their own handler above because they have their own picker and their own
// endpoint on GitHub. Everything *else* an issue carries is one dialog and, wherever the
// provider allows it, one request — so it is one handler taking whichever fields were
// actually changed. A key that is absent is not written; a key present and null clears.

// Which fields exist at all. The renderer draws a form from this rather than branching on
// the provider itself, which is the same bargain as the rest of the forge: one shape here,
// one set of controls there.
function forgeFeatures(ctx, kind) {
  const isIssue = kind !== 'request';
  if (ctx.provider === 'github') {
    return {
      assignees: true, milestone: true, lock: true, lockReason: true,
      stateReason: isIssue,          // GitHub records *why* an issue closed; a PR just closes
      reviewers: !isIssue,
      dueDate: false, confidential: false, weight: false, issueType: false,
      // GitHub takes up to ten, and silently drops anyone without access to the repository.
      multipleAssignees: true, assigneesDropSilently: true
    };
  }
  return {
    assignees: true, milestone: true, lock: true, lockReason: false,
    stateReason: false, reviewers: !isIssue,
    dueDate: isIssue, confidential: isIssue, weight: isIssue, issueType: isIssue,
    // Multiple assignees are Premium on GitLab. A plan without it keeps the first and
    // discards the rest, quietly — the dialog says so rather than letting that surprise.
    multipleAssignees: true, assigneesDropSilently: true
  };
}

ipcMain.handle('forge:issueMeta', wrap(async (_, opts) => {
  const o = opts || {};
  const kind = o.kind === 'request' ? 'request' : 'issue';
  const ctx = await forgeCtxFor(o);

  // Neither list is required to open the dialog: a token that cannot read the member list
  // should still get a working milestone picker, and the other way round. So each failure
  // is reported into the section it belongs to rather than as one error over the whole form.
  const [people, stones] = await Promise.all([
    forgeMemberCatalog(ctx).then(data => ({ data }), e => ({ error: e.message })),
    forgeMilestoneCatalog(ctx).then(data => ({ data }), e => ({ error: e.message }))
  ]);

  const byLogin = (a, b) => a.login.toLowerCase().localeCompare(b.login.toLowerCase());
  // Open milestones first and soonest-due first within them: the one being planned against
  // is almost always the next one to close, and a closed milestone is here to be recognised
  // rather than chosen.
  const byDue = (a, b) => (a.state === b.state)
    ? (a.dueOn || '9999').localeCompare(b.dueOn || '9999') || a.title.localeCompare(b.title)
    : (a.state === 'open' ? -1 : 1);

  return {
    provider: ctx.provider,
    host: ctx.host,
    assignees: (people.data || []).slice().sort(byLogin),
    assigneesError: people.error || '',
    milestones: (stones.data || []).slice().sort(byDue),
    milestonesError: stones.error || '',
    features: forgeFeatures(ctx, kind)
  };
}));

// GitLab writes assignees and reviewers as numeric ids and will not take a username, so the
// names the picker sends have to be resolved. The member catalogue answers for anyone the
// project can actually assign; the /users lookup is the fallback for a name typed by hand.
async function glUserIds(ctx, logins) {
  if (!logins.length) return [];
  let members = [];
  try { members = await forgeMemberCatalog(ctx); }
  catch (e) { /* fall through to the per-name lookup below */ }
  const known = new Map(members.map(m => [m.login.toLowerCase(), m.id]));

  const ids = [];
  for (const login of logins) {
    const hit = known.get(login.toLowerCase());
    if (hit) { ids.push(hit); continue; }
    const res = await forgeRequest(ctx, 'GET', `/users?username=${encodeURIComponent(login)}`);
    const found = (forgeCheck(res, ctx, `The user "${login}"`) || [])[0];
    if (!found || !found.id) throw new Error(`${ctx.host} has no user called "${login}".`);
    ids.push(found.id);
  }
  return ids;
}

function forgeHas(o, key) { return Object.prototype.hasOwnProperty.call(o, key); }

function forgeNames(v) {
  return [...new Set((Array.isArray(v) ? v : [])
    .map(s => String(s == null ? '' : s).trim())
    .filter(Boolean))];
}

ipcMain.handle('forge:setProperties', wrap(async (_, opts) => {
  const o = opts || {};
  const kind = o.kind === 'issue' ? 'issue' : 'request';
  const n = forgeNumber(o);
  const ctx = await forgeCtxFor(o);
  if (!readForgeToken(ctx.host)) throw new Error(`Changing this needs a ${ctx.host} token — add one in Settings → Forge.`);

  if (ctx.provider === 'github') {
    const patch = {};
    if (forgeHas(o, 'assignees')) patch.assignees = forgeNames(o.assignees);
    if (forgeHas(o, 'milestone')) {
      patch.milestone = (o.milestone === null || o.milestone === '') ? null : parseInt(o.milestone, 10);
    }
    // Only meaningful on a closed issue: GitHub rejects "completed" on an open one, and
    // reopening carries its own reason, so this is sent only when there is one to send.
    if (forgeHas(o, 'stateReason') && o.stateReason) patch.state_reason = String(o.stateReason);

    if (Object.keys(patch).length) {
      // The *issues* endpoint even for a pull request. A PR is an issue on GitHub and this
      // is where its assignees and milestone live; the pulls endpoint has no such fields
      // and quietly ignores them, which reads as a save that did nothing.
      const res = await forgeRequest(ctx, 'PATCH', `/repos/${ghRepo(ctx)}/issues/${n}`, patch);
      forgeCheck(res, ctx, `#${n}`);
    }

    if (forgeHas(o, 'locked')) {
      const path = `/repos/${ghRepo(ctx)}/issues/${n}/lock`;
      if (o.locked) {
        const reason = String(o.lockReason || '');
        const res = await forgeRequest(ctx, 'PUT', path, reason ? { lock_reason: reason } : {});
        forgeCheck(res, ctx, `The lock on #${n}`);
      } else {
        const res = await forgeRequest(ctx, 'DELETE', path);
        // Unlocking something that was never locked answers 404. That is the state asked
        // for, so it is not a failure worth reporting.
        if (res.status !== 404) forgeCheck(res, ctx, `The lock on #${n}`);
      }
    }

    if (forgeHas(o, 'reviewers') && kind === 'request') {
      await ghSetReviewers(ctx, n, forgeNames(o.reviewers));
    }

    // Read it back rather than trusting the PATCH's echo: GitHub drops an assignee without
    // access to the repository without saying so, and the reviewer calls above answer with
    // their own partial views. What comes back here is what actually stuck.
    const fresh = await forgeRequest(ctx, 'GET', `/repos/${ghRepo(ctx)}/${forgeResource(ctx, kind)}/${n}`);
    const j = forgeCheck(fresh, ctx, `#${n}`);
    return kind === 'issue' ? normalizeGithubIssue(j) : normalizeGithubPrDetail(j);
  }

  // GitLab takes the lot on one PUT, including the lock and the reviewers.
  const body = {};
  if (forgeHas(o, 'assignees')) {
    const ids = await glUserIds(ctx, forgeNames(o.assignees));
    // [0] is GitLab's "nobody". An empty array is accepted on some versions and ignored on
    // others, so the documented clear is the one sent.
    body.assignee_ids = ids.length ? ids : [0];
  }
  if (forgeHas(o, 'reviewers') && kind === 'request') {
    const ids = await glUserIds(ctx, forgeNames(o.reviewers));
    body.reviewer_ids = ids.length ? ids : [0];
  }
  if (forgeHas(o, 'milestone')) {
    // 0, not null: GitLab's documented way to unassign a milestone.
    body.milestone_id = (o.milestone === null || o.milestone === '') ? 0 : parseInt(o.milestone, 10);
  }
  if (forgeHas(o, 'dueDate')) body.due_date = String(o.dueDate || '');
  if (forgeHas(o, 'confidential')) body.confidential = !!o.confidential;
  if (forgeHas(o, 'weight')) {
    body.weight = (o.weight === null || o.weight === '') ? null : parseInt(o.weight, 10);
  }
  if (forgeHas(o, 'locked')) body.discussion_locked = !!o.locked;
  if (forgeHas(o, 'issueType') && o.issueType && kind === 'issue') body.issue_type = String(o.issueType);

  if (!Object.keys(body).length) {
    // Nothing to write, but the caller still wants the current shape back.
    const [res, pal] = await Promise.all([
      forgeRequest(ctx, 'GET', `/projects/${glProject(ctx)}/${forgeResource(ctx, kind)}/${n}`),
      glLabelPalette(ctx)
    ]);
    const j = forgeCheck(res, ctx, `#${n}`);
    return kind === 'issue' ? normalizeGitlabIssue(j, pal) : normalizeGitlabMrDetail(j, pal);
  }

  const res = await forgeRequest(ctx, 'PUT', `/projects/${glProject(ctx)}/${forgeResource(ctx, kind)}/${n}`, body);
  const j = forgeCheck(res, ctx, `#${n}`);
  const pal = await glLabelPalette(ctx);
  return kind === 'issue' ? normalizeGitlabIssue(j, pal) : normalizeGitlabMrDetail(j, pal);
}));

// GitHub has no "set the reviewers to this list": there is an add call and a remove call,
// so the delta has to be worked out here. Reading the current set first is what makes the
// picker's replace-the-set behaviour (the same as labels) possible at all.
async function ghSetReviewers(ctx, n, want) {
  const cur = await forgeRequest(ctx, 'GET', `/repos/${ghRepo(ctx)}/pulls/${n}`);
  const pr = forgeCheck(cur, ctx, `Pull request #${n}`);
  const have = forgeLogins(pr.requested_reviewers);
  const lower = new Set(want.map(s => s.toLowerCase()));
  const remove = have.filter(l => !lower.has(l.toLowerCase()));
  const add = want.filter(l => !have.some(h => h.toLowerCase() === l.toLowerCase()));

  if (remove.length) {
    const res = await forgeRequest(ctx, 'DELETE', `/repos/${ghRepo(ctx)}/pulls/${n}/requested_reviewers`, { reviewers: remove });
    forgeCheck(res, ctx, `The reviewers on #${n}`);
  }
  if (add.length) {
    const res = await forgeRequest(ctx, 'POST', `/repos/${ghRepo(ctx)}/pulls/${n}/requested_reviewers`, { reviewers: add });
    // The commonest 422 here is asking the author to review their own request, which
    // GitHub reports as a validation failure with no field named.
    if (res.status === 422) {
      throw new Error(`${ctx.host} refused those reviewers. A request's own author cannot be asked to review it, and a reviewer must have read access to the repository.`);
    }
    forgeCheck(res, ctx, `The reviewers on #${n}`);
  }
}

ipcMain.handle('forge:merge', wrap(async (_, opts) => {
  const o = opts || {};
  const n = forgeNumber(o);
  const method = ['merge', 'squash', 'rebase'].includes(o.method) ? o.method : 'merge';
  const ctx = await forgeCtxFor(o);
  if (!readForgeToken(ctx.host)) throw new Error(`Merging needs a ${ctx.host} token — add one in Settings → Forge.`);

  if (ctx.provider === 'github') {
    const res = await forgeRequest(ctx, 'PUT', `/repos/${ghRepo(ctx)}/pulls/${n}/merge`, {
      merge_method: method,
      commit_title: o.title || undefined,
      commit_message: o.message || undefined
    });
    // 405 is GitHub's "not mergeable" and 409 its "head moved since you looked"; both
    // arrive with a message worth repeating verbatim.
    if (res.status === 405 || res.status === 409) {
      throw new Error((res.json && res.json.message) || `${ctx.host} refused the merge (${res.status}).`);
    }
    const j = forgeCheck(res, ctx, `Pull request #${n}`);
    if (o.deleteBranch && o.branch) {
      // Best effort: the merge itself succeeded, and a protected branch refusing deletion
      // should not read as a failed merge.
      await forgeRequest(ctx, 'DELETE', `/repos/${ghRepo(ctx)}/git/refs/heads/${encodeURIComponent(o.branch)}`).catch(() => {});
    }
    return { merged: !!j.merged, sha: j.sha || '', message: j.message || '' };
  }
  const res = await forgeRequest(ctx, 'PUT', `/projects/${glProject(ctx)}/merge_requests/${n}/merge`, {
    squash: method === 'squash',
    should_remove_source_branch: !!o.deleteBranch
  });
  if (res.status === 405 || res.status === 406 || res.status === 409) {
    throw new Error((res.json && res.json.message) || `${ctx.host} refused the merge (${res.status}).`);
  }
  const j = forgeCheck(res, ctx, `Merge request #${n}`);
  return { merged: j.state === 'merged', sha: j.merge_commit_sha || j.sha || '', message: '' };
}));

// Edit the title and body. Both forges take the same edit on a request as on an issue, so
// this covers the reader's whole contents; only the field name for the body differs.
ipcMain.handle('forge:updateItem', wrap(async (_, opts) => {
  const o = opts || {};
  const kind = o.kind === 'issue' ? 'issue' : 'request';
  const n = forgeNumber(o);
  const ctx = await forgeCtxFor(o);
  if (!readForgeToken(ctx.host)) throw new Error(`Editing needs a ${ctx.host} token — add one in Settings → Forge.`);
  const title = String(o.title || '').trim();
  if (!title) throw new Error('A title is required');

  if (ctx.provider === 'github') {
    const res = await forgeRequest(ctx, 'PATCH',
      `/repos/${ghRepo(ctx)}/${forgeResource(ctx, kind)}/${n}`, { title, body: o.body || '' });
    const j = forgeCheck(res, ctx, `#${n}`);
    return kind === 'issue' ? normalizeGithubIssue(j) : normalizeGithubPrDetail(j);
  }
  const res = await forgeRequest(ctx, 'PUT',
    `/projects/${glProject(ctx)}/${forgeResource(ctx, kind)}/${n}`, { title, description: o.body || '' });
  const j = forgeCheck(res, ctx, `#${n}`);
  const pal = await glLabelPalette(ctx);
  return kind === 'issue' ? normalizeGitlabIssue(j, pal) : normalizeGitlabMrDetail(j, pal);
}));

// Permanent deletion, and only for issues. Neither forge can delete a pull/merge request at
// all, and GitHub cannot delete an issue over REST either — the only route is the GraphQL
// deleteIssue mutation, which needs the issue's node ID rather than its number.
//
// Both providers require more than write access here: GitHub wants admin on the repository,
// GitLab wants Owner. That refusal is the expected outcome for most tokens, so it is worth
// translating rather than passing through as a bare 403.
ipcMain.handle('forge:deleteIssue', wrap(async (_, opts) => {
  const o = opts || {};
  if (o.kind && o.kind !== 'issue') throw new Error('Only issues can be deleted — no forge can delete a pull or merge request.');
  const n = forgeNumber(o);
  const ctx = await forgeCtxFor(o);
  if (!readForgeToken(ctx.host)) throw new Error(`Deleting an issue needs a ${ctx.host} token — add one in Settings → Forge.`);

  if (ctx.provider === 'github') {
    // The node ID is not the number and is not in the normalised shape the renderer holds,
    // so it is read here rather than threaded through the UI.
    const look = await forgeRequest(ctx, 'GET', `/repos/${ghRepo(ctx)}/issues/${n}`);
    const issue = forgeCheck(look, ctx, `Issue #${n}`);
    if (issue.pull_request) throw new Error(`#${n} is a pull request, and GitHub cannot delete those.`);
    if (!issue.node_id) throw new Error(`${ctx.host} did not return an internal ID for #${n}, so it cannot be deleted.`);
    await forgeGraphql(ctx, GQL_DELETE_ISSUE, { id: issue.node_id },
      `${ctx.host} will not let this token delete issues. Deleting an issue needs *admin* access to the repository — a classic token needs the "repo" scope and the account must be an administrator of it; a fine-grained token needs Issues: Read and write plus Administration. Most tokens that can edit an issue still cannot delete one.`);
    return { deleted: true, number: n };
  }

  const res = await forgeRequest(ctx, 'DELETE', `/projects/${glProject(ctx)}/issues/${n}`);
  if (res.status === 403) {
    throw new Error(`${ctx.host} refused (403). Deleting an issue on GitLab requires the Owner role on the project — Maintainer is not enough.`);
  }
  // A successful DELETE is 204 with no body, which forgeCheck is happy with; anything else
  // is a real failure worth reporting in its own words.
  forgeCheck(res, ctx, `Issue #${n}`);
  return { deleted: true, number: n };
}));

// ============================================
// FORGE — BOARDS & WORK ITEMS
// ============================================
// The two providers disagree about this more than anywhere else in the forge:
//
// • GitHub has Projects v2, which are not part of the REST API at all — they exist only in
//   GraphQL, an item is a wrapper around an issue/PR/draft rather than the issue itself,
//   and its column is the value of a single-select *field* that the project owner defined.
// • GitLab has issue boards, which are REST, and a "column" is a label. An issue's column
//   is not stored anywhere: it is derived from which list labels the issue carries.
//
// Both are flattened into one shape — a board is columns, a column is cards — so the
// renderer draws one board and moving a card is one call either way.

function graphqlUrlFor(host) {
  return (host === 'github.com' || host === 'www.github.com')
    ? 'https://api.github.com/graphql'
    : `https://${host}/api/graphql`;          // GitHub Enterprise Server
}

// A Project belongs to a *user or organisation*, not to a repository, so the repo access a
// token already has says nothing about whether it can see the board. That is the whole
// reason this refusal is confusing enough to need its own paragraph.
function forgeProjectScopeHelp(ctx) {
  return [
    `${ctx.host} will not show Projects to this token — repository access does not cover them,`,
    `because a Project belongs to the user or organisation that owns it, not to the repository.`,
    ``,
    `Classic token: add the "project" scope (read:project if you only want to look). This is`,
    `the simplest thing that works for both personal and organisation projects.`,
    ``,
    `Fine-grained token: grant Projects — Read and write, on the account or organisation that`,
    `OWNS the project. A fine-grained token can only reach projects belonging to the resource`,
    `owner it was issued for, and an organisation may have to approve the token first.`,
    ``,
    `Then paste the token in Settings → Forge (⚙ in this tab).`
  ].join('\n');
}

// GraphQL answers 200 with an `errors` array rather than an HTTP status, so the usual
// forgeCheck is not enough on its own.
// deniedHelp is what to say when the token is refused. It defaults to the Projects advice
// because that is what almost every GraphQL call here is for; deleteIssue is refused for an
// entirely different reason and passes its own.
async function forgeGraphql(ctx, query, variables, deniedHelp) {
  const res = await forgeRequest(ctx, 'POST', graphqlUrlFor(ctx.host), { query, variables: variables || {} });
  if (res.status >= 400) forgeCheck(res, ctx, 'Projects');
  const j = res.json || {};
  if (j.errors && j.errors.length) {
    // The two refusals look nothing alike and neither says what to do. A classic token
    // reports INSUFFICIENT_SCOPES and names the scope; a fine-grained one answers FORBIDDEN
    // with "Resource not accessible by personal access token" and no hint at all.
    const denied = j.errors.some(e =>
      e.type === 'INSUFFICIENT_SCOPES' || e.type === 'FORBIDDEN' ||
      /scope|permission|not accessible/i.test(e.message || ''));
    if (denied) throw new Error(deniedHelp || forgeProjectScopeHelp(ctx));
    throw new Error(j.errors.map(e => e.message).filter(Boolean).join('; ') || 'The projects API refused the query.');
  }
  return j.data || {};
}

const GQL_PROJECTS = `query($owner:String!,$name:String!){
  repository(owner:$owner,name:$name){
    projectsV2(first:20){ nodes{ id number title url closed } }
  }
}`;

const GQL_PROJECT = `query($id:ID!,$after:String){
  node(id:$id){ ... on ProjectV2 {
    id title url
    fields(first:50){ nodes{
      __typename
      ... on ProjectV2SingleSelectField{ id name options{ id name } }
      ... on ProjectV2FieldCommon{ id name }
    } }
    items(first:100,after:$after){
      pageInfo{ hasNextPage endCursor }
      nodes{
        id
        fieldValues(first:20){ nodes{
          __typename
          ... on ProjectV2ItemFieldSingleSelectValue{
            optionId name field{ ... on ProjectV2SingleSelectField{ id } }
          }
        } }
        content{
          __typename
          ... on DraftIssue{ title body createdAt creator{ login } }
          ... on Issue{ number title url state updatedAt author{ login }
            labels(first:10){ nodes{ name color } } assignees(first:5){ nodes{ login } } }
          ... on PullRequest{ number title url state isDraft updatedAt author{ login }
            labels(first:10){ nodes{ name color } } assignees(first:5){ nodes{ login } } }
        }
      }
    }
  } }
}`;

const GQL_SET_FIELD = `mutation($project:ID!,$item:ID!,$field:ID!,$option:String!){
  updateProjectV2ItemFieldValue(input:{projectId:$project,itemId:$item,fieldId:$field,
    value:{singleSelectOptionId:$option}}){ projectV2Item{ id } }
}`;

// The only way to delete an issue on GitHub — there is no REST equivalent. It takes the
// issue's node ID, not its number.
const GQL_DELETE_ISSUE = `mutation($id:ID!){ deleteIssue(input:{issueId:$id}){ clientMutationId } }`;

// Moving a card back to "no status" is a different mutation, not an empty value.
const GQL_CLEAR_FIELD = `mutation($project:ID!,$item:ID!,$field:ID!){
  clearProjectV2ItemFieldValue(input:{projectId:$project,itemId:$item,fieldId:$field}){ projectV2Item{ id } }
}`;

function ghProjectCard(node) {
  const c = node.content || {};
  const draft = c.__typename === 'DraftIssue';
  const isPr = c.__typename === 'PullRequest';
  return {
    itemId: node.id,                    // the project item, which is what a move addresses
    kind: draft ? 'draft' : isPr ? 'request' : 'issue',
    type: draft ? 'draft' : isPr ? 'pull request' : 'issue',
    number: c.number || 0,
    title: c.title || '(untitled)',
    body: draft ? (c.body || '') : '',
    url: c.url || '',
    state: draft ? 'draft'
      : isPr && c.isDraft ? 'draft'
      : String(c.state || '').toLowerCase() === 'closed' ? 'closed'
      : String(c.state || '').toLowerCase() === 'merged' ? 'merged' : 'open',
    author: (c.author && c.author.login) || (c.creator && c.creator.login) || '',
    labels: forgeLabels(((c.labels && c.labels.nodes) || []).map(l => ({ name: l.name, color: l.color }))),
    assignees: forgeLogins((c.assignees && c.assignees.nodes) || []),
    updatedAt: c.updatedAt || c.createdAt || ''
  };
}

async function githubBoard(ctx, projectId) {
  let after = null;
  let project = null;
  const nodes = [];
  // 100 at a time, and a hard stop: a board is something a person reads, and five pages of
  // cards is already past the point where the column is scrollable rather than glanceable.
  for (let page = 0; page < 5; page++) {
    const data = await forgeGraphql(ctx, GQL_PROJECT, { id: projectId, after });
    const n = data.node;
    if (!n) throw new Error('That project no longer exists on the forge.');
    project = project || n;
    const items = n.items || { nodes: [], pageInfo: {} };
    nodes.push(...(items.nodes || []));
    if (!items.pageInfo || !items.pageInfo.hasNextPage) break;
    after = items.pageInfo.endCursor;
  }

  // The column field: the single-select called "Status" if there is one, otherwise the
  // first single-select the project defines. A project with none has no columns to speak of.
  const fields = ((project.fields && project.fields.nodes) || []).filter(Boolean);
  const selects = fields.filter(f => f.__typename === 'ProjectV2SingleSelectField');
  const statusField = selects.find(f => /^status$/i.test(f.name)) || selects[0] || null;

  const columns = [{ id: '', name: 'No status', items: [] }];
  if (statusField) {
    for (const o of statusField.options || []) columns.push({ id: o.id, name: o.name, items: [] });
  }
  const byId = new Map(columns.map(c => [c.id, c]));

  for (const node of nodes) {
    const values = ((node.fieldValues && node.fieldValues.nodes) || []);
    const v = statusField
      ? values.find(fv => fv && fv.__typename === 'ProjectV2ItemFieldSingleSelectValue' &&
                          fv.field && fv.field.id === statusField.id)
      : null;
    const card = ghProjectCard(node);
    card.columnId = (v && v.optionId) || '';
    (byId.get(card.columnId) || byId.get('')).items.push(card);
  }

  return {
    id: project.id,
    title: project.title || 'Project',
    url: project.url || '',
    provider: 'github',
    fieldId: statusField ? statusField.id : '',
    canMove: !!statusField,
    moveHint: statusField ? '' : 'This project has no single-select field, so it has no columns to move a card between.',
    columns
  };
}

// ---- GitLab ---------------------------------------------------------------------------

function glBoardCard(i, pal) {
  return {
    itemId: String(i.iid),
    kind: 'issue',
    // GitLab's own word for the kind of thing this is: issue, incident, test_case, task.
    type: (i.issue_type || 'issue').replace(/_/g, ' '),
    number: i.iid,
    title: i.title,
    body: '',
    url: i.web_url,
    state: i.state === 'opened' ? 'open' : i.state,
    author: (i.author && i.author.username) || '',
    labels: forgeLabels(i.labels, pal),
    assignees: forgeLogins(i.assignees && i.assignees.length ? i.assignees : (i.assignee ? [i.assignee] : [])),
    updatedAt: i.updated_at || ''
  };
}

async function gitlabBoard(ctx, boardId) {
  const bRes = await forgeRequest(ctx, 'GET', `/projects/${glProject(ctx)}/boards/${boardId}`);
  const board = forgeCheck(bRes, ctx, 'Board');

  // A list is a label. Position matters: an issue carrying two list labels belongs to the
  // rightmost of them, which is how GitLab itself resolves the ambiguity.
  const lists = (board.lists || [])
    .filter(l => l.label && l.label.name)
    .sort((a, b) => (a.position || 0) - (b.position || 0));

  const [openRes, closedRes, pal] = await Promise.all([
    forgeRequest(ctx, 'GET', `/projects/${glProject(ctx)}/issues?state=opened&per_page=100&order_by=updated_at`),
    forgeRequest(ctx, 'GET', `/projects/${glProject(ctx)}/issues?state=closed&per_page=20&order_by=updated_at`),
    glLabelPalette(ctx)
  ]);
  const openIssues = forgeCheck(openRes, ctx, 'Issues') || [];
  const closedIssues = (closedRes && Array.isArray(closedRes.json)) ? closedRes.json : [];

  const columns = [{ id: 'open', name: 'Open', items: [] }];
  for (const l of lists) columns.push({ id: 'label:' + l.label.name, name: l.label.name, color: l.label.color, items: [] });
  columns.push({ id: 'closed', name: 'Closed', items: [] });

  const byId = new Map(columns.map(c => [c.id, c]));
  for (const i of openIssues) {
    const names = (i.labels || []).map(l => (typeof l === 'string' ? l : l.name));
    let target = 'open';
    for (const l of lists) if (names.includes(l.label.name)) target = 'label:' + l.label.name;
    const card = glBoardCard(i, pal);
    card.columnId = target;
    byId.get(target).items.push(card);
  }
  for (const i of closedIssues) {
    const card = glBoardCard(i, pal);
    card.columnId = 'closed';
    byId.get('closed').items.push(card);
  }

  return {
    id: String(board.id),
    title: board.name || 'Board',
    url: `${ctx.webUrl}/-/boards/${board.id}`,
    provider: 'gitlab',
    fieldId: '',
    canMove: true,
    moveHint: lists.length ? '' : 'This board has no lists, so there is nowhere to move a card except open and closed.',
    columns
  };
}

// ---- handlers -------------------------------------------------------------------------

// Which boards exist. GitHub calls them projects and attaches them to a repository;
// GitLab calls them boards and a project always has at least the default one.
ipcMain.handle('forge:boards', wrap(async (_, opts) => {
  const ctx = await forgeCtxFor(opts);
  if (ctx.provider === 'github') {
    const data = await forgeGraphql(ctx, GQL_PROJECTS, { owner: ctx.owner, name: ctx.repo });
    const repo = data.repository;
    if (!repo) throw new Error(`${ctx.host} did not return this repository — the token may not be able to see it.`);
    return ((repo.projectsV2 && repo.projectsV2.nodes) || [])
      .filter(p => p && !p.closed)
      .map(p => ({ id: p.id, number: p.number, title: p.title || `Project ${p.number}`, url: p.url }));
  }
  const res = await forgeRequest(ctx, 'GET', `/projects/${glProject(ctx)}/boards?per_page=20`);
  return (forgeCheck(res, ctx, 'Boards') || []).map(b => ({
    id: String(b.id), number: b.id, title: b.name || 'Board', url: `${ctx.webUrl}/-/boards/${b.id}`
  }));
}));

// One board, columns filled. The Work Items view is this same payload flattened in the
// renderer — the two views are one fetch, because they are one dataset.
ipcMain.handle('forge:board', wrap(async (_, opts) => {
  const o = opts || {};
  const id = String(o.id || '').trim();
  if (!id) throw new Error('Which board?');
  const ctx = await forgeCtxFor(o);
  return ctx.provider === 'github' ? await githubBoard(ctx, id) : await gitlabBoard(ctx, id);
}));

// Moving a card means two entirely different things, so this is where the two providers
// stop looking alike: GitHub writes a project field, GitLab swaps labels (and opens or
// closes the issue when the column is the open/closed one).
ipcMain.handle('forge:moveBoardItem', wrap(async (_, opts) => {
  const o = opts || {};
  const boardId = String(o.boardId || '').trim();
  const itemId = String(o.itemId || '').trim();
  const to = String(o.toColumn === undefined || o.toColumn === null ? '' : o.toColumn);
  const from = String(o.fromColumn === undefined || o.fromColumn === null ? '' : o.fromColumn);
  if (!boardId || !itemId) throw new Error('Which card, and on which board?');
  const ctx = await forgeCtxFor(o);
  if (!readForgeToken(ctx.host)) throw new Error(`Moving a card needs a ${ctx.host} token — add one in Settings → Forge.`);

  if (ctx.provider === 'github') {
    const fieldId = String(o.fieldId || '').trim();
    if (!fieldId) throw new Error('This project has no status field to move the card into.');
    if (!to) {
      await forgeGraphql(ctx, GQL_CLEAR_FIELD, { project: boardId, item: itemId, field: fieldId });
    } else {
      await forgeGraphql(ctx, GQL_SET_FIELD, { project: boardId, item: itemId, field: fieldId, option: to });
    }
    return { moved: true };
  }

  const iid = parseInt(o.number || itemId, 10);
  if (!iid) throw new Error('Which issue?');
  // The open and closed columns are a state change; every other column is a label.
  const body = {};
  if (to === 'closed') {
    // Deliberately leaves the list label alone: closing an issue should not also empty the
    // column it was in, or reopening it would land in the backlog instead of back where it was.
    body.state_event = 'close';
  } else {
    if (from.startsWith('label:')) body.remove_labels = from.slice(6);
    if (to.startsWith('label:')) body.add_labels = to.slice(6);
    // Reopening has to be said explicitly, or dragging out of Closed is a no-op.
    if (from === 'closed') body.state_event = 'reopen';
  }

  const res = await forgeRequest(ctx, 'PUT', `/projects/${glProject(ctx)}/issues/${iid}`, body);
  forgeCheck(res, ctx, `Issue #${iid}`);
  return { moved: true };
}));

// Check out the request's head locally. This deliberately does not check out the source
// *branch*: on a fork that branch is not on this remote at all. Both forges publish every
// request's head under a ref of their own (refs/pull/N/head, refs/merge-requests/N/head),
// which works the same whether the request came from a fork or not.
ipcMain.handle('forge:checkoutRequest', wrap(async (_, opts) => {
  const o = opts || {};
  const n = forgeNumber(o);
  const ctx = await forgeCtxFor(o);
  const g = ensureGit();
  const tag = ctx.provider === 'github' ? 'pr' : 'mr';
  const remoteRef = ctx.provider === 'github' ? `refs/pull/${n}/head` : `refs/merge-requests/${n}/head`;
  const local = `${tag}-${n}`;
  const tracking = `refs/remotes/${ctx.remote}/${tag}/${n}`;

  await g.raw(['fetch', ctx.remote, `+${remoteRef}:${tracking}`]);
  // -B rather than -b: re-checking-out a request should land on its current head, and the
  // local pr-N branch is ours to move. Uncommitted work still blocks the checkout, as it
  // should — git refuses and the error is surfaced.
  await g.raw(['checkout', '-B', local, tracking]);
  return { branch: local, ref: remoteRef };
}));

// ============================================
// THE SOUL WORLD — what git kept after you let go
// ============================================
// Stage 1: everything recoverable from the reflog alone. No `git fsck` here — that walks the
// whole object database and would take tens of seconds on a repository with a fat binary
// history, which is exactly the kind this app gets used on. Everything below is one file
// read plus a few cheap plumbing commands, so the realm opens instantly.
//
// Two things live here:
//
// • Spirit branches — branches that were deleted. `git branch -D` removes the ref *and* its
//   reflog file (verified, not assumed), so the branch's own record is gone. What survives
//   is HEAD's reflog: the entry that checked *away* from the branch records its final tip in
//   that entry's OLD sha. No porcelain command will hand you that field — `%H` on
//   `git log -g` reports where a ref landed, never where it came from — which is why the log
//   file is parsed directly instead of going through `git reflog`.
//
// • Shades — commits the reflog remembers that no ref can reach any more: the far side of a
//   `reset --hard`, a pre-amend commit, a rebase casualty, a dropped stash.
//
// What has no soul at all, and what the UI must say plainly: a change discarded before it
// was ever staged. `git checkout -- <file>` on unstaged work destroys bytes git never held.
// Staging is the act that gives a change a soul, and nothing here can return what was never
// given. Stage 2 (fsck) widens the net to objects the reflog has already forgotten — it
// cannot widen it to objects that were never written.

const SOUL_SHA = '[0-9a-f]{40}(?:[0-9a-f]{24})?';        // sha1, or sha256 on a newer repo
const SOUL_NULL = /^0+$/;

// One line per operation:  <old> <new> <who> <unix> <tz>\t<message>
function parseReflogFile(text) {
  const re = new RegExp(`^(${SOUL_SHA}) (${SOUL_SHA}) (.*?) (\\d+) ([+-]\\d{4})$`);
  const out = [];
  for (const line of String(text || '').split('\n')) {
    if (!line.trim()) continue;
    const tab = line.indexOf('\t');
    const m = re.exec(tab >= 0 ? line.slice(0, tab) : line);
    if (!m) continue;
    out.push({
      old: m[1],
      now: m[2],
      who: (m[3] || '').replace(/\s*<[^>]*>\s*$/, ''),   // "Name <email>" → "Name"
      at: parseInt(m[4], 10) * 1000,
      message: tab >= 0 ? line.slice(tab + 1) : ''
    });
  }
  return out;
}

// A branch name, or the raw sha git writes there instead when HEAD went detached.
function soulIsName(s) { return !!s && !new RegExp(`^${SOUL_SHA}$`).test(s); }

// Names are harvested from "checkout: moving from A to B" and nothing else. Other subjects
// mention branches too ("merge feature/x", "rebase (finish): returning to refs/heads/x"),
// but only the checkout line pairs a name with the tip it held at that moment — and a name
// whose tip nobody can act on is worse than no entry at all.
//
// The gap this leaves is real and belongs to Stage 2: a branch created and deleted without
// ever being checked out never touches HEAD's reflog, so it surfaces only under fsck.
function harvestBranchTips(entries) {
  const seen = new Map();     // name -> { sha, at, leftFor }
  const CHECKOUT = /^checkout: moving from (.+?) to (.+)$/;
  for (const e of entries) {
    const m = CHECKOUT.exec(e.message);
    if (!m) continue;
    const [, from, to] = m;
    // Stepping off `from`: the entry's OLD sha is where that branch stood as we left it.
    if (soulIsName(from) && !SOUL_NULL.test(e.old)) {
      const prev = seen.get(from);
      if (!prev || e.at >= prev.at) seen.set(from, { sha: e.old, at: e.at, leftFor: to });
    }
    // Arriving at `to` only helps if we never left again — which the branch above overwrites
    // the moment we did.
    if (soulIsName(to) && !SOUL_NULL.test(e.now) && !seen.has(to)) {
      seen.set(to, { sha: e.now, at: e.at, leftFor: '' });
    }
  }
  return seen;
}

// Which of these commits no ref can reach. One command for the whole set: `--no-walk` makes
// rev-list consider only the commits named, and `--not --all` subtracts everything reachable
// from any ref — so what comes back *is* the unreachable subset. Fed over stdin, because a
// few hundred hashes as arguments would be a command line long enough to hit the Windows
// argument limit.
function soulUnreachable(hashes) {
  const list = [...new Set(hashes)].filter(Boolean);
  if (!list.length) return Promise.resolve(new Set());
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const proc = spawn('git', ['rev-list', '--no-walk', '--stdin', '--not', '--all'], { cwd: currentRepoPath });
    let out = '';
    proc.stdout.on('data', d => { out += d.toString('utf8'); });
    proc.stderr.on('data', () => {});
    // An empty answer is the safe reading of any failure: it only ever means "nothing is
    // shown as lost", never that something recoverable is offered when it is not.
    proc.on('error', () => resolve(new Set()));
    proc.on('close', () => resolve(new Set(out.split('\n').map(s => s.trim()).filter(Boolean))));
    for (const h of list) proc.stdin.write(h + '\n');
    proc.stdin.end();
  });
}

// Type and existence for a batch of hashes. An object gc has already pruned is the one thing
// that would turn a listed soul into a lie, so nothing is offered that this has not confirmed.
function soulBatchCheck(hashes) {
  const list = [...new Set(hashes)].filter(Boolean);
  if (!list.length) return Promise.resolve(new Map());
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const proc = spawn('git', ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { cwd: currentRepoPath });
    let out = '';
    proc.stdout.on('data', d => { out += d.toString('utf8'); });
    proc.stderr.on('data', () => {});
    proc.on('error', () => resolve(new Map()));
    proc.on('close', () => {
      const map = new Map();
      for (const line of out.split('\n')) {
        const p = line.trim().split(/\s+/);
        // A pruned object answers "<hash> missing", which is dropped rather than recorded.
        if (p.length >= 2 && p[1] !== 'missing') map.set(p[0], p[1]);
      }
      resolve(map);
    });
    for (const h of list) proc.stdin.write(h + '\n');
    proc.stdin.end();
  });
}

// Subject, author and date for a batch of commits, in one process rather than one each.
// `git show` per shade would be a process per row; this is a single pass over all of them.
async function soulCommitInfo(hashes) {
  const list = [...new Set(hashes)].filter(Boolean);
  const map = new Map();
  if (!list.length) return map;
  const { spawn } = require('child_process');
  const SEP = '\x1f';
  await new Promise((resolve) => {
    const proc = spawn('git', ['cat-file', `--batch=%(objectname)${SEP}%(objecttype)`], { cwd: currentRepoPath });
    let out = '';
    proc.stdout.on('data', d => { out += d.toString('utf8'); });
    proc.stderr.on('data', () => {});
    proc.on('error', resolve);
    proc.on('close', () => {
      // --batch emits a header line and then the raw object, so records are split on the
      // next header rather than on newlines — a commit message contains plenty of those.
      for (const chunk of out.split(new RegExp(`(?=^[0-9a-f]{7,64}${SEP})`, 'm'))) {
        const nl = chunk.indexOf('\n');
        if (nl < 0) continue;
        const [hash, type] = chunk.slice(0, nl).split(SEP);
        if (type !== 'commit') continue;
        const body = chunk.slice(nl + 1);
        const blank = body.indexOf('\n\n');
        const header = blank < 0 ? body : body.slice(0, blank);
        const am = /^author (.*?) <[^>]*> (\d+)/m.exec(header);
        map.set(hash, {
          author: am ? am[1] : '',
          at: am ? parseInt(am[2], 10) * 1000 : 0,
          subject: (blank < 0 ? '' : body.slice(blank + 2).split('\n')[0]).trim()
        });
      }
      resolve();
    });
    for (const h of list) proc.stdin.write(h + '\n');
    proc.stdin.end();
  });
  return map;
}

// How long these souls have. gc drops unreachable reflog entries at 30 days by default and
// prunes the loose objects behind them at 14 — after which only fsck sees them, and then
// nothing does. Both are configurable, and a repository that has switched expiry off
// entirely ("never") keeps them indefinitely, which is worth reporting rather than guessing.
async function soulExpiry(g) {
  const read = async (key, fallback) => {
    try {
      const v = (await g.raw(['config', '--get', key])).trim();
      return v || fallback;
    } catch (e) { return fallback; }     // unset: git exits 1
  };
  const unreachable = await read('gc.reflogExpireUnreachable', '30.days.ago');
  const prune = await read('gc.pruneExpire', '2.weeks.ago');
  const days = (s) => {
    if (/never/i.test(s)) return null;                 // kept forever
    const m = /(\d+(?:\.\d+)?)\s*\.?\s*(day|week|month|year)/i.exec(s);
    if (!m) return null;
    const n = parseFloat(m[1]);
    return Math.round(n * ({ day: 1, week: 7, month: 30, year: 365 }[m[2].toLowerCase()]));
  };
  return { reflogDays: days(unreachable), pruneDays: days(prune), raw: { unreachable, prune } };
}

// ---- Stage 2: what the reflog has already forgotten ------------------------------------
//
// `git fsck` finds what the reflog cannot: commits whose reflog entry has expired, branches
// created and deleted without ever being checked out, and — the reason this stage exists at
// all — **dangling blobs**, file contents that were staged and then discarded before any
// commit existed to hold them.
//
// Three flag choices, each load-bearing:
//
// • **Dangling, not `--unreachable`.** They are alternative output modes, not additive. The
//   unreachable set includes every object *inside* a dropped commit, which floods the list
//   with blobs already recoverable by branching at the commit that holds them. The dangling
//   set is the top-level orphans only: the tip of a dropped chain, and a blob nothing points
//   at. That second one is exactly "staged, then discarded".
// • **Reflogs left as roots** (i.e. *not* `--no-reflogs`). Verified: a commit the reflog
//   still holds is not reported as dangling. That makes Stage 2's findings disjoint from
//   Stage 1's rather than a superset of them — nothing has to be de-duplicated, and anything
//   this returns is genuinely material the fast path could not see.
// • **`--connectivity-only`.** Verified to still report dangling blobs while skipping
//   per-object SHA-1 verification, which is the bulk of fsck's cost.
//
// It is still a full walk of the object database, so it is never on a refresh path — the
// renderer asks for it explicitly, and progress goes over op:progress like any other long op.
function soulFsck() {
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const proc = spawn('git', ['fsck', '--connectivity-only', '--progress'], { cwd: currentRepoPath });
    let out = '';
    let err = '';
    proc.stdout.on('data', d => { out += d.toString('utf8'); });
    proc.stderr.on('data', d => {
      err += d.toString('utf8');
      // fsck writes its progress to stderr as "Checking objects: 62% (267/430)". Only the
      // last line of the chunk matters — it overwrites itself with \r.
      const last = d.toString('utf8').split(/[\r\n]/).filter(Boolean).pop() || '';
      const m = /^(.*?):\s+(\d+)%/.exec(last);
      // Shaped as method/stage/progress because the app's global progress bar (07-graph)
      // listens on this channel too — sending our own field names would leave it showing a
      // bare "Working" for the longest operation in the app.
      if (m) emitOpProgress({ op: 'souls', method: 'Communing', stage: m[1], progress: parseInt(m[2], 10) });
    });
    proc.on('error', () => resolve({ commits: [], blobs: [], failed: true }));
    proc.on('close', () => {
      const commits = [];
      const blobs = [];
      for (const line of out.split('\n')) {
        const m = /^dangling (commit|blob) ([0-9a-f]{40,64})$/.exec(line.trim());
        if (!m) continue;
        (m[1] === 'commit' ? commits : blobs).push(m[2]);
      }
      resolve({ commits, blobs, failed: false, stderr: err.slice(-2000) });
    });
  });
}

// Size for a batch of objects, so a relic can state how much content it is before anyone
// asks to see it.
function soulSizes(hashes) {
  const list = [...new Set(hashes)].filter(Boolean);
  if (!list.length) return Promise.resolve(new Map());
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const proc = spawn('git', ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { cwd: currentRepoPath });
    let out = '';
    proc.stdout.on('data', d => { out += d.toString('utf8'); });
    proc.stderr.on('data', () => {});
    proc.on('error', () => resolve(new Map()));
    proc.on('close', () => {
      const map = new Map();
      for (const line of out.split('\n')) {
        const p = line.trim().split(/\s+/);
        if (p.length >= 3 && p[1] !== 'missing') map.set(p[0], parseInt(p[2], 10) || 0);
      }
      resolve(map);
    });
    for (const h of list) proc.stdin.write(h + '\n');
    proc.stdin.end();
  });
}

// The raw bytes of one object. Buffers rather than strings: a relic may well be binary, and
// decoding it as UTF-8 on the way out would corrupt exactly the file somebody is trying to
// rescue.
function soulReadObject(sha) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const proc = spawn('git', ['cat-file', 'blob', sha], { cwd: currentRepoPath });
    const chunks = [];
    let err = '';
    proc.stdout.on('data', d => chunks.push(d));
    proc.stderr.on('data', d => { err += d.toString('utf8'); });
    proc.on('error', reject);
    proc.on('close', (code) => {
      if (code !== 0) return reject(new Error(err.trim() || `git could not read ${sha.slice(0, 7)}`));
      resolve(Buffer.concat(chunks));
    });
  });
}

// git's own rule, and the right one here: a NUL byte in the first 8000 bytes means binary.
// It matters because the preview is the only way to recognise a relic — they have no name —
// and rendering a .png as mojibake would make one unrecognisable rather than merely unread.
function soulLooksBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

// --git-path rather than joining ".git" ourselves: in a linked worktree .git is a *file*
// and the logs live in the main repository's directory, so the naive path is simply wrong.
async function soulReadReflog(g) {
  let logPath = '';
  try { logPath = (await g.raw(['rev-parse', '--git-path', 'logs/HEAD'])).trim(); } catch (e) {}
  const abs = logPath ? path.resolve(currentRepoPath, logPath) : '';
  try { return abs && fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : ''; } catch (e) { return ''; }
}

ipcMain.handle('soul:survey', wrap(async (_, opts) => {
  const deep = !!(opts && opts.deep);
  const g = ensureGit();
  const text = await soulReadReflog(g);
  // No reflog at all is not the same as nothing to find: a cloned-then-expired repository
  // can still hold dangling objects, so the deep pass runs regardless.
  if (!text && !deep) return { spirits: [], shades: [], relics: [], expiry: await soulExpiry(g), empty: true, deep: false };

  const entries = parseReflogFile(text);
  const tips = harvestBranchTips(entries);

  // Branch names still in use — anything harvested that is not here has been deleted.
  let living = new Set();
  try {
    const raw = await g.raw(['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    living = new Set(raw.split('\n').map(s => s.trim()).filter(Boolean));
  } catch (e) {}

  const candidates = [];
  for (const [name, info] of tips) {
    if (!living.has(name)) candidates.push({ name, sha: info.sha, at: info.at, leftFor: info.leftFor });
  }

  // Every commit the reflog ever pointed at, both sides of every entry: the pool the shades
  // are drawn from.
  const pool = [];
  for (const e of entries) {
    if (!SOUL_NULL.test(e.old)) pool.push(e.old);
    if (!SOUL_NULL.test(e.now)) pool.push(e.now);
  }

  const [alive, lost] = await Promise.all([
    soulBatchCheck(pool.concat(candidates.map(c => c.sha))),
    soulUnreachable(pool)
  ]);

  // A spirit whose commit gc has already collected cannot be resurrected, so it is not
  // listed: the whole promise of this panel is that what it shows is still there.
  const spirits = candidates
    .filter(c => alive.get(c.sha) === 'commit')
    .map(c => Object.assign({}, c, { reachable: !lost.has(c.sha) }))
    .sort((a, b) => b.at - a.at);

  // A shade is a commit the reflog remembers and no ref can reach. The newest reflog entry
  // that touched it says what happened to it, which is the difference between a hash and a
  // story — "reset: moving to HEAD~1" is the whole explanation of where it went.
  const lastTouch = new Map();
  for (const e of entries) {
    for (const h of [e.old, e.now]) {
      if (!lost.has(h) || alive.get(h) !== 'commit') continue;
      const prev = lastTouch.get(h);
      if (!prev || e.at >= prev.at) lastTouch.set(h, { at: e.at, message: e.message, who: e.who });
    }
  }
  // A spirit branch already appears as itself; showing its tip again as a nameless shade
  // would be the same loss counted twice.
  const claimed = new Set(spirits.map(s => s.sha));
  const shadeHashes = [...lastTouch.keys()].filter(h => !claimed.has(h));

  // Stage 2. Disjoint from everything above by construction (fsck keeps reflogs as roots),
  // so these are merged in rather than reconciled — but claimed is still consulted, because
  // a spirit branch's tip must not also appear as a nameless forgotten commit.
  let forgotten = [];
  let relics = [];
  if (deep) {
    const found = await soulFsck();
    forgotten = found.commits.filter(h => !claimed.has(h) && !lastTouch.has(h));
    const sizes = await soulSizes(found.blobs);
    relics = found.blobs
      .filter(h => sizes.has(h))
      .map(h => ({ sha: h, short: h.slice(0, 7), size: sizes.get(h) }))
      .sort((a, b) => b.size - a.size);
  }

  const info = await soulCommitInfo(shadeHashes.concat(forgotten));

  const shades = shadeHashes.map(h => {
    const t = lastTouch.get(h);
    const c = info.get(h) || {};
    return {
      sha: h,
      short: h.slice(0, 7),
      at: t.at,
      lastAction: t.message,
      subject: c.subject || '',
      author: c.author || t.who || '',
      authoredAt: c.at || 0,
      forgotten: false
    };
  }).concat(forgotten.map(h => {
    const c = info.get(h) || {};
    return {
      sha: h,
      short: h.slice(0, 7),
      // No reflog entry survives for these, so the commit's own author date is the only
      // time there is — and there is no record at all of what removed it.
      at: c.at || 0,
      lastAction: '',
      subject: c.subject || '',
      author: c.author || '',
      authoredAt: c.at || 0,
      forgotten: true
    };
  })).sort((a, b) => b.at - a.at);

  return { spirits, shades, relics, expiry: await soulExpiry(g), empty: false, deep };
}));

// ---- one file's soul -------------------------------------------------------------------
//
// The graveyard, narrowed to a single path. This is the third lens on a file, beside history
// and blame, and the one that answers a question neither of those can: *what did this file
// look like in the commits that are no longer in my history?*
//
// So it deliberately shows **only** versions living in unreachable commits. A version that
// is still reachable is ordinary file history — `12-blame.js` already covers it, and
// repeating it here would bury the two or three versions that are actually lost.
//
// Every candidate commit is resolved in one `cat-file --batch-check` pass using git's
// `<rev>:<path>` syntax rather than an `ls-tree` per commit, which would be a process per
// reflog entry. Its output is one line per input line, in order, so results are correlated
// by position — the found lines do not echo what was asked for. (The cost: a path containing
// a newline cannot be queried this way at all, since the input is line-delimited.)
ipcMain.handle('soul:file', wrap(async (_, opts) => {
  const o = opts || {};
  const deep = !!o.deep;
  const filePath = String(o.path || '').trim().replace(/\\/g, '/');
  if (!filePath) throw new Error('Which file?');
  const g = ensureGit();

  const entries = parseReflogFile(await soulReadReflog(g));
  const pool = [];
  for (const e of entries) {
    if (!SOUL_NULL.test(e.old)) pool.push(e.old);
    if (!SOUL_NULL.test(e.now)) pool.push(e.now);
  }

  const [alive, lost] = await Promise.all([soulBatchCheck(pool), soulUnreachable(pool)]);

  // What happened to each lost commit, newest account winning — the same reasoning as the
  // survey's shades: the reflog subject is the difference between a hash and a story.
  const story = new Map();
  for (const e of entries) {
    for (const h of [e.old, e.now]) {
      if (!lost.has(h) || alive.get(h) !== 'commit') continue;
      const prev = story.get(h);
      if (!prev || e.at >= prev.at) story.set(h, { at: e.at, message: e.message });
    }
  }

  let forgotten = [];
  if (deep) {
    const found = await soulFsck();
    forgotten = found.commits.filter(h => !story.has(h));
  }

  const commits = [...story.keys()].concat(forgotten);
  if (!commits.length) return { path: filePath, versions: [], deep, scanned: 0 };

  // Positional correlation: one output line per input line, in order.
  const probe = await soulBatchPaths(commits.map(h => `${h}:${filePath}`));
  const info = await soulCommitInfo(commits);

  const seen = new Set();
  const versions = [];
  commits.forEach((h, i) => {
    const hit = probe[i];
    if (!hit || hit.type !== 'blob') return;           // the file did not exist in that commit
    // One row per distinct *content*. A path untouched across five dropped commits is one
    // version, not five identical ones — and the newest commit holding it is the one worth
    // naming, which is why the list is walked newest-first.
    if (seen.has(hit.sha)) return;
    seen.add(hit.sha);
    const c = info.get(h) || {};
    const t = story.get(h);
    versions.push({
      blob: hit.sha,
      short: hit.sha.slice(0, 7),
      size: hit.size,
      commit: h,
      commitShort: h.slice(0, 7),
      subject: c.subject || '',
      author: c.author || '',
      at: (t && t.at) || c.at || 0,
      lastAction: t ? t.message : '',
      forgotten: !t
    });
  });

  versions.sort((a, b) => b.at - a.at);
  return { path: filePath, versions, deep, scanned: commits.length };
}));

// `<rev>:<path>` lookups in one pass. Returns an array parallel to the input — a slot is
// null where git answered "missing", which for this caller means the file simply did not
// exist in that commit.
function soulBatchPaths(specs) {
  if (!specs.length) return Promise.resolve([]);
  const { spawn } = require('child_process');
  return new Promise((resolve) => {
    const proc = spawn('git', ['cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)'], { cwd: currentRepoPath });
    let out = '';
    proc.stdout.on('data', d => { out += d.toString('utf8'); });
    proc.stderr.on('data', () => {});
    proc.on('error', () => resolve(specs.map(() => null)));
    proc.on('close', () => {
      const lines = out.split('\n').filter(s => s.trim().length);
      resolve(specs.map((_, i) => {
        const p = (lines[i] || '').trim().split(/\s+/);
        // A missing object answers "<what was asked> missing" — two fields, and the second
        // is never a type, so the shape check rejects it without special-casing the word.
        if (p.length < 3 || !/^[0-9a-f]{40,64}$/.test(p[0])) return null;
        return { sha: p[0], type: p[1], size: parseInt(p[2], 10) || 0 };
      }));
    });
    for (const s of specs) proc.stdin.write(s + '\n');
    proc.stdin.end();
  });
}

// A relic has no name and no date — it is content and nothing else, because a blob staged
// and never committed has no tree above it to name it. So the preview *is* the identity:
// it is the only way anyone recognises which of their files this was.
ipcMain.handle('soul:relic', wrap(async (_, opts) => {
  const sha = String((opts && opts.sha) || '').trim();
  if (!new RegExp(`^${SOUL_SHA}$`).test(sha)) throw new Error('That is not an object hash');
  const buf = await soulReadObject(sha);
  const binary = soulLooksBinary(buf);
  const CAP = 64 * 1024;                      // enough to recognise a file, not enough to hang the renderer
  return {
    sha,
    size: buf.length,
    binary,
    truncated: !binary && buf.length > CAP,
    text: binary ? '' : buf.subarray(0, CAP).toString('utf8')
  };
}));

// Writing a relic back out is the whole point of finding it. It goes through a save dialog
// rather than guessing a path: the blob has no name, so only the person looking at it knows
// what it should be called or where it belongs.
ipcMain.handle('soul:saveRelic', wrap(async (_, opts) => {
  const o = opts || {};
  const sha = String(o.sha || '').trim();
  if (!new RegExp(`^${SOUL_SHA}$`).test(sha)) throw new Error('That is not an object hash');
  const buf = await soulReadObject(sha);

  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Save Recovered Content',
    defaultPath: path.join(currentRepoPath || app.getPath('documents'), String(o.name || `recovered-${sha.slice(0, 7)}`)),
    properties: ['showOverwriteConfirmation']
  });
  if (result.canceled || !result.filePath) return { saved: false, canceled: true };

  fs.mkdirSync(path.dirname(result.filePath), { recursive: true });
  // The bytes as git stored them. No encoding conversion and no line-ending translation —
  // a relic is recovered exactly, or it is not recovered.
  fs.writeFileSync(result.filePath, buf);
  return { saved: true, path: result.filePath, bytes: buf.length };
}));

// Bring a spirit branch back. `git branch <name> <sha>` touches nothing else — it cannot
// overwrite an existing branch (git refuses) and it moves no ref that already exists, which
// is what makes it the one action here that needs no warning beyond naming it.
ipcMain.handle('soul:resurrect', wrap(async (_, opts) => {
  const o = opts || {};
  const name = String(o.name || '').trim();
  const sha = String(o.sha || '').trim();
  if (!name) throw new Error('A branch name is required');
  if (!new RegExp(`^${SOUL_SHA}$`).test(sha)) throw new Error('That is not a commit hash');
  const g = ensureGit();
  if ((await soulBatchCheck([sha])).get(sha) !== 'commit') {
    throw new Error(`${sha.slice(0, 7)} is no longer in this repository — git has already collected it. Nothing can bring it back.`);
  }
  await g.raw(['branch', name, sha]);
  return { branch: name, sha };
}));

// Anchoring is the other half of the promise. A tag is a real ref, so gc stops treating the
// commit as unreachable and it can never be collected — the soul stops fading. It is also
// the only permanent thing this panel does, which is why it is its own action rather than
// something that happens quietly alongside resurrection.
ipcMain.handle('soul:anchor', wrap(async (_, opts) => {
  const o = opts || {};
  const sha = String(o.sha || '').trim();
  if (!new RegExp(`^${SOUL_SHA}$`).test(sha)) throw new Error('That is not a commit hash');
  const name = String(o.name || '').trim() || `souls/${sha.slice(0, 7)}`;
  const g = ensureGit();
  await g.raw(['tag', name, sha]);
  return { tag: name, sha };
}));

// ============================================================================
// SELF-UPDATE (Settings → About). Pure halves: lib/self-update.js, lib/source-boot.js.
// ============================================================================
// "Latest" is the `main` branch. How this copy can get there depends on how it runs:
//   app     — an installed copy (or a clone started with GITGOOD_BOOTSTRAP set). When an
//             update is found the user picks one of two methods:
//               bootstrap — shallow-fetch main into <userData>/app-source and relaunch on
//                           it; src/main/bootstrap.js (the entry point) loads it from then
//                           on. Tens of MB the first time, only the changes after. Possible
//                           only while main wants this shell's Electron major and exactly
//                           its dependencies — neither can come from source.
//               installer — Windows only: download the release built from main's version,
//                           start its wizard and quit. Replaces the installed app itself,
//                           which is also what the bootstrap falls back to.
//   source  — `npm start` from a clone. Fast-forwards the clone from main, runs
//             `npm install` if the dependencies moved, and relaunches. Only on a clean
//             `main` checkout: this may be someone's working copy on another branch,
//             and an update must never merge into, or move, their work.
//   manual  — anything else (an unpacked folder that is not a clone): the releases page.
const { compareVersions, pickReleaseAsset, findInstallerIn } = require('./lib/self-update');
const sboot = require('./lib/source-boot');
const UPDATE_REPO = 'PetrosGiannopoulos/GitGood';
const UPDATE_GIT_URL = `https://github.com/${UPDATE_REPO}.git`;
const UPDATE_RELEASES_PAGE = `https://github.com/${UPDATE_REPO}/releases`;

// What src/main/bootstrap.js decided at startup. Absent only if main.js was started
// directly rather than through the bootstrap.
function bootInfo() {
  return global.__gitgoodBoot || { enabled: false, method: 'bundled', shellVersion: app.getVersion(), bundledDir: app.getAppPath(), root: null };
}

function updateShellPkg() {
  return JSON.parse(fs.readFileSync(path.join(app.getAppPath(), 'package.json'), 'utf8'));
}

async function updateFetchJson(url) {
  const res = await fetch(url, { headers: { 'User-Agent': 'GitGood', 'Accept': 'application/vnd.github+json' } });
  if (res.status === 403 || res.status === 429) throw new Error('GitHub is rate-limiting update checks from this network. Try again in an hour.');
  if (!res.ok) throw new Error(`GitHub answered ${res.status} for ${url}`);
  return res.json();
}

function updateSourceGit() {
  return simpleGit({ baseDir: app.getAppPath(), ...SG_OPTS });
}

async function updateRemoteMain() {
  const line = (await simpleGit({ baseDir: os.tmpdir(), ...SG_OPTS }).raw(['ls-remote', UPDATE_GIT_URL, 'refs/heads/main'])).trim();
  return line.split(/\s+/)[0] || '';
}

async function updateCheck() {
  const boot = bootInfo();
  if (!app.isPackaged && !boot.enabled) {
    if (fs.existsSync(path.join(app.getAppPath(), '.git'))) return updateCheckClone();
    const pkg = await updateFetchJson(`https://raw.githubusercontent.com/${UPDATE_REPO}/main/package.json`);
    const latest = String(pkg.version || '');
    return { mode: 'manual', current: app.getVersion(), latest, page: UPDATE_RELEASES_PAGE, updateAvailable: compareVersions(latest, app.getVersion()) > 0 };
  }
  return updateCheckApp(boot);
}

async function updateCheckClone() {
  const current = app.getVersion();
  // raw.githubusercontent, not the contents API: the file is all we need, and it does not
  // spend the unauthenticated API budget (60 an hour).
  const pkg = await updateFetchJson(`https://raw.githubusercontent.com/${UPDATE_REPO}/main/package.json`);
  const latest = String(pkg.version || '');
  const out = { mode: 'source', current, latest, page: UPDATE_RELEASES_PAGE, updateAvailable: false };
  const g = updateSourceGit();
  const head = (await g.revparse(['HEAD'])).trim();
  const branch = (await g.revparse(['--abbrev-ref', 'HEAD'])).trim();
  const remoteHead = await updateRemoteMain();
  out.updateAvailable = !!remoteHead && remoteHead !== head;
  out.headShort = head.slice(0, 7);
  out.remoteShort = remoteHead.slice(0, 7);
  if (out.updateAvailable) {
    if (branch !== 'main') {
      out.blocked = `This copy runs from a source checkout on "${branch}". Updating only fast-forwards a checkout of main, so your branch is left alone — switch to main to update here.`;
    } else if ((await g.raw(['status', '--porcelain', '--untracked-files=no'])).trim()) {
      out.blocked = 'The source checkout has uncommitted changes. Commit or stash them first — an update never touches them.';
    }
  }
  return out;
}

// Both methods are worked out on every check, so the renderer can offer the choice. Each
// is { newer, ok, blocked }: `newer` = it would bring something this copy doesn't have,
// `ok` = it can actually be done here, `blocked` = why not.
async function updateCheckApp(boot) {
  const remoteSha = await updateRemoteMain();
  if (!remoteSha) throw new Error('GitHub did not report a main branch for ' + UPDATE_REPO);
  // Read at the commit ls-remote named, not at "main": raw.githubusercontent caches a
  // branch path for minutes, and the two answers must describe the same commit.
  const pkg = await updateFetchJson(`https://raw.githubusercontent.com/${UPDATE_REPO}/${remoteSha}/package.json`);
  const latest = String(pkg.version || '');
  const runningSource = boot.method === 'source';
  const state = boot.root ? sboot.readBootState(boot.root) : { bad: [] };
  const lf = boot.lastFailure;
  const out = {
    mode: 'app', running: boot.method,
    current: runningSource ? boot.version : boot.shellVersion, shellVersion: boot.shellVersion,
    commitShort: runningSource ? boot.commit.slice(0, 7) : null,
    latest, remoteShort: remoteSha.slice(0, 7), page: UPDATE_RELEASES_PAGE,
    bootNote: boot.note || null,
    lastFailure: lf ? { commitShort: String(lf.commit || '').slice(0, 7), error: String(lf.error || '').split('\n')[0] } : null,
    canUseInstalled: runningSource
  };

  // An installed build records no commit, so against it "newer" can only mean a newer
  // version. A source copy knows its commit, so any movement of main counts.
  const bs = { newer: runningSource ? remoteSha !== boot.commit : compareVersions(latest, boot.shellVersion) > 0, ok: false, blocked: null };
  const compat = sboot.sourceCompatibility(updateShellPkg(), pkg, process.versions.electron);
  if (!compat.ok) bs.blocked = compat.reason[0].toUpperCase() + compat.reason.slice(1) + '.';
  else if (state.bad.includes(remoteSha)) bs.blocked = `main @${out.remoteShort} failed to start on this machine. Waiting for a newer commit, or use the installer.`;
  bs.ok = bs.newer && !bs.blocked;
  bs.firstFetch = !!boot.root && !fs.existsSync(path.join(boot.root, 'repo.git', 'HEAD'));

  const inst = { newer: compareVersions(latest, boot.shellVersion) > 0, ok: false, blocked: null, asset: null, manual: false };
  if (inst.newer) {
    if (!app.isPackaged) inst.blocked = 'Only an installed copy can run the installer.';
    else if (process.platform !== 'win32') { inst.manual = true; inst.blocked = 'Releases only carry the Windows installer — download this platform\'s build from the releases page.'; }
    else {
      try {
        const releases = await updateFetchJson(`https://api.github.com/repos/${UPDATE_REPO}/releases?per_page=20`);
        inst.asset = pickReleaseAsset(releases, latest);
        if (!inst.asset) inst.blocked = `main is at ${latest}, but no installer for it has been published yet.`;
      } catch (e) {
        // The release list costs API budget the bootstrap doesn't need; a refusal here
        // must not hide the other method.
        inst.blocked = e.message;
      }
    }
    inst.ok = !inst.blocked;
  }
  out.bootstrap = bs;
  out.installer = inst;
  // While running main's source, a newer installer only refreshes the fallback — it is
  // offered, but it doesn't make this copy out of date.
  out.updateAvailable = bs.newer || (!runningSource && inst.newer);
  return out;
}

ipcMain.handle('update:check', wrap(updateCheck));

ipcMain.handle('update:install', wrap(async (_, opts) => {
  const method = opts && opts.method;
  const info = await updateCheck();
  if (info.mode === 'source') return updateInstallClone(info);
  if (info.mode !== 'app') throw new Error('This build cannot update itself. Download the latest release from ' + UPDATE_RELEASES_PAGE);
  if (method === 'bootstrap') return updateInstallBootstrap(info);
  if (method === 'installer') return updateInstallInstaller(info);
  throw new Error('Choose how to update: from main, or with the installer.');
}));

// Back to the installed code: forget the current source (its files stay until the next
// update prunes them) and relaunch.
ipcMain.handle('update:useInstalled', wrap(async () => {
  const boot = bootInfo();
  if (boot.method !== 'source') throw new Error('GitGood is already running the installed version.');
  const s = sboot.readBootState(boot.root);
  s.current = null;
  sboot.writeBootState(boot.root, s);
  setTimeout(() => { app.relaunch(); app.exit(0); }, 400);
  return { relaunching: true, version: boot.shellVersion };
}));

async function updateInstallClone(info) {
  if (!info.updateAvailable) throw new Error(`GitGood ${info.current} is already the latest.`);
  if (info.blocked) throw new Error(info.blocked);
  const { spawn } = require('child_process');
  // A progress-reporting instance for the pull only, relabelled so the About panel's bar
  // (which listens for method 'Update') shows it as one step of the update.
  const g = simpleGit({
    baseDir: app.getAppPath(), ...SG_OPTS,
    progress({ stage, progress, processed, total }) {
      emitOpProgress({ method: 'Update', stage: `Pulling main (${stage})`, progress, processed, total, active: true });
    }
  });
  const before = (await g.revparse(['HEAD'])).trim();
  emitOpProgress({ method: 'Update', stage: 'Pulling main' });
  // --ff-only: a clone with local commits on main is refused rather than merged into.
  await g.raw(['pull', '--ff-only', UPDATE_GIT_URL, 'main']);
  const after = (await g.revparse(['HEAD'])).trim();
  const depsMoved = (await g.raw(['diff', '--name-only', before, after, '--', 'package.json', 'package-lock.json'])).trim();
  if (depsMoved) {
    emitOpProgress({ method: 'Update', stage: 'npm install' });
    await new Promise((resolve, reject) => {
      const p = spawn('npm', ['install'], { cwd: app.getAppPath(), shell: true, windowsHide: true });
      let err = '';
      p.stderr.on('data', d => { err = (err + d).slice(-4000); });
      p.on('error', reject);
      p.on('close', code => code === 0 ? resolve()
        : reject(new Error('The source was updated, but npm install failed. Run it by hand, then restart GitGood.\n\n' + err)));
    });
  }
  emitOpProgress({ active: false, done: true });
  setTimeout(() => { app.relaunch(); app.exit(0); }, 600);
  return { mode: 'source', version: info.latest, relaunching: true };
}

// Fetch → export → point state.json at it → relaunch. The bare repository keeps the last
// fetch, so the next one transfers only what changed. The running version's folder is
// never touched; the export goes to a temp folder renamed into place only once complete,
// so an interrupted update leaves the old state.json pointing at a whole tree.
async function updateInstallBootstrap(info) {
  const bs = info.bootstrap;
  if (bs.blocked) throw new Error(bs.blocked);
  if (!bs.newer) throw new Error(`Already running the latest of main (${info.remoteShort}).`);
  const boot = bootInfo();
  const root = boot.root;
  if (!root) throw new Error('The bootstrap is not active in this copy.');
  const repo = path.join(root, 'repo.git');
  fs.mkdirSync(root, { recursive: true });
  if (!fs.existsSync(path.join(repo, 'HEAD'))) {
    fs.rmSync(repo, { recursive: true, force: true });
    await simpleGit({ baseDir: root, ...SG_OPTS }).raw(['init', '--bare', '--quiet', repo]);
  }
  const g = simpleGit({
    baseDir: repo, ...SG_OPTS,
    progress({ stage, progress, processed, total }) {
      emitOpProgress({ method: 'Update', stage: `Fetching main (${stage})`, progress, processed, total, active: true });
    }
  });
  emitOpProgress({ method: 'Update', stage: 'Fetching main' });
  // `+`: with --depth 1 the new commit's parent isn't present, so git can't prove a
  // fast-forward. A private ref, so nothing reads it as a branch.
  await g.raw(['fetch', '--depth', '1', '--no-tags', UPDATE_GIT_URL, '+refs/heads/main:refs/gitgood/main']);
  const sha = (await g.revparse(['refs/gitgood/main'])).trim();
  const short = sha.slice(0, 7);

  // main may have moved since the check, so the commit actually fetched is judged again.
  let pkg;
  try { pkg = JSON.parse(await g.raw(['show', `${sha}:package.json`])); }
  catch (e) { throw new Error(`main @${short} has no readable package.json, so it was not installed.`); }
  const compat = sboot.sourceCompatibility(updateShellPkg(), pkg, process.versions.electron);
  if (!compat.ok) throw new Error(`main moved since the check, and @${short} ${compat.reason.replace(/^main /, '')}. Use the installer instead.`);
  const state = sboot.readBootState(root);
  if (state.bad.includes(sha)) throw new Error(`main @${short} failed to start on this machine before. Waiting for a newer commit.`);
  if (boot.method === 'source' && sha === boot.commit) throw new Error(`Already running the latest of main (${short}).`);

  const name = sboot.versionDirName(sha);
  const versions = path.join(root, 'versions');
  const dir = path.join(versions, name);
  fs.mkdirSync(versions, { recursive: true });
  if (!fs.existsSync(path.join(dir, sboot.SOURCE_MARKER))) {
    emitOpProgress({ method: 'Update', stage: 'Unpacking' });
    const tmp = path.join(versions, `${name}.tmp-${process.pid}`);
    const tarFile = path.join(root, `export-${process.pid}.tar`);
    fs.rmSync(tmp, { recursive: true, force: true });
    fs.mkdirSync(tmp);
    try {
      await g.raw(['archive', '--format=tar', '-o', tarFile, sha]);
      const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
      await new Promise((resolve, reject) => require('child_process').execFile(tar, ['-xf', tarFile, '-C', tmp], { windowsHide: true },
        (err, _o, stderr) => err ? reject(new Error('Could not unpack main: ' + (stderr || err.message))) : resolve()));
      if (!fs.existsSync(path.join(tmp, sboot.SOURCE_MAIN))) throw new Error(`main @${short} has no ${sboot.SOURCE_MAIN.replace(/\\/g, '/')}, so it was not installed.`);
      fs.writeFileSync(path.join(tmp, sboot.SOURCE_MARKER), JSON.stringify({ commit: sha, version: pkg.version, fetchedAt: new Date().toISOString() }, null, 2));
      fs.rmSync(dir, { recursive: true, force: true });
      fs.renameSync(tmp, dir);
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    } finally {
      fs.rmSync(tarFile, { force: true });
    }
  }

  state.current = { commit: sha, version: String(pkg.version || ''), dir: `versions/${name}`, fetchedAt: new Date().toISOString() };
  state.attempts = { [sha]: 0 };
  state.bad = state.bad.slice(-20);
  sboot.writeBootState(root, state);

  try {
    const running = boot.method === 'source' && boot.sourceDir ? path.basename(boot.sourceDir) : null;
    for (const n of sboot.versionDirsToPrune(fs.readdirSync(versions), [name, running])) {
      try { fs.rmSync(path.join(versions, n), { recursive: true, force: true }); } catch (e) { /* next time */ }
    }
  } catch (e) { /* pruning is housekeeping */ }

  emitOpProgress({ method: 'Update', stage: 'Restarting', progress: 100 });
  emitOpProgress({ active: false, done: true });
  setTimeout(() => { app.relaunch(); app.exit(0); }, 600);
  return { mode: 'bootstrap', version: String(pkg.version || ''), commitShort: short, relaunching: true };
}

async function updateInstallInstaller(info) {
  const inst = info.installer;
  if (!inst.newer) throw new Error(`The installed app is already v${info.shellVersion}.`);
  if (inst.blocked) throw new Error(inst.blocked);
  const { spawn, execFile } = require('child_process');

  // Download the release asset, reporting on the shared op:progress channel. fetch()
  // follows GitHub's redirect to its download host; no token is involved.
  const a = inst.asset;
  const dir = path.join(os.tmpdir(), 'gitgood-update', info.latest);
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, path.basename(a.name));
  emitOpProgress({ method: 'Update', stage: 'Connecting' });
  const res = await fetch(a.url, { headers: { 'User-Agent': 'GitGood' } });
  if (!res.ok || !res.body) throw new Error(`Downloading ${a.name} failed (${res.status}).`);
  const total = Number(res.headers.get('content-length')) || a.size || 0;
  const { Readable, Transform } = require('stream');
  const { pipeline } = require('stream/promises');
  let got = 0, lastPct = -1;
  const meter = new Transform({
    transform(chunk, _enc, cb) {
      got += chunk.length;
      const pct = total ? Math.floor(got * 100 / total) : 0;
      if (pct !== lastPct) { lastPct = pct; emitOpProgress({ method: 'Update', stage: 'Downloading', progress: pct, processed: got, total }); }
      cb(null, chunk);
    }
  });
  await pipeline(Readable.fromWeb(res.body), meter, fs.createWriteStream(file));
  if (total && got !== total) throw new Error(`The download of ${a.name} stopped early (${got} of ${total} bytes).`);

  let installer = file;
  if (a.zipped) {
    // Windows' own tar (bsdtar) reads zip, so no unzip dependency is needed.
    emitOpProgress({ method: 'Update', stage: 'Extracting' });
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    await new Promise((resolve, reject) => execFile(tar, ['-xf', file, '-C', dir], { windowsHide: true },
      (err, _o, stderr) => err ? reject(new Error('Could not extract the update: ' + (stderr || err.message))) : resolve()));
    const found = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p); else found.push(p);
      }
    };
    walk(dir);
    installer = findInstallerIn(found);
    if (!installer) throw new Error(`No installer was found inside ${a.name}.`);
  }
  emitOpProgress({ method: 'Update', stage: 'Starting installer', progress: 100 });

  // The installer replaces files this process holds open, so GitGood quits once it has
  // started it. Detached + unref, or quitting would take the installer down with it.
  // Quit only after 'spawn': if antivirus or policy refuses to start it, GitGood used to
  // close anyway and leave nothing on screen.
  await new Promise((resolve, reject) => {
    const p = spawn(installer, [], { detached: true, stdio: 'ignore' });
    p.once('error', (e) => reject(new Error(`The installer could not be started (${e.code || e.message}). It is saved at ${installer} — run it by hand.`)));
    p.once('spawn', () => { p.unref(); resolve(); });
  });
  emitOpProgress({ active: false, done: true });
  setTimeout(() => app.quit(), 800);
  return { mode: 'installer', version: info.latest };
}

// ============================================
// DEBUG TOOLKIT (commit menu → "Debug from here…")
// ============================================
// `debug:*` here, `23-debug-toolkit.js` in the renderer, pure half `lib/unity-debug.js`
// (tested in test/unity-debug.test.js). Start is the commit that was right-clicked, End is
// typed (HEAD by default). Everything except the bisect and the headless Unity run is a
// read-only git query whose argv is built in the lib — the renderer names a query and its
// inputs, never a command line.
const ud = require('./lib/unity-debug');

// One long-running job at a time (a headless Unity run or a bisect). Its output is kept so
// a dialog closed and reopened mid-run can show what already happened.
let debugJob = null;   // { kind, proc, canceled, output, startedAt, repo, info }
let debugLastTmp = null;

function debugSend(payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    try { mainWindow.webContents.send('debug:output', payload); } catch (e) {}
  }
}

// A process tree, not just the process: git bisect run → sh → Electron step → Unity.
// Killing git alone would leave Unity running and holding the project's lock.
function killTree(proc) {
  if (!proc || proc.exitCode !== null) return;
  const { spawn } = require('child_process');
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true }); } catch (e) {}
  } else {
    try { process.kill(-proc.pid, 'SIGTERM'); } catch (e) { try { proc.kill('SIGTERM'); } catch (_) {} }
  }
}
app.on('will-quit', () => { if (debugJob) killTree(debugJob.proc); });

// git with stdout capped and stderr kept, for the queries: their output goes straight into
// the dialog, so a runaway `log -p` must stop rather than fill the main process.
function gitCapture(args, maxBytes) {
  return new Promise((resolve, reject) => {
    const { spawn } = require('child_process');
    const proc = spawn('git', ['-c', 'core.quotePath=false', ...args], {
      cwd: currentRepoPath,
      env: Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat' }),
      windowsHide: true
    });
    const bufs = [];
    let got = 0, truncated = false, err = '';
    proc.stdout.on('data', d => {
      if (truncated) return;
      bufs.push(d); got += d.length;
      if (got >= maxBytes) { truncated = true; proc.kill(); }
    });
    proc.stderr.on('data', d => { if (err.length < 8192) err += String(d); });
    proc.on('error', reject);
    proc.on('close', code => resolve({ out: Buffer.concat(bufs).toString('utf8').slice(0, maxBytes), err, code, truncated }));
  });
}

async function debugResolve(ref) {
  const r = ud.safeRef(ref || 'HEAD');
  const res = await gitRun(['rev-parse', '--verify', '--quiet', `${r}^{commit}`]);
  const hash = (res.out || '').trim();
  if (res.code !== 0 || !/^[0-9a-f]{40}$/.test(hash)) throw new Error(`"${r}" is not a commit, branch or tag in this repository.`);
  return hash;
}

async function debugCommitInfo(hash) {
  const out = (await gitRun(['show', '-s', '--format=%H%x1f%h%x1f%s%x1f%an%x1f%aI', hash])).out.trim();
  const [h, short, subject, author, date] = out.split('\x1f');
  return { hash: h, short, subject, author, date };
}

// merge-base answers on stdout, so it is safe where `--is-ancestor` (exit code only) is
// not — see the submodule notes in CLAUDE.md.
async function debugIsAncestor(a, b) {
  return (await gitRun(['merge-base', a, b])).out.trim() === a;
}

async function debugRangeFacts(startRef, endRef) {
  const start = await debugResolve(startRef);
  const end = await debugResolve(endRef);
  let relation = 'unrelated', older = null, newer = null;
  if (start === end) relation = 'same';
  else if (await debugIsAncestor(start, end)) { relation = 'start-older'; older = start; newer = end; }
  else if (await debugIsAncestor(end, start)) { relation = 'end-older'; older = end; newer = start; }
  let count = 0;
  if (older) count = parseInt((await gitRun(['rev-list', '--count', `${older}..${newer}`])).out.trim(), 10) || 0;
  return { start, end, relation, older, newer, count };
}

ipcMain.handle('debug:range', wrap(async (_, o) => {
  ensureGit();
  const f = await debugRangeFacts(o && o.start, o && o.end);
  return Object.assign(f, {
    startInfo: await debugCommitInfo(f.start),
    endInfo: await debugCommitInfo(f.end),
    steps: ud.bisectStepsEstimate(f.count)
  });
}));

// Scripts and refs for the dialog's pickers.
ipcMain.handle('debug:catalog', wrap(async () => {
  ensureGit();
  const files = (await gitCapture(['ls-files', '-z', '--', '*.cs'], 4 * 1024 * 1024)).out.split('\0').filter(Boolean);
  const refs = (await gitRun(['for-each-ref', '--format=%(refname:short)', '--count=600', 'refs/heads', 'refs/tags', 'refs/remotes'])).out
    .split('\n').map(s => s.trim()).filter(s => s && !/\/HEAD$/.test(s));
  return { scripts: files.slice(0, 6000), scriptCount: files.length, refs };
}));

ipcMain.handle('debug:query', wrap(async (_, o) => {
  ensureGit();
  const p = Object.assign({}, o || {});
  if (p.kind === 'method') {
    const attrFile = path.join(os.tmpdir(), `gitgood-csharp-attr-${process.pid}`);
    fs.writeFileSync(attrFile, '*.cs diff=csharp\n', 'utf8');
    p.attributesFile = attrFile.replace(/\\/g, '/');
  }
  let args = ud.debugQueryArgs(p.kind, p);
  let r = await gitCapture(args, 3 * 1024 * 1024);
  // A git built without PCRE refuses -P outright; POSIX ERE is the next best thing.
  if (p.kind === 'grep' && r.code !== 0 && /USE_LIBPCRE|Perl-compatible/i.test(r.err || '')) {
    args = ud.debugQueryArgs(p.kind, Object.assign({}, p, { engine: 'E' }));
    r = await gitCapture(args, 3 * 1024 * 1024);
  }
  // grep exits 1 for "nothing found" and says nothing; anything else on stderr is an error.
  if (r.code !== 0 && !r.out && !(p.kind === 'grep' && r.code === 1 && !r.err.trim())) {
    throw new Error(r.err.trim() || `git exited ${r.code}`);
  }
  // The command as the user could type it: without the colour flag and the temp file.
  const shown = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-c' && /^core\.attributesFile=/.test(args[i + 1] || '')) { i++; continue; }
    if (args[i] === '--color=always' || /^--format=/.test(args[i])) continue;
    shown.push(/[\s*?|()\\]/.test(args[i]) ? `'${args[i]}'` : args[i]);
  }
  return { text: r.out, truncated: r.truncated, command: 'git ' + shown.join(' ') };
}));

// ---- Unity projects & editors ----------------------------------------------------------

function debugInstalledEditors() {
  const installed = {};
  let secondary = null;
  try {
    const cfg = ud.hubSecondaryConfigPath(process.platform, process.env);
    if (cfg && fs.existsSync(cfg)) {
      const v = JSON.parse(fs.readFileSync(cfg, 'utf8'));
      if (typeof v === 'string' && v.trim()) secondary = v.trim();
    }
  } catch (e) {}
  for (const root of ud.hubEditorRoots(process.platform, process.env, secondary)) {
    let names = [];
    try { names = fs.readdirSync(root); } catch (e) { continue; }
    for (const n of names) {
      const exe = ud.editorExeIn(path.join(root, n), process.platform);
      if (!installed[n] && fs.existsSync(exe)) installed[n] = exe;
    }
  }
  return installed;
}

// Unity takes an exclusive lock on Temp/UnityLockfile while a project is open (Windows).
// Elsewhere the file's existence is all there is, and a crash leaves it behind, so it is
// reported as "maybe" — a warning, not a refusal.
function debugProjectLock(projDir) {
  const lock = path.join(projDir, 'Temp', 'UnityLockfile');
  if (!fs.existsSync(lock)) return 'no';
  if (process.platform !== 'win32') return 'maybe';
  try { fs.closeSync(fs.openSync(lock, 'r+')); return 'no'; }
  catch (e) { return /EBUSY|EPERM|EACCES/.test(e.code || e.message) ? 'yes' : 'maybe'; }
}

async function debugUnityProjects() {
  const tracked = (await gitCapture(['ls-files', '-z', '--', '*ProjectSettings/ProjectVersion.txt'], 1024 * 1024)).out
    .split('\0').filter(Boolean);
  const tail = 'ProjectSettings/ProjectVersion.txt';
  const prefixes = tracked.map(p => p.slice(0, p.length - tail.length)).filter(p => p === '' || p.endsWith('/'));
  if (!prefixes.length && fs.existsSync(path.join(currentRepoPath, 'ProjectSettings', 'ProjectVersion.txt'))) prefixes.push('');
  return prefixes.slice(0, 20).map(prefix => {
    const dir = path.join(currentRepoPath, prefix);
    const read = (f) => { try { return fs.readFileSync(path.join(dir, 'ProjectSettings', f), 'utf8'); } catch (e) { return ''; } };
    return {
      prefix,
      version: ud.parseProjectVersion(read('ProjectVersion.txt')),
      identity: ud.parseProjectIdentity(read('ProjectSettings.asset')),
      locked: debugProjectLock(dir)
    };
  });
}

function debugEditorFor(version, installed) {
  const override = loadSettings().unityEditorPath;
  if (override && fs.existsSync(override)) return { path: override, source: 'chosen' };
  if (version && installed[version]) return { path: installed[version], source: 'hub' };
  return null;
}

async function debugUnityInfo() {
  const installed = debugInstalledEditors();
  const projects = await debugUnityProjects();
  return {
    projects: projects.map(p => Object.assign(p, { editor: debugEditorFor(p.version, installed) })),
    installed,
    override: loadSettings().unityEditorPath || null
  };
}

ipcMain.handle('debug:unityInfo', wrap(async () => { ensureGit(); return debugUnityInfo(); }));

ipcMain.handle('debug:setUnityEditor', wrap(async () => {
  ensureGit();
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Locate the Unity editor',
    properties: ['openFile'],
    filters: process.platform === 'win32' ? [{ name: 'Unity editor (Unity.exe)', extensions: ['exe'] }] : []
  });
  if (r.canceled || !r.filePaths[0]) return debugUnityInfo();
  let p = r.filePaths[0];
  // A macOS .app bundle picked in the dialog → the binary inside it.
  if (/\.app$/i.test(p)) p = path.join(p, 'Contents', 'MacOS', 'Unity');
  if (!fs.existsSync(p)) throw new Error(`${p} does not exist.`);
  const s = loadSettings(); s.unityEditorPath = p; saveSettings(s);
  return debugUnityInfo();
}));

ipcMain.handle('debug:clearUnityEditor', wrap(async () => {
  ensureGit();
  const s = loadSettings(); delete s.unityEditorPath; saveSettings(s);
  return debugUnityInfo();
}));

// ---- Unity suspects ---------------------------------------------------------------------

async function debugShowAt(rev, p) {
  const r = await gitCapture(['show', `${rev}:${p}`], 256 * 1024);
  return r.code === 0 ? r.out : null;
}

// Scenes/prefabs/assets at `rev` (or on disk when rev is null) that reference a GUID,
// with how many times. git grep prints "<rev>:<path>:<count>" at a rev, "<path>:<count>"
// in the working tree.
async function debugGuidUsers(rev, guid) {
  const args = ['grep', '-c', '-F', '-e', `guid: ${guid}`];
  if (rev) args.push(rev);
  args.push('--', '*.unity', '*.prefab', '*.asset', '*.controller', '*.overrideController', '*.playable');
  const r = await gitCapture(args, 2 * 1024 * 1024);
  return r.out.split('\n').filter(Boolean).map(line => {
    const rest = rev && line.startsWith(rev + ':') ? line.slice(rev.length + 1) : line;
    const m = /^(.*):(\d+)$/.exec(rest);
    return m ? { path: m[1], count: parseInt(m[2], 10) } : null;
  }).filter(Boolean);
}

async function debugMetaFindings(start, end) {
  const ns = await gitCapture(['diff', '--name-status', '-z', '-M', '--no-ext-diff', start, end, '--', '*.cs', '*.cs.meta'], 8 * 1024 * 1024);
  const changes = ud.parseNameStatusZ(ns.out);
  const metaStart = {}, metaEnd = {};
  let reads = 0;
  for (const c of changes) {
    if (reads > 600) break;
    const p = c.path;
    if (/\.cs\.meta$/i.test(p) && c.status !== 'A' && c.status !== 'D') {
      metaStart[c.oldPath || p] = await debugShowAt(start, c.oldPath || p);
      metaEnd[p] = await debugShowAt(end, p);
      reads += 2;
    } else if (/\.cs$/i.test(p) && c.status === 'D') {
      metaStart[p + '.meta'] = await debugShowAt(start, p + '.meta');
      reads += 1;
    } else if (/\.cs$/i.test(p) && c.status === 'R') {
      metaStart[c.oldPath + '.meta'] = await debugShowAt(start, c.oldPath + '.meta');
      metaEnd[p + '.meta'] = await debugShowAt(end, p + '.meta');
      reads += 2;
    }
  }
  // Did each added script get its .meta committed by End? One cat-file pass: it answers
  // one line per input line, in order ("… missing" when absent). ls-tree would not do —
  // its paths are literal, a '*.cs.meta' pattern matches nothing (verified).
  const added = changes.filter(c => c.status === 'A' && /\.cs$/i.test(c.path) && !/\n/.test(c.path)).map(c => c.path);
  const metasAtEnd = new Set();
  if (added.length) {
    const r = await gitRun(['cat-file', '--batch-check'], null, 60000, added.map(p => `${end}:${p}.meta`).join('\n') + '\n');
    r.out.split('\n').slice(0, added.length).forEach((line, i) => { if (!/ missing$/.test(line)) metasAtEnd.add(added[i] + '.meta'); });
  }
  const findings = ud.scriptMetaFindings(changes, metaStart, metaEnd, p => metasAtEnd.has(p + '.meta'));
  // Who is affected: for a lost GUID, the scenes and prefabs at End that still name it.
  let lookups = 0;
  for (const f of findings) {
    if ((f.kind === 'guid' || f.kind === 'deleted') && f.guid && lookups++ < 40) {
      f.users = (await debugGuidUsers(end, f.guid)).slice(0, 50);
    }
  }
  return findings;
}

async function debugEditorLeaks() {
  // Editor-only assemblies: an .asmdef whose includePlatforms is exactly ["Editor"]. Read
  // as JSON rather than grepped, since the array is usually split across lines.
  const asmdefs = (await gitCapture(['ls-files', '-z', '--', '*.asmdef'], 2 * 1024 * 1024)).out.split('\0').filter(Boolean);
  const editorDirs = [];
  for (const a of asmdefs.slice(0, 500)) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(currentRepoPath, a), 'utf8').replace(/^﻿/, ''));
      const inc = j.includePlatforms || [];
      if (inc.length === 1 && inc[0] === 'Editor') {
        const d = path.posix.dirname(a);
        editorDirs.push(d === '.' ? '' : d);
      }
    } catch (e) {}
  }
  const r = await gitCapture(['grep', '-l', '-I', '-E', '-e', '\\bUnityEditor\\b', '--', '*.cs'], 4 * 1024 * 1024);
  const files = r.out.split('\n').map(s => s.trim()).filter(Boolean).filter(p => !ud.isEditorOnlyPath(p, editorDirs));
  const out = [];
  for (const f of files.slice(0, 400)) {
    let text;
    try { text = fs.readFileSync(path.join(currentRepoPath, f), 'utf8'); } catch (e) { continue; }
    const leaks = ud.editorLeaks(text);
    if (leaks.length) out.push({ path: f, lines: leaks.slice(0, 20) });
  }
  return { files: out, scanned: files.length, editorAsmdefs: editorDirs.length };
}

ipcMain.handle('debug:suspects', wrap(async (_, o) => {
  ensureGit();
  o = o || {};
  const checks = new Set(o.checks || []);
  const prefix = o.prefix || '';
  const sections = [];
  let start = null, end = null;
  if (['versions', 'settings', 'metas', 'renames'].some(c => checks.has(c))) {
    start = await debugResolve(o.start);
    end = await debugResolve(o.end);
  }
  const run = async (id, title, fn) => {
    try { sections.push(Object.assign({ id, title }, await fn())); }
    catch (e) { sections.push({ id, title, error: e.message || String(e) }); }
  };
  if (checks.has('versions')) await run('versions', 'Unity & package versions', async () => {
    const r = await gitCapture(ud.debugQueryArgs('versions', { start, end, prefix }), 2 * 1024 * 1024);
    return { text: r.out, truncated: r.truncated };
  });
  if (checks.has('metas')) await run('metas', 'Script GUIDs, missing scripts & execution order', async () =>
    ({ findings: await debugMetaFindings(start, end) }));
  if (checks.has('renames')) await run('renames', 'Renamed serialized fields', async () => {
    const r = await gitCapture(['diff', '-U1', '--no-color', '--no-ext-diff', '--no-textconv', start, end, '--', '*.cs'], 24 * 1024 * 1024);
    return { renames: ud.findSerializedRenames(r.out), truncated: r.truncated };
  });
  if (checks.has('settings')) await run('settings', 'Project settings', async () => {
    const r = await gitCapture(ud.debugQueryArgs('settings', { start, end, prefix }), 2 * 1024 * 1024);
    return { text: r.out, truncated: r.truncated };
  });
  if (checks.has('leaks')) await run('leaks', 'Editor-only code that breaks builds', async () =>
    ({ leaks: await debugEditorLeaks() }));
  return { sections };
}));

// Which scenes/prefabs use this script? GUID from its .meta at End (or on disk).
ipcMain.handle('debug:scriptUsers', wrap(async (_, o) => {
  ensureGit();
  o = o || {};
  const file = String(o.file || '').trim().replace(/\.meta$/i, '');
  if (!file) throw new Error('Choose a script.');
  const rev = o.end ? await debugResolve(o.end) : null;
  let meta = rev ? await debugShowAt(rev, file + '.meta') : null;
  if (meta == null) { try { meta = fs.readFileSync(path.join(currentRepoPath, file + '.meta'), 'utf8'); } catch (e) { meta = null; } }
  const guid = ud.parseScriptMeta(meta).guid;
  if (!guid) throw new Error(`${file}.meta was not found — without it the script has no GUID to look for.`);
  return { guid, users: await debugGuidUsers(rev, guid) };
}));

// ---- Unity logs -------------------------------------------------------------------------

ipcMain.handle('debug:pickLogFile', wrap(async () => {
  const r = await dialog.showOpenDialog(mainWindow, {
    title: 'Open a log file', properties: ['openFile'],
    filters: [{ name: 'Logs', extensions: ['log', 'txt'] }, { name: 'All files', extensions: ['*'] }]
  });
  return (r.canceled || !r.filePaths[0]) ? null : r.filePaths[0];
}));

ipcMain.handle('debug:unityLog', wrap(async (_, o) => {
  o = o || {};
  let file = null;
  if (o.which === 'custom') file = o.path;
  else {
    let identity = null;
    if (/^player/.test(o.which || '') && currentRepoPath) {
      try { identity = ud.parseProjectIdentity(fs.readFileSync(path.join(currentRepoPath, o.prefix || '', 'ProjectSettings', 'ProjectSettings.asset'), 'utf8')); }
      catch (e) { identity = null; }
    }
    file = ud.unityLogPath(o.which || 'editor', process.platform, process.env, identity);
    if (!file) {
      if (/^player/.test(o.which || '')) throw new Error('The Player log\'s folder is named after the project\'s company and product, and ProjectSettings.asset could not be read to find them.');
      throw new Error('Could not work out where Unity keeps that log on this system.');
    }
  }
  if (!file || !fs.existsSync(file)) return { path: file, exists: false };
  const st = fs.statSync(file);
  const MAX = 6 * 1024 * 1024;   // the end of the log is what matters; Editor.log grows all session
  const from = Math.max(0, st.size - MAX);
  const fd = fs.openSync(file, 'r');
  let text;
  try {
    const buf = Buffer.alloc(st.size - from);
    fs.readSync(fd, buf, 0, buf.length, from);
    text = buf.toString('utf8');
  } finally { fs.closeSync(fd); }
  if (from > 0) text = text.slice(text.indexOf('\n') + 1);
  const base = { path: file, exists: true, size: st.size, mtime: st.mtimeMs, truncated: from > 0 };
  if (o.mode === 'all') {
    const needle = String(o.filter || '').toLowerCase();
    let lines = text.replace(/\r/g, '').split('\n');
    if (needle) lines = lines.filter(l => l.toLowerCase().includes(needle));
    return Object.assign(base, { text: lines.slice(-3000).join('\n'), lineCount: lines.length });
  }
  return Object.assign(base, { blocks: ud.filterUnityLog(text, { warnings: o.mode === 'warnings', filter: o.filter }) });
}));

// ---- Headless Unity run (compile check / tests) on the working tree --------------------

function debugTmpDir(tag) {
  if (debugLastTmp) { try { fs.rmSync(debugLastTmp, { recursive: true, force: true }); } catch (e) {} }
  debugLastTmp = fs.mkdtempSync(path.join(os.tmpdir(), `gitgood-${tag}-`));
  return debugLastTmp;
}

async function debugPickProject(prefix) {
  const info = await debugUnityInfo();
  if (!info.projects.length) throw new Error('No Unity project was found in this repository (no ProjectSettings/ProjectVersion.txt).');
  const proj = info.projects.find(p => p.prefix === (prefix || '')) || info.projects[0];
  if (!proj.editor) {
    throw new Error(`Unity ${proj.version || '(unknown version)'} is not installed through Unity Hub on this machine. Use "Locate Unity…" to point GitGood at an editor.`);
  }
  if (proj.locked === 'yes') throw new Error('Unity has this project open. Close the Editor first — a headless run cannot open a project that is already open.');
  return { proj, info };
}

ipcMain.handle('debug:unityRun', wrap(async (_, o) => {
  ensureGit();
  o = o || {};
  if (debugJob) throw new Error('Another debug job is still running. Cancel it first.');
  const mode = ['compile', 'editmode', 'playmode'].includes(o.mode) ? o.mode : 'compile';
  const { proj } = await debugPickProject(o.prefix);
  const projDir = path.join(currentRepoPath, proj.prefix);
  const tmp = debugTmpDir('unity');
  const logFile = path.join(tmp, 'unity.log');
  const resultsFile = path.join(tmp, 'results.xml');
  const args = ud.unityArgs(mode, { projectPath: projDir, logFile, resultsFile, filter: (o.filter || '').trim(), noGraphics: o.noGraphics !== false });
  const { spawn } = require('child_process');
  const startedAt = Date.now();
  const proc = spawn(proj.editor.path, args, { cwd: projDir, stdio: 'ignore', windowsHide: true, detached: process.platform !== 'win32' });
  const job = debugJob = { kind: 'unity', proc, canceled: false, output: '', startedAt, repo: currentRepoPath, info: { mode } };
  // Unity writes its progress to the log file, not stdout: tail it so the dialog can say
  // "Compiling…" / "Running tests…" instead of showing a silent spinner for minutes.
  let lastLine = '';
  const timer = setInterval(() => {
    try {
      const st = fs.statSync(logFile);
      const n = Math.min(st.size, 8192);
      const fd = fs.openSync(logFile, 'r');
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, st.size - n);
      fs.closeSync(fd);
      const lines = buf.toString('utf8').replace(/\r/g, '').split('\n').map(s => s.trim()).filter(Boolean);
      const line = lines[lines.length - 1] || '';
      if (line && line !== lastLine) { lastLine = line; job.output = line; debugSend({ kind: 'unity-status', text: line.slice(0, 240) }); }
    } catch (e) {}
  }, 1500);
  let exitCode;
  try {
    exitCode = await new Promise((resolve) => {
      proc.on('error', (e) => { job.spawnError = e.message; resolve(null); });
      proc.on('close', resolve);
    });
  } finally {
    clearInterval(timer);
    debugJob = null;
  }
  if (job.spawnError) throw new Error(`Could not start Unity: ${job.spawnError}`);
  if (job.canceled) return { canceled: true };
  let log = '';
  try { log = fs.readFileSync(logFile, 'utf8'); } catch (e) {}
  let xml = '';
  try { xml = fs.readFileSync(resultsFile, 'utf8'); } catch (e) {}
  const results = mode === 'compile' ? null : ud.parseNUnitResults(xml);
  const errs = ud.compileErrors(log);
  return {
    mode, exitCode, results, compileErrors: errs,
    verdict: ud.unityVerdict(mode, { exitCode, results, compileErrors: errs }),
    seconds: Math.round((Date.now() - startedAt) / 1000),
    logFile, logTail: log.replace(/\r/g, '').split('\n').slice(-60).join('\n'),
    problems: ud.filterUnityLog(log).slice(0, 40),
    editor: proj.editor.path, version: proj.version
  };
}));

ipcMain.handle('debug:openPath', wrap(async (_, p) => {
  // Only the logs this toolkit wrote (its temp folder) or a Unity log it just read.
  if (!p || !fs.existsSync(p)) throw new Error('That file no longer exists.');
  shell.showItemInFolder(p);
  return true;
}));

// ---- Automatic bisect -------------------------------------------------------------------

async function debugGitDirBusy() {
  const gitDir = (await gitRun(['rev-parse', '--absolute-git-dir'])).out.trim();
  const op = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply']
    .find(f => fs.existsSync(path.join(gitDir, f)));
  return { gitDir, op, bisecting: fs.existsSync(path.join(gitDir, 'BISECT_START')) };
}

ipcMain.handle('debug:bisectState', wrap(async () => {
  ensureGit();
  const b = await debugGitDirBusy();
  return {
    bisecting: b.bisecting,
    running: !!debugJob,
    job: debugJob ? { kind: debugJob.kind, startedAt: debugJob.startedAt, output: debugJob.output.slice(-200000), info: debugJob.info } : null
  };
}));

ipcMain.handle('debug:bisectReset', wrap(async () => {
  ensureGit();
  if (debugJob) throw new Error('A debug job is still running. Cancel it first.');
  const r = await gitRun(['bisect', 'reset']);
  if (r.code !== 0) throw new Error(r.err.trim() || 'git bisect reset failed');
  return true;
}));

ipcMain.handle('debug:cancel', wrap(async () => {
  if (!debugJob) return false;
  debugJob.canceled = true;
  killTree(debugJob.proc);
  return true;
}));

ipcMain.handle('debug:bisect', wrap(async (_, o) => {
  ensureGit();
  o = o || {};
  if (debugJob) throw new Error('Another debug job is still running. Cancel it first.');
  const repo = currentRepoPath;
  const kind = o.test && o.test.kind;
  const unityMode = { 'unity-editmode': 'editmode', 'unity-playmode': 'playmode', 'unity-compile': 'compile' }[kind];
  if (!unityMode && kind !== 'command') throw new Error('Choose how each commit should be tested.');
  const command = String((o.test && o.test.command) || '').trim();
  if (kind === 'command' && !command) throw new Error('Type the command that tests a commit (for example: npm test).');

  // ---- preflight: every refusal says what to do about it
  const f = await debugRangeFacts(o.start, o.end);
  if (f.relation === 'same') throw new Error('Start and End are the same commit — there is nothing between them to search.');
  if (f.relation === 'unrelated') throw new Error('Start and End are on separate lines of history (neither contains the other). Pick an End that was built on top of Start — for example the branch where the problem shows.');
  if (f.count < 1) throw new Error('There are no commits between Start and End to test.');
  const busy = await debugGitDirBusy();
  if (busy.bisecting) throw new Error('A bisect is already in progress in this repository. Reset it first, then start again.');
  if (busy.op) throw new Error(`An unfinished ${busy.op.replace(/_HEAD$/, '').replace('-', ' ').toLowerCase()} is in progress. Finish or abort it first.`);
  const dirty = (await gitRun(['status', '--porcelain', '--untracked-files=no'])).out.split('\n').filter(Boolean);
  if (dirty.length) {
    throw new Error(`Bisect checks out other commits, so uncommitted changes would be in the way (${dirty.length} file${dirty.length === 1 ? '' : 's'}, e.g. ${dirty[0].slice(3)}). Commit or stash them first.`);
  }
  let editor = null, prefix = '', installed = {};
  if (unityMode) {
    const { proj, info } = await debugPickProject(o.prefix);
    editor = proj.editor.path; prefix = proj.prefix; installed = info.installed;
  }
  const baselineUntracked = o.cleanup !== false
    ? (await gitCapture(['ls-files', '-o', '--exclude-standard', '-z'], 32 * 1024 * 1024)).out.split('\0').filter(Boolean)
    : [];

  // ---- the step script and its config live outside the repository: bisect checks out
  // other commits underneath anything inside it.
  const tmp = debugTmpDir('bisect');
  const script = path.join(tmp, 'step.js');
  const cfgFile = path.join(tmp, 'config.json');
  const fixMode = o.find === 'fix';
  fs.writeFileSync(script, ud.bisectStepScript(), 'utf8');
  fs.writeFileSync(cfgFile, JSON.stringify({
    repo, prefix, tmp, kind: unityMode ? 'unity' : 'command', mode: unityMode, command,
    cwd: repo,
    filter: ((o.test && o.test.filter) || '').trim(), noGraphics: o.noGraphics !== false,
    compileFailAs: o.compileFailAs === 'fail' ? 'fail' : 'skip',
    editor, installed, useOwnVersion: o.useOwnVersion !== false,
    timeoutMs: Math.max(1, Math.min(600, parseInt(o.timeoutMinutes, 10) || 30)) * 60000,
    cleanup: o.cleanup !== false, baselineUntracked, invert: fixMode
  }), 'utf8');

  const { spawn } = require('child_process');
  // ELECTRON_RUN_AS_NODE: the step runs on this app's own binary in plain-Node mode, the
  // same trick as the rebase editor shim — no `node` needs to be on PATH.
  const env = Object.assign({}, process.env, { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', ELECTRON_RUN_AS_NODE: '1' });
  const job = debugJob = { kind: 'bisect', proc: null, canceled: false, output: '', startedAt: Date.now(), repo,
    info: { start: f.start, end: f.end, older: f.older, newer: f.newer, count: f.count, steps: ud.bisectStepsEstimate(f.count), find: fixMode ? 'fix' : 'break' } };
  const push = (text) => {
    job.output += text;
    if (job.output.length > 4 * 1024 * 1024) job.output = job.output.slice(-2 * 1024 * 1024);
    debugSend({ kind: 'bisect', text });
  };
  const runGit = (args) => new Promise((resolve) => {
    const p = spawn('git', args, { cwd: repo, env, windowsHide: true, detached: process.platform !== 'win32' });
    job.proc = p;
    p.stdout.on('data', d => push(String(d)));
    p.stderr.on('data', d => push(String(d)));
    p.on('error', (e) => { push(`\n${e.message}\n`); resolve(-1); });
    p.on('close', code => resolve(code));
  });

  let result = null;
  try {
    // Old = the older commit, new = the newer. Breaking: old is "good", new is "bad".
    // Fixing: custom terms, so git's own messages read right ("first fixed commit").
    const startArgs = ['bisect', 'start'];
    if (fixMode) startArgs.push('--term-old=broken', '--term-new=fixed');
    startArgs.push(f.newer, f.older);
    push(`$ git ${startArgs.join(' ')}\n`);
    const sc = await runGit(startArgs);
    if (sc !== 0 && !job.canceled) throw new Error('git bisect start failed:\n' + job.output.slice(-2000));
    if (!job.canceled) {
      push(`$ git bisect run <GitGood step: ${unityMode ? 'Unity ' + unityMode : command}>\n`);
      await runGit(['bisect', 'run', process.execPath, script, cfgFile]);
    }
    const parsed = ud.parseBisectOutput(job.output);
    result = { status: job.canceled ? 'canceled' : parsed.status, steps: parsed.steps, term: parsed.term,
      count: f.count, older: f.older, newer: f.newer, find: fixMode ? 'fix' : 'break' };
    if (parsed.status === 'found') {
      result.commit = await debugCommitInfo(parsed.hash);
      result.stat = (await gitCapture(['show', '--stat=140,100', '--format=', parsed.hash], 256 * 1024)).out;
    } else if (parsed.status === 'ambiguous') {
      result.candidates = [];
      for (const h of parsed.candidates.slice(0, 30)) result.candidates.push(await debugCommitInfo(h));
    }
    result.log = (await gitRun(['bisect', 'log'])).out;
  } finally {
    // Always back to the branch the user was on. Staying put would leave HEAD on whichever
    // commit was tested LAST, which is not necessarily the one found — the result card
    // offers a checkout of the found commit instead.
    if (fs.existsSync(path.join(busy.gitDir, 'BISECT_START'))) {
      const r = await gitRun(['bisect', 'reset']);
      if (result) result.reset = r.code === 0 ? 'done' : ('failed: ' + r.err.trim());
    } else if (result) {
      result.reset = 'done';
    }
    debugJob = null;
  }
  return result;
}));

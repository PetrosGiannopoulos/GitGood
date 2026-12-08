const { contextBridge, ipcRenderer } = require('electron');

const api = {
  // Dialogs & app
  selectDirectory: () => ipcRenderer.invoke('dialog:openDirectory'),
  selectFolder: (title) => ipcRenderer.invoke('dialog:selectFolder', title),
  selectFile: (title) => ipcRenderer.invoke('dialog:selectFile', title),
  getRecentRepos: () => ipcRenderer.invoke('app:getRecentRepos'),
  removeRecentRepo: (p) => ipcRenderer.invoke('app:removeRecentRepo', p),
  clearRecentRepos: () => ipcRenderer.invoke('app:clearRecentRepos'),
  getHome: () => ipcRenderer.invoke('app:getHome'),
  copyText: (text) => ipcRenderer.invoke('app:copyText', text),
  readClipboard: () => ipcRenderer.invoke('app:readClipboard'),

  // Repo lifecycle
  openRepo: (p) => ipcRenderer.invoke('repo:open', p),
  initRepo: (p) => ipcRenderer.invoke('repo:init', p),
  initInspect: (folder) => ipcRenderer.invoke('repo:initInspect', folder),
  gitignorePreview: (opts) => ipcRenderer.invoke('repo:gitignorePreview', opts),
  cloneRepo: (opts) => ipcRenderer.invoke('repo:clone', opts),
  currentRepo: () => ipcRenderer.invoke('repo:current'),
  closeRepo: () => ipcRenderer.invoke('repo:close'),

  // Status & history
  status: () => ipcRenderer.invoke('repo:status'),
  branches: () => ipcRenderer.invoke('repo:branches'),
  log: (opts) => ipcRenderer.invoke('repo:log', opts),
  commitFiles: (opts) => ipcRenderer.invoke('repo:commitFiles', opts),
  searchDiffContent: (opts) => ipcRenderer.invoke('repo:searchDiffContent', opts),
  cancelDiffSearch: () => ipcRenderer.invoke('repo:cancelDiffSearch'),
  localOnlyCommits: () => ipcRenderer.invoke('repo:localOnlyCommits'),
  onSearchProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('search:progress', handler);
    return () => ipcRenderer.removeListener('search:progress', handler);
  },
  remotes: () => ipcRenderer.invoke('repo:remotes'),
  stashList: () => ipcRenderer.invoke('repo:stashList'),

  // Diffs. `opts.ignoreWhitespace` adds -w; note that a -w diff cannot be applied, so
  // the renderer turns partial staging off while it is active.
  diff: (file, opts) => ipcRenderer.invoke('repo:diff', file, opts),
  diffUnstaged: (file, opts) => ipcRenderer.invoke('repo:diffUnstaged', file, opts),
  diffStaged: (file, opts) => ipcRenderer.invoke('repo:diffStaged', file, opts),
  fileBlob: (opts) => ipcRenderer.invoke('repo:fileBlob', opts),
  fileText: (opts) => ipcRenderer.invoke('repo:fileText', opts),
  smartDiff: (opts) => ipcRenderer.invoke('repo:smartDiff', opts),
  unityMergePreview: (opts) => ipcRenderer.invoke('repo:unityMergePreview', opts),
  unityPackageGuids: (guids) => ipcRenderer.invoke('repo:unityPackageGuids', { guids }),
  textureImport: (opts) => ipcRenderer.invoke('repo:textureImport', opts),
  // Editing Unity assets in the working tree (26-unity-edit.js)
  unitySetValues: (files) => ipcRenderer.invoke('unity:setValues', { files }),
  unityObjectProps: (opts) => ipcRenderer.invoke('unity:objectProps', opts),
  unityTextureSettings: (paths) => ipcRenderer.invoke('unity:textureSettings', { paths }),
  unitySetTextureSettings: (paths, changes) => ipcRenderer.invoke('unity:setTextureSettings', { paths, changes }),
  unityMultiAssets: (paths) => ipcRenderer.invoke('unity:multiAssets', { paths }),
  unityMultiProps: (paths) => ipcRenderer.invoke('unity:multiProps', { paths }),
  unityFileObjects: (path) => ipcRenderer.invoke('unity:fileObjects', { path }),
  // File properties (27-file-props.js)
  fileProperties: (path) => ipcRenderer.invoke('file:properties', { path }),
  filePropertiesMany: (paths) => ipcRenderer.invoke('file:propertiesMany', { paths }),
  fileSetProperty: (path, prop, value) => ipcRenderer.invoke('file:setProperty', { path, prop, value }),
  fileHiddenList: () => ipcRenderer.invoke('file:hiddenList'),

  // Staging
  stage: (files) => ipcRenderer.invoke('repo:stage', files),
  // Partial staging — apply a synthetic patch of only the selected hunks/lines
  applyPatch: (opts) => ipcRenderer.invoke('repo:applyPatch', opts),
  intentToAdd: (files) => ipcRenderer.invoke('repo:intentToAdd', files),
  // `paths`: the Changes list's paths, so a large Stage All can show progress (optional).
  stageAll: (paths) => ipcRenderer.invoke('repo:stageAll', paths),
  unstage: (files) => ipcRenderer.invoke('repo:unstage', files),
  unstageAll: () => ipcRenderer.invoke('repo:unstageAll'),
  discard: (files) => ipcRenderer.invoke('repo:discard', files),
  restoreFromCommit: (hash, files) => ipcRenderer.invoke('repo:restoreFromCommit', { hash, files }),

  // Commit / sync
  commit: (msg) => ipcRenderer.invoke('repo:commit', msg),
  headCommit: () => ipcRenderer.invoke('repo:headCommit'),
  commitPaths: (opts) => ipcRenderer.invoke('repo:commitPaths', opts),
  push: (opts) => ipcRenderer.invoke('repo:push', opts),
  pull: () => ipcRenderer.invoke('repo:pull'),
  fetch: () => ipcRenderer.invoke('repo:fetch'),
  // Current branch's push target and how far behind it is, for a pinned force-with-lease.
  upstreamInfo: () => ipcRenderer.invoke('repo:upstreamInfo'),

  // Submodules. A gitlink is one commit hash in the index, so the useful information
  // (which way it moved, over which commits) has to be read from inside the submodule.
  submodules: () => ipcRenderer.invoke('repo:submodules'),
  submoduleSummary: (opts) => ipcRenderer.invoke('repo:submoduleSummary', opts),
  submoduleUpdate: (opts) => ipcRenderer.invoke('repo:submoduleUpdate', opts),

  // Tags. Creation/deletion still go through rawCommand from the graph; these are the
  // remote half — a tag is not shared until it is pushed as its own refspec.
  tags: () => ipcRenderer.invoke('repo:tags'),
  remoteTags: (remote) => ipcRenderer.invoke('repo:remoteTags', remote),
  pushTag: (opts) => ipcRenderer.invoke('repo:pushTag', opts),
  deleteRemoteTag: (opts) => ipcRenderer.invoke('repo:deleteRemoteTag', opts),

  // Forge (GitHub / GitLab). Tokens live in the main process only — nothing here returns
  // one, and `hasToken` is the most the renderer ever learns.
  // The Soul World — what git kept after you let go.
  soulSurvey: (opts) => ipcRenderer.invoke('soul:survey', opts),
  soulResurrect: (opts) => ipcRenderer.invoke('soul:resurrect', opts),
  soulAnchor: (opts) => ipcRenderer.invoke('soul:anchor', opts),
  soulFile: (opts) => ipcRenderer.invoke('soul:file', opts),
  soulRelic: (opts) => ipcRenderer.invoke('soul:relic', opts),
  soulSaveRelic: (opts) => ipcRenderer.invoke('soul:saveRelic', opts),

  forgeInfo: (opts) => ipcRenderer.invoke('forge:info', opts),
  forgeTokenStatus: () => ipcRenderer.invoke('forge:tokenStatus'),
  forgeSetToken: (opts) => ipcRenderer.invoke('forge:setToken', opts),
  forgeClearToken: (opts) => ipcRenderer.invoke('forge:clearToken', opts),
  forgePullRequests: (opts) => ipcRenderer.invoke('forge:pullRequests', opts),
  forgeIssues: (opts) => ipcRenderer.invoke('forge:issues', opts),
  forgeCreatePullRequest: (opts) => ipcRenderer.invoke('forge:createPullRequest', opts),
  forgeCreateIssue: (opts) => ipcRenderer.invoke('forge:createIssue', opts),
  forgeChecks: (opts) => ipcRenderer.invoke('forge:checks', opts),
  // Reading a request or issue in the app. One pane per call: the detail view only asks
  // for the tab you are looking at.
  forgeDetail: (opts) => ipcRenderer.invoke('forge:detail', opts),
  forgeTimeline: (opts) => ipcRenderer.invoke('forge:timeline', opts),
  forgeComment: (opts) => ipcRenderer.invoke('forge:comment', opts),
  forgeRequestCommits: (opts) => ipcRenderer.invoke('forge:requestCommits', opts),
  forgeRequestFiles: (opts) => ipcRenderer.invoke('forge:requestFiles', opts),
  forgeSetState: (opts) => ipcRenderer.invoke('forge:setState', opts),
  forgeLabels: (opts) => ipcRenderer.invoke('forge:labels', opts),
  forgeSetLabels: (opts) => ipcRenderer.invoke('forge:setLabels', opts),
  forgeIssueMeta: (opts) => ipcRenderer.invoke('forge:issueMeta', opts),
  forgeSetProperties: (opts) => ipcRenderer.invoke('forge:setProperties', opts),
  forgeUpdateItem: (opts) => ipcRenderer.invoke('forge:updateItem', opts),
  forgeDeleteIssue: (opts) => ipcRenderer.invoke('forge:deleteIssue', opts),
  forgeMerge: (opts) => ipcRenderer.invoke('forge:merge', opts),
  forgeCheckoutRequest: (opts) => ipcRenderer.invoke('forge:checkoutRequest', opts),
  // Boards & work items. GitHub Projects v2 (GraphQL) and GitLab issue boards (REST) are
  // flattened to one columns-and-cards shape before they get here.
  forgeBoards: (opts) => ipcRenderer.invoke('forge:boards', opts),
  forgeBoard: (opts) => ipcRenderer.invoke('forge:board', opts),
  forgeMoveBoardItem: (opts) => ipcRenderer.invoke('forge:moveBoardItem', opts),

  // Worktrees. Opening one is just openRepo(path) — a linked worktree is a repository as
  // far as every other handler is concerned.
  worktreeList: () => ipcRenderer.invoke('worktree:list'),
  worktreeAdd: (opts) => ipcRenderer.invoke('worktree:add', opts),
  worktreeRemove: (opts) => ipcRenderer.invoke('worktree:remove', opts),
  worktreeLock: (opts) => ipcRenderer.invoke('worktree:lock', opts),
  worktreePrune: () => ipcRenderer.invoke('worktree:prune'),

  // Commit & tag signing. Verification is per-commit and on demand — never in bulk, since
  // every check spawns gpg/ssh-keygen (see the signing section in main.js).
  signingStatus: () => ipcRenderer.invoke('signing:status'),
  signingConfigure: (opts) => ipcRenderer.invoke('signing:configure', opts),
  signingTest: () => ipcRenderer.invoke('signing:test'),
  signingAddAllowedSigner: (opts) => ipcRenderer.invoke('signing:addAllowedSigner', opts),
  verifyCommit: (opts) => ipcRenderer.invoke('repo:verifyCommit', opts),

  // Branches
  checkout: (b) => ipcRenderer.invoke('repo:checkout', b),
  createBranch: (opts) => ipcRenderer.invoke('repo:createBranch', opts),
  deleteBranch: (opts) => ipcRenderer.invoke('repo:deleteBranch', opts),
  deleteRemoteBranch: (ref) => ipcRenderer.invoke('repo:deleteRemoteBranch', ref),
  merge: (opts) => ipcRenderer.invoke('repo:merge', opts),
  mergePreview: (b) => ipcRenderer.invoke('repo:mergePreview', b),
  mergeAbort: () => ipcRenderer.invoke('repo:mergeAbort'),
  cherryPick: (h) => ipcRenderer.invoke('repo:cherryPick', h),
  // Replay only some of a commit's files as a new commit — see the partial cherry-pick
  // section of main.js. commitPathList is the file list that dialog is built from.
  commitPathList: (h) => ipcRenderer.invoke('repo:commitPathList', h),
  cherryPickPaths: (opts) => ipcRenderer.invoke('repo:cherryPickPaths', opts),
  // The same dialog's other mode: replace the commit in the branch's history instead.
  rewritePreview: (h) => ipcRenderer.invoke('repo:rewritePreview', h),
  rewriteCommitPaths: (opts) => ipcRenderer.invoke('repo:rewriteCommitPaths', opts),
  // Debug Toolkit (commit menu → Debug from here…): queries, Unity runs, automatic bisect.
  debugRange: (o) => ipcRenderer.invoke('debug:range', o),
  debugCatalog: () => ipcRenderer.invoke('debug:catalog'),
  debugQuery: (o) => ipcRenderer.invoke('debug:query', o),
  debugUnityInfo: () => ipcRenderer.invoke('debug:unityInfo'),
  debugSetUnityEditor: () => ipcRenderer.invoke('debug:setUnityEditor'),
  debugClearUnityEditor: () => ipcRenderer.invoke('debug:clearUnityEditor'),
  debugSuspects: (o) => ipcRenderer.invoke('debug:suspects', o),
  debugScriptUsers: (o) => ipcRenderer.invoke('debug:scriptUsers', o),
  debugPickLogFile: () => ipcRenderer.invoke('debug:pickLogFile'),
  debugUnityLog: (o) => ipcRenderer.invoke('debug:unityLog', o),
  debugUnityRun: (o) => ipcRenderer.invoke('debug:unityRun', o),
  debugOpenPath: (p) => ipcRenderer.invoke('debug:openPath', p),
  debugBisect: (o) => ipcRenderer.invoke('debug:bisect', o),
  debugBisectState: () => ipcRenderer.invoke('debug:bisectState'),
  debugBisectReset: () => ipcRenderer.invoke('debug:bisectReset'),
  debugCancel: () => ipcRenderer.invoke('debug:cancel'),
  onDebugOutput: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('debug:output', handler);
    return () => ipcRenderer.removeListener('debug:output', handler);
  },
  revert: (h) => ipcRenderer.invoke('repo:revert', h),
  reset: (opts) => ipcRenderer.invoke('repo:reset', opts),
  moveBranch: (opts) => ipcRenderer.invoke('repo:moveBranch', opts),
  squashPreview: () => ipcRenderer.invoke('repo:squashPreview'),
  squash: (opts) => ipcRenderer.invoke('repo:squash', opts),
  rebaseTodo: (opts) => ipcRenderer.invoke('repo:rebaseTodo', opts),
  rebase: (opts) => ipcRenderer.invoke('repo:rebase', opts),

  // Working-tree watcher + background fetch
  startWatching: () => ipcRenderer.invoke('repo:startWatching'),
  stopWatching: () => ipcRenderer.invoke('repo:stopWatching'),
  onFsChanged: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('repo:fsChanged', handler);
    return () => ipcRenderer.removeListener('repo:fsChanged', handler);
  },
  onAutoFetched: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('repo:autoFetched', handler);
    return () => ipcRenderer.removeListener('repo:autoFetched', handler);
  },

  // Reflog / undo
  reflog: (opts) => ipcRenderer.invoke('repo:reflog', opts),
  reflogRestore: (opts) => ipcRenderer.invoke('repo:reflogRestore', opts),

  // Blame & file history
  blame: (opts) => ipcRenderer.invoke('repo:blame', opts),
  fileHistory: (opts) => ipcRenderer.invoke('repo:fileHistory', opts),
  fileDiffAtCommit: (opts) => ipcRenderer.invoke('repo:fileDiffAtCommit', opts),

  // Graph
  graphLog: (opts) => ipcRenderer.invoke('repo:graphLog', opts),
  refTipCommits: (opts) => ipcRenderer.invoke('repo:refTipCommits', opts),

  // Remotes
  addRemote: (opts) => ipcRenderer.invoke('repo:addRemote', opts),
  removeRemote: (name) => ipcRenderer.invoke('repo:removeRemote', name),

  // Stash
  stash: (opts) => ipcRenderer.invoke('repo:stash', opts),
  stashPop: (i) => ipcRenderer.invoke('repo:stashPop', i),
  stashApply: (i) => ipcRenderer.invoke('repo:stashApply', i),
  stashDrop: (i) => ipcRenderer.invoke('repo:stashDrop', i),
  dropAutoStashFor: (branch) => ipcRenderer.invoke('repo:dropAutoStashFor', branch),
  stashFiles: (i) => ipcRenderer.invoke('repo:stashFiles', i),
  stashApplyFiles: (opts) => ipcRenderer.invoke('repo:stashApplyFiles', opts),
  stashFindByPrefix: (prefix) => ipcRenderer.invoke('repo:stashFindByPrefix', prefix),

  // Safe checkout (detects dirty tree)
  checkoutSafe: (opts) => ipcRenderer.invoke('repo:checkoutSafe', opts),
  // `checkout -b <localName> <remoteBranch>`, with progress like any checkout
  checkoutTracking: (opts) => ipcRenderer.invoke('repo:checkoutTracking', opts),

  // Conflict resolution
  conflictState: () => ipcRenderer.invoke('repo:conflictState'),
  conflictVersions: (filePath) => ipcRenderer.invoke('repo:conflictVersions', filePath),
  conflictResolveSide: (opts) => ipcRenderer.invoke('repo:conflictResolveSide', opts),
  conflictMarkResolved: (filePath) => ipcRenderer.invoke('repo:conflictMarkResolved', filePath),
  conflictKeepFile: (filePath) => ipcRenderer.invoke('repo:conflictKeepFile', filePath),
  conflictDeleteFile: (filePath) => ipcRenderer.invoke('repo:conflictDeleteFile', filePath),
  conflictUseOurs: (filePath) => ipcRenderer.invoke('repo:conflictUseOurs', filePath),
  conflictUseTheirs: (filePath) => ipcRenderer.invoke('repo:conflictUseTheirs', filePath),
  conflictRestoreMarkers: (filePath) => ipcRenderer.invoke('repo:conflictRestoreMarkers', filePath),
  parseConflictFile: (filePath) => ipcRenderer.invoke('repo:parseConflictFile', filePath),
  writeFile: (opts) => ipcRenderer.invoke('repo:writeFile', opts),
  operationContinue: () => ipcRenderer.invoke('repo:operationContinue'),
  operationAbort: () => ipcRenderer.invoke('repo:operationAbort'),
  operationSkip: () => ipcRenderer.invoke('repo:operationSkip'),
  inspectHidden: () => ipcRenderer.invoke('repo:inspectHidden'),
  addGitkeep: (folder) => ipcRenderer.invoke('repo:addGitkeep', folder),
  addToGitignore: (paths) => ipcRenderer.invoke('repo:addToGitignore', paths),

  // SSH key generator
  sshGenerateKey: (opts) => ipcRenderer.invoke('ssh:generateKey', opts),
  sshSaveKey: (opts) => ipcRenderer.invoke('ssh:saveKey', opts),
  sshDefaultIdentity: () => ipcRenderer.invoke('ssh:defaultIdentity'),

  // Disk management
  diskUsage: () => ipcRenderer.invoke('repo:diskUsage'),
  diskUsageCancel: () => ipcRenderer.invoke('repo:diskUsageCancel'),
  onDiskProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('disk:progress', handler);
    return () => ipcRenderer.removeListener('disk:progress', handler);
  },
  mergedBranches: () => ipcRenderer.invoke('repo:mergedBranches'),
  largestObjects: (limit) => ipcRenderer.invoke('repo:largestObjects', limit),
  gc: (opts) => ipcRenderer.invoke('repo:gc', opts),
  prune: () => ipcRenderer.invoke('repo:prune'),
  repack: () => ipcRenderer.invoke('repo:repack'),
  reflogExpire: (opts) => ipcRenderer.invoke('repo:reflogExpire', opts),
  lfsPrune: () => ipcRenderer.invoke('repo:lfsPrune'),
  lfsStatus: () => ipcRenderer.invoke('repo:lfsStatus'),
  lfsInfo: () => ipcRenderer.invoke('repo:lfsInfo'),
  lfsInstall: () => ipcRenderer.invoke('repo:lfsInstall'),
  lfsTrack: (pattern) => ipcRenderer.invoke('repo:lfsTrack', pattern),
  lfsUntrack: (pattern) => ipcRenderer.invoke('repo:lfsUntrack', pattern),
  lfsFiles: () => ipcRenderer.invoke('repo:lfsFiles'),
  lfsPull: (remote) => ipcRenderer.invoke('repo:lfsPull', remote),
  lfsFetch: (opts) => ipcRenderer.invoke('repo:lfsFetch', opts),
  lfsPush: (opts) => ipcRenderer.invoke('repo:lfsPush', opts),
  lfsCheckout: () => ipcRenderer.invoke('repo:lfsCheckout'),
  lfsMigrateImport: (opts) => ipcRenderer.invoke('repo:lfsMigrateImport', opts),
  lfsUnconvert: (opts) => ipcRenderer.invoke('repo:lfsUnconvert', opts),
  deleteBranches: (opts) => ipcRenderer.invoke('repo:deleteBranches', opts),

  // Settings
  getAppSettings: () => ipcRenderer.invoke('settings:getApp'),
  setAppSettings: (prefs) => ipcRenderer.invoke('settings:setApp', prefs),
  resetAppSettings: () => ipcRenderer.invoke('settings:resetApp'),
  appSettingsPath: () => ipcRenderer.invoke('settings:appSettingsPath'),
  updateCheck: () => ipcRenderer.invoke('update:check'),
  updateInstall: (opts) => ipcRenderer.invoke('update:install', opts),
  updateUseInstalled: () => ipcRenderer.invoke('update:useInstalled'),
  getGitConfig: () => ipcRenderer.invoke('settings:getGitConfig'),
  setGitConfig: (opts) => ipcRenderer.invoke('settings:setGitConfig', opts),
  setGitConfigBatch: (updates) => ipcRenderer.invoke('settings:setGitConfigBatch', updates),

  // Misc
  // { text, binary, truncated, bytes } — the first opts.maxBytes (default 2 MB) of the file.
  fileContent: (p, opts) => ipcRenderer.invoke('repo:fileContent', p, opts || {}),
  openInExplorer: (p) => ipcRenderer.invoke('repo:openInExplorer', p),
  // Opens the containing folder with the file selected (openInExplorer takes a folder).
  revealPath: (p) => ipcRenderer.invoke('repo:revealPath', p),
  // External editor: detected list + the current choice; open working-tree files, or one
  // file as a commit has it (read-only temp copy); pick a custom program.
  editorList: (opts) => ipcRenderer.invoke('editor:list', opts || {}),
  openInEditor: (paths) => ipcRenderer.invoke('editor:open', { paths }),
  openInEditorAtCommit: (hash, path) => ipcRenderer.invoke('editor:openAtCommit', { hash, path }),
  editorPickCustom: () => ipcRenderer.invoke('editor:pickCustom'),
  // Zips the commit's version of `paths` into the repo root and reveals the zip.
  zipCommitFiles: (hash, paths) => ipcRenderer.invoke('repo:zipCommitFiles', { hash, paths }),
  showCommit: (opts) => ipcRenderer.invoke('repo:showCommit', opts),
  showCommitFileDiff: (opts) => ipcRenderer.invoke('repo:showCommitFileDiff', opts),
  exportCommitChanges: (opts) => ipcRenderer.invoke('repo:exportCommitChanges', opts),
  saveTextExport: (opts) => ipcRenderer.invoke('repo:saveTextExport', opts),
  rawCommand: (args) => ipcRenderer.invoke('repo:rawCommand', args),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),

  // Embedded terminal
  termStart: (opts) => ipcRenderer.invoke('term:start', opts),
  termInput: (text) => ipcRenderer.invoke('term:input', text),
  termSignal: (sig) => ipcRenderer.invoke('term:signal', sig),
  termKill: () => ipcRenderer.invoke('term:kill'),
  onTermData: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('term:data', handler);
    return () => ipcRenderer.removeListener('term:data', handler);
  },
  onTermExit: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('term:exit', handler);
    return () => ipcRenderer.removeListener('term:exit', handler);
  },

  // Menu events from main process
  onMenu: (channel, cb) => {
    const valid = ['menu-open-repo', 'menu-clone-repo', 'menu-about'];
    if (valid.includes(channel)) ipcRenderer.on(channel, () => cb());
  },

  // Window focus event — used to auto-refresh repo state
  onWindowFocus: (cb) => {
    ipcRenderer.on('window-focused', () => cb());
  },

  // Git operation progress (clone/pull/push/fetch/lfs) — { method, stage, progress, active, done }
  onOpProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('op:progress', handler);
    return () => ipcRenderer.removeListener('op:progress', handler);
  },

  // Local AI assistant (Ollama) — optional, off by default
  llmInfo: (model) => ipcRenderer.invoke('llm:info', model),
  llmPull: (model) => ipcRenderer.invoke('llm:pull', model),
  llmAsk: (opts) => ipcRenderer.invoke('llm:ask', opts),
  llmSuggestCommit: (opts) => ipcRenderer.invoke('llm:suggestCommit', opts),
  llmCancel: () => ipcRenderer.invoke('llm:cancel'),
  llmIndexStatus: () => ipcRenderer.invoke('llm:indexStatus'),
  llmBuildIndex: (opts) => ipcRenderer.invoke('llm:buildIndex', opts),
  llmClearIndex: () => ipcRenderer.invoke('llm:clearIndex'),
  onLlmProgress: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('llm:progress', handler);
    return () => ipcRenderer.removeListener('llm:progress', handler);
  },
  onLlmToken: (cb) => {
    const handler = (_e, payload) => cb(payload);
    ipcRenderer.on('llm:token', handler);
    return () => ipcRenderer.removeListener('llm:token', handler);
  }
};

contextBridge.exposeInMainWorld('gs', api);

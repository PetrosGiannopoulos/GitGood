// The commit messages typed in the interactive rebase planner, and which commit each is for
// (pure helpers; main.js runs the rebase).
//
// They are keyed by commit, never handed out in order. How often git opens the message editor
// is not known when the plan is made: `rebase --continue` after a conflict opens it for a
// plain pick too, and for a squash in the middle of a group, and a skipped commit does not
// open it at all (all verified). Counting would give one commit's message to another. What is
// reliable is the last line of rebase-merge/done: the commit the editor was opened for.

// todo: [{ hash, subject, action, message? }] in order. Returns the text of the todo file and
// [{ hash, lead, message }]: `hash` is the commit the editor opens on, `lead` the commit whose
// loss (a Skip) makes the message meaningless.
function planRebase(todo) {
  const line = (t) => `${t.action} ${t.hash} ${(t.subject || '').replace(/\r?\n/g, ' ')}`;
  // Drops go last: in between, one would split a squash group in two.
  const kept = todo.filter(t => t.action !== 'drop');
  const text = [...kept, ...todo.filter(t => t.action === 'drop')].map(line).join('\n') + '\n';

  const typed = (t) => typeof t.message === 'string' && t.message.trim() ? t.message : null;
  const entries = [];
  for (let i = 0; i < kept.length; i++) {
    const lead = kept[i];
    // With nothing typed there is no entry, and git keeps the whole message itself.
    if (lead.action === 'reword' && typed(lead)) entries.push({ hash: lead.hash, lead: lead.hash, message: typed(lead) });
    let j = i + 1;
    while (j < kept.length && (kept[j].action === 'squash' || kept[j].action === 'fixup')) j++;
    const group = kept.slice(i + 1, j);
    const messages = group.filter(t => t.action === 'squash').map(typed).filter(Boolean);
    // A group's editor opens once, on its last commit, whichever of them was given a message.
    if (messages.length) entries.push({ hash: group[group.length - 1].hash, lead: lead.hash, message: messages.join('\n\n') });
    i = j - 1;
  }
  return { text, entries };
}

// The commit git is on: the last command of rebase-merge/done. Self-contained, like
// messageForCommit: both are embedded by source in the editor script, which runs on its own.
function lastDoneHash(doneText) {
  const lines = String(doneText).split('\n').map(l => l.trim()).filter(l => l && l[0] !== '#');
  const m = /^\S+ ([0-9a-f]{4,64})\b/.exec(lines[lines.length - 1] || '');
  return m ? m[1] : null;
}

function messageForCommit(entries, hash) {
  if (!hash || !Array.isArray(entries)) return null;
  const e = entries.find(x => x.hash.startsWith(hash) || hash.startsWith(x.hash));
  return e ? e.message : null;
}

// Skipping the commit a message was written for takes the message with it. Otherwise a group
// whose first commit was skipped would be folded into the commit before it, and rename that.
function dropSkipped(entries, hash) {
  if (!hash) return entries;
  return entries.filter(e => !(e.lead.startsWith(hash) || hash.startsWith(e.lead)));
}

// The program git runs as its editor. Once for the todo list — where it also leaves the
// messages in the rebase's own folder, so they outlive this process and git deletes them with
// the rebase — and then for every commit message. `todoPath`/`messagesPath` are null when
// continuing a rebase that already has them.
const MESSAGES_FILE = 'gitgood-messages.json';
function rebaseEditorScript(todoPath, messagesPath) {
  return `'use strict';
// GitGood interactive-rebase editor. Git calls it with the file to edit.
const fs = require('fs');
const path = require('path');
const target = path.resolve(process.argv[process.argv.length - 1]);
const TODO = ${JSON.stringify(todoPath)};
const MESSAGES = ${JSON.stringify(messagesPath)};
const FILE = ${JSON.stringify(MESSAGES_FILE)};
${lastDoneHash}
${messageForCommit}
if (path.basename(target) === 'git-rebase-todo') {
  if (TODO) {
    fs.writeFileSync(target, fs.readFileSync(TODO));
    fs.writeFileSync(path.join(path.dirname(target), FILE), fs.readFileSync(MESSAGES));
  }
  process.exit(0);
}
// No message of ours for this commit: leave the one git prepared.
try {
  const dir = path.join(path.dirname(target), 'rebase-merge');
  const entries = JSON.parse(fs.readFileSync(path.join(dir, FILE), 'utf8'));
  const message = messageForCommit(entries, lastDoneHash(fs.readFileSync(path.join(dir, 'done'), 'utf8')));
  if (message) fs.writeFileSync(target, /\\n$/.test(message) ? message : message + '\\n', 'utf8');
} catch (e) { /* git's own message stands */ }
process.exit(0);
`;
}

module.exports = { planRebase, lastDoneHash, messageForCommit, dropSkipped, rebaseEditorScript, MESSAGES_FILE };

const { test } = require('node:test');
const assert = require('node:assert');
const { planRebase, lastDoneHash, messageForCommit, dropSkipped, rebaseEditorScript } = require('../src/main/lib/rebase-messages');

const h = (c) => c.repeat(40);
const row = (action, c, message) => ({ action, hash: h(c), subject: 'subject ' + c, message });

test('a message belongs to its commit, wherever the rebase stops', () => {
  const { text, entries } = planRebase([row('pick', 'a'), row('reword', 'b', 'new B'), row('reword', 'c', 'new C\n\nbody')]);
  assert.equal(text, `pick ${h('a')} subject a\nreword ${h('b')} subject b\nreword ${h('c')} subject c\n`);
  // The conflicted pick opens the editor too, and must not take B's message.
  assert.equal(messageForCommit(entries, h('a')), null);
  assert.equal(messageForCommit(entries, h('b')), 'new B');
  assert.equal(messageForCommit(entries, h('c').slice(0, 9)), 'new C\n\nbody');
});

test('a reword with nothing typed keeps git\'s whole message', () => {
  assert.deepEqual(planRebase([row('reword', 'a'), row('reword', 'b', '  ')]).entries, []);
});

test('a squash group\'s message goes to its last commit, whichever row it was typed on', () => {
  const { entries } = planRebase([row('pick', 'a'), row('squash', 'b', 'combined'), row('fixup', 'c'), row('reword', 'd', 'new D')]);
  assert.equal(messageForCommit(entries, h('b')), null);
  assert.equal(messageForCommit(entries, h('c')), 'combined');
  assert.equal(messageForCommit(entries, h('d')), 'new D');
});

test('text typed on several rows of a group is all kept', () => {
  const { entries } = planRebase([row('reword', 'a', 'lead'), row('squash', 'b', 'one'), row('squash', 'c', 'two')]);
  assert.equal(messageForCommit(entries, h('a')), 'lead');
  assert.equal(messageForCommit(entries, h('c')), 'one\n\ntwo');
});

test('a drop inside a squash group does not split it', () => {
  const { text, entries } = planRebase([row('pick', 'a'), row('squash', 'b', 'all'), row('drop', 'c'), row('squash', 'd')]);
  assert.deepEqual(text.trim().split('\n').map(l => l.split(' ')[0]), ['pick', 'squash', 'squash', 'drop']);
  assert.equal(messageForCommit(entries, h('d')), 'all');
});

test('skipping a commit drops the message written for it, and only that', () => {
  const { entries } = planRebase([row('pick', 'a'), row('squash', 'b'), row('squash', 'c', 'combined'), row('reword', 'd', 'new D')]);
  assert.deepEqual(dropSkipped(entries, h('a')).map(e => e.message), ['new D']);
  assert.deepEqual(dropSkipped(entries, h('b')).map(e => e.message), ['combined', 'new D']);
  assert.deepEqual(dropSkipped(entries, h('d')).map(e => e.message), ['combined']);
  assert.equal(dropSkipped(entries, null).length, 2);
});

test('the commit git is on is the last command done', () => {
  assert.equal(lastDoneHash(`pick ${h('a')} one\nreword ${h('b')} two\n`), h('b'));
  assert.equal(lastDoneHash(`pick ${h('a')} one\n# comment\n\n`), h('a'));
  assert.equal(lastDoneHash('break\n'), null);
  assert.equal(lastDoneHash(''), null);
});

test('the editor script stands alone and survives awkward paths', () => {
  const src = rebaseEditorScript('C:\\Users\\O\'Brien\\todo', 'C:\\t "x"\\msgs.json');
  new (require('vm').Script)(src);
  // Embedded by source: they may not reach for anything outside themselves.
  const alone = require('vm').runInNewContext(`(${lastDoneHash}); (${messageForCommit}); [${lastDoneHash}, ${messageForCommit}]`);
  assert.equal(alone[0]('pick ' + h('a') + ' x'), h('a'));
  assert.equal(alone[1]([{ hash: h('a'), message: 'm' }], h('a')), 'm');
});

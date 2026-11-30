const { test } = require('node:test');
const assert = require('node:assert');
const { parseUnmergedPaths } = require('../src/main/lib/unmerged');

test('one path per file, whatever stages it has', () => {
  const o = 'a'.repeat(40);
  const rec = (stage, p) => `100644 ${o} ${stage}\t${p}\0`;
  assert.deepEqual(
    parseUnmergedPaths(rec(1, 'Assets/a b.unity') + rec(2, 'Assets/a b.unity') + rec(3, 'Assets/a b.unity') + rec(2, 'tab\tname.txt')),
    ['Assets/a b.unity', 'tab\tname.txt']);
});

test('nothing unmerged', () => {
  assert.deepEqual(parseUnmergedPaths(''), []);
});

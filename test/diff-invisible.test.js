'use strict';
// Changes nobody can see (04-diff.js INVISIBLE_MARK, noNewlineMark): a byte-order mark gained,
// a line's CRLF/LF ending changed, a final newline added. Each used to draw a line removed and
// the very same line added; now the character that changed is named on the line.
const test = require('node:test');
const assert = require('node:assert');

global.document = { addEventListener() {}, createElement() { return {}; }, getElementById() { return null; } };
global.window = {};
global.state = { diffMode: 'unified' };
global.escapeHtml = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const { renderDiff } = require('../src/renderer/js/04-diff.js');

const diff = (hunk) => `diff --git a/A.cs b/A.cs\n--- a/A.cs\n+++ b/A.cs\n${hunk}\n`;
const marks = (html, label) => (html.match(new RegExp(`data-mark="${label}"`, 'g')) || []).length;

for (const mode of ['unified', 'split']) {
  test(`${mode}: a byte-order mark gained on the first line is named`, () => {
    state.diffMode = mode;
    const html = renderDiff(diff('@@ -1 +1 @@\n-using System;\n+﻿using System;'), { noSmart: true });
    assert.strictEqual(marks(html, 'BOM'), 1);
    assert.ok(!html.includes('﻿'), 'the invisible character itself is replaced by the chip');
  });

  test(`${mode}: a line that only gained a CR shows it, on the new side only`, () => {
    state.diffMode = mode;
    const html = renderDiff(diff('@@ -1 +1 @@\n-    void Start() { }\n+    void Start() { }\r'), { noSmart: true });
    assert.strictEqual(marks(html, 'CR'), 1);
  });

  test(`${mode}: an empty line that gained a CR is marked too`, () => {
    state.diffMode = mode;
    const html = renderDiff(diff('@@ -1,3 +1,3 @@\n a\n-\n+\r\n b'), { noSmart: true });
    assert.strictEqual(marks(html, 'CR'), 1);
  });

  test(`${mode}: a final newline added names the side that had none`, () => {
    state.diffMode = mode;
    const html = renderDiff(diff('@@ -1 +1 @@\n-}\n\\ No newline at end of file\n+}'), { noSmart: true });
    assert.strictEqual(marks(html, 'no newline at end of file'), 1);
  });

  test(`${mode}: a CRLF file edited as CRLF marks no CR — only real changes`, () => {
    state.diffMode = mode;
    const html = renderDiff(diff('@@ -1 +1 @@\n-int a = 1;\r\n+int a = 2;\r'), { noSmart: true });
    assert.strictEqual(marks(html, 'CR'), 0);
  });

  test(`${mode}: an all-new file is not littered with CR chips`, () => {
    state.diffMode = mode;
    const html = renderDiff(diff('@@ -0,0 +1,2 @@\n+a\r\n+b\r'), { noSmart: true });
    assert.strictEqual(marks(html, 'CR'), 0);
  });
}

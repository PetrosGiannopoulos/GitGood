'use strict';
// The ⚙ Properties view drawn as Unity's Inspector (27-file-props.js): Unity's names for
// serialized fields, flattened keys back into foldouts, Euler ↔ quaternion as Unity converts
// them, and which hierarchy rows a folded tree shows.
const test = require('node:test');
const assert = require('node:assert');

global.document = { addEventListener() {}, createElement() { return {}; }, getElementById() { return null; }, querySelectorAll() { return []; } };
global.state = {};

const { uinspNice, uinspTree, uinspEulerToQuat, uinspQuatToEuler, uinspNum, fpVisibleObjects } = require('../src/renderer/js/27-file-props.js');

test('serialized names read as Unity labels them', () => {
  assert.strictEqual(uinspNice('m_LocalPosition'), 'Local Position');
  assert.strictEqual(uinspNice('_MainTex'), 'Main Tex');
  assert.strictEqual(uinspNice('kMaxCount'), 'Max Count');
  assert.strictEqual(uinspNice('UVScale'), 'UV Scale');
  assert.strictEqual(uinspNice('speed'), 'Speed');
});

test('flattened keys become nested foldouts, lists keep their element order', () => {
  const t = uinspTree([['nested.count', '3'], ['nested.names[0]', 'a'], ['nested.names[1]', 'b'], ['speed', '2']], '');
  assert.deepStrictEqual([...t.kids.keys()], ['nested', 'speed']);
  const names = t.kids.get('nested').kids.get('names');
  assert.deepStrictEqual([...names.kids.values()].map(n => n.index), [0, 1]);
  assert.deepStrictEqual(names.kids.get('[1]').leaf, ['nested.names[1]', 'b']);
});

test('a .meta key keeps its whole path for writing, the importer prefix only leaves the label', () => {
  const t = uinspTree([['TextureImporter.mipmaps.enableMipMap', '1']], 'TextureImporter.');
  assert.deepStrictEqual(t.kids.get('mipmaps').kids.get('enableMipMap').leaf, ['TextureImporter.mipmaps.enableMipMap', '1']);
});

test('Euler angles convert as Unity\'s Quaternion.Euler (Z, X, then Y) and back', () => {
  const q = uinspEulerToQuat(0, 90, 0);
  assert.strictEqual(uinspNum(q.y), '0.7071068');
  assert.strictEqual(uinspNum(q.w), '0.7071068');
  for (const e of [{ x: 30, y: 45, z: 60 }, { x: -20, y: 170, z: 5 }, { x: 10, y: -90, z: 0 }]) {
    const back = uinspQuatToEuler(uinspEulerToQuat(e.x, e.y, e.z));
    for (const k of ['x', 'y', 'z']) assert.ok(Math.abs(back[k] - e[k]) < 1e-6, `${k}: ${back[k]} vs ${e[k]}`);
  }
});

test('numbers are written the way Unity writes them', () => {
  assert.strictEqual(uinspNum(-0), '0');
  assert.strictEqual(uinspNum(1e-9), '0');
  assert.strictEqual(uinspNum(0.70710678118), '0.7071068');
  assert.strictEqual(uinspNum(90), '90');
});

test('a folded hierarchy hides what sits under a closed row, and objects outside it are listed after', () => {
  const o = (id, depth, inHierarchy = true) => ({ id, depth, inHierarchy });
  const objects = [o('a', 0), o('a1', 1), o('a1x', 2), o('b', 0), o('b1', 1), o('rs', 0, false)];
  const ids = (exp) => fpVisibleObjects(objects, new Set(exp)).map(r => r.o.id);
  assert.deepStrictEqual(ids([]), ['a', 'b']);
  assert.deepStrictEqual(ids(['a']), ['a', 'a1', 'b']);
  assert.deepStrictEqual(ids(['a', 'a1', 'b']), ['a', 'a1', 'a1x', 'b', 'b1']);
  assert.deepStrictEqual(fpVisibleObjects(objects, new Set()).map(r => r.kids), [true, true]);
});

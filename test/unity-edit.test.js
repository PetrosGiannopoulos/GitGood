// Editing Unity YAML from the smart diff's inspector. Every edit rewrites one value on one line
// and nothing else — a writer that re-serialized, re-indented or lost CRLF would turn a
// one-property change into a whole-file diff, and one that found the wrong line would quietly
// change a different object. Those are the regressions this file is for.
const test = require('node:test');
const assert = require('node:assert');

const { encodeYamlScalar, setUnityValues, objectDocs, multiAssetRows, multiAllProps, metaComponents } = require('../src/main/lib/unity-edit');
const { parseUnityYaml, decodeYamlScalar } = require('../src/main/lib/smart-diff');
const { applyTextureChanges, parseTextureImport } = require('../src/main/lib/texture-import');

const HEAD = '%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n';
const scene = HEAD + `--- !u!1 &100
GameObject:
  m_Component:
  - component: {fileID: 101}
  m_Name: World
  m_IsActive: 1
--- !u!4 &101
Transform:
  m_GameObject: {fileID: 100}
  m_LocalPosition: {x: 0, y: 0, z: 0}
  m_Father: {fileID: 0}
--- !u!114 &102
MonoBehaviour:
  m_GameObject: {fileID: 100}
  m_Script: {fileID: 11500000, guid: aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa, type: 3}
  speed: 5
  label:${" "}
  waypoints:
  - {x: 1, y: 2}
  - {x: 3, y: 4}
  m_Text: 'a very long line that Unity
    wrapped onto a second one'
--- !u!1001 &300
PrefabInstance:
  m_Modification:
    m_TransformParent: {fileID: 0}
    m_Modifications:
    - target: {fileID: 400, guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, type: 3}
      propertyPath: m_Name
      value: Door
      objectReference: {fileID: 0}
    - target: {fileID: 401, guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, type: 3}
      propertyPath: m_LocalPosition.x
      value: 2
      objectReference: {fileID: 0}
    - target: {fileID: 402, guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, type: 3}
      propertyPath: m_LocalPosition.x
      value:${" "}
      objectReference: {fileID: 0}
  m_SourcePrefab: {fileID: 100100000, guid: bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb, type: 3}
`;

const lineDiff = (a, b) => {
  const x = a.split('\n'), y = b.split('\n');
  const out = [];
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) out.push([x[i], y[i]]);
  return out;
};

test('a scalar is rewritten on its own line, nothing else moves', () => {
  const r = setUnityValues(scene, [{ doc: '102', prop: 'speed', value: '7.5', expect: '5' }]);
  assert.deepStrictEqual(r.results, [{ ok: true }]);
  assert.deepStrictEqual(lineDiff(scene, r.text), [['  speed: 5', '  speed: 7.5']]);
});

test('the same key in another document is not touched', () => {
  const r = setUnityValues(scene, [{ doc: '100', prop: 'm_Name', value: 'Planet' }]);
  assert.deepStrictEqual(lineDiff(scene, r.text), [['  m_Name: World', '  m_Name: Planet']]);
});

test('flow maps are written raw and must stay flow maps', () => {
  const r = setUnityValues(scene, [{ doc: '101', prop: 'm_LocalPosition', value: '{x: 1, y: 0, z: -2.5}' }]);
  assert.deepStrictEqual(lineDiff(scene, r.text), [['  m_LocalPosition: {x: 0, y: 0, z: 0}', '  m_LocalPosition: {x: 1, y: 0, z: -2.5}']]);
  const bad = setUnityValues(scene, [{ doc: '101', prop: 'm_LocalPosition', value: '3' }]);
  assert.strictEqual(bad.results[0].ok, false);
  assert.strictEqual(bad.text, scene);
  const broken = setUnityValues(scene, [{ doc: '101', prop: 'm_LocalPosition', value: '{x: 1' }]);
  assert.strictEqual(broken.results[0].ok, false);
});

test('a list item is addressed by index', () => {
  const r = setUnityValues(scene, [{ doc: '102', prop: 'waypoints[1]', value: '{x: 9, y: 9}' }]);
  assert.deepStrictEqual(lineDiff(scene, r.text), [['  - {x: 3, y: 4}', '  - {x: 9, y: 9}']]);
});

test('a wrapped value loses its continuation line', () => {
  const r = setUnityValues(scene, [{ doc: '102', prop: 'm_Text', value: 'short' }]);
  assert.ok(r.results[0].ok);
  assert.match(r.text, /\n {2}m_Text: short\n--- !u!1001/);
});

test('an empty scalar can be filled, a parent map cannot be overwritten', () => {
  const r = setUnityValues(scene, [{ doc: '102', prop: 'label', value: 'Hi' }]);
  assert.deepStrictEqual(lineDiff(scene, r.text), [['  label: ', '  label: Hi']]);
  const p = setUnityValues(scene, [{ doc: '102', prop: 'waypoints', value: 'x' }]);
  assert.strictEqual(p.results[0].ok, false);
});

test('prefab overrides are found by target and property path, not position', () => {
  const r = setUnityValues(scene, [
    { doc: '300', prop: 'override m_LocalPosition.x @401', value: '4', expect: '2' },
    { doc: '300', prop: 'override m_LocalPosition.x @402', value: '1' },
    { doc: '300', prop: 'override m_Name @400', value: 'Gate' },
  ]);
  assert.deepStrictEqual(r.results, [{ ok: true }, { ok: true }, { ok: true }]);
  assert.deepStrictEqual(lineDiff(scene, r.text), [
    ['      value: Door', '      value: Gate'],
    ['      value: 2', '      value: 4'],
    ['      value: ', '      value: 1'],
  ]);
});

test('a value that changed on disk since it was shown is not overwritten', () => {
  const r = setUnityValues(scene, [{ doc: '102', prop: 'speed', value: '9', expect: '6' }]);
  assert.strictEqual(r.results[0].ok, false);
  assert.match(r.results[0].error, /changed on disk/);
  assert.strictEqual(r.text, scene);
});

test('CRLF line endings survive', () => {
  const crlf = scene.replace(/\n/g, '\r\n');
  const r = setUnityValues(crlf, [{ doc: '102', prop: 'speed', value: '6' }]);
  assert.strictEqual(r.text, crlf.replace('  speed: 5\r\n', '  speed: 6\r\n'));
});

test('a missing document or property is reported, not invented', () => {
  const r = setUnityValues(scene, [{ doc: '999', prop: 'speed', value: '1' }, { doc: '102', prop: 'nope', value: '1' }]);
  assert.strictEqual(r.results[0].ok, false);
  assert.strictEqual(r.results[1].ok, false);
  assert.strictEqual(r.text, scene);
});

test('strings are quoted the way Unity writes them, and read back the same', () => {
  for (const s of ['Door', 'Door 2', 'Αθήνα', 'a: b', '- x', 'quote " and \\', 'emoji 😀', '#hash', 'trail ']) {
    const enc = encodeYamlScalar(s);
    assert.strictEqual(decodeYamlScalar(enc), s, `round trip of ${JSON.stringify(s)} via ${enc}`);
  }
  assert.strictEqual(encodeYamlScalar('Door 2'), 'Door 2');
  assert.strictEqual(encodeYamlScalar('Αθ'), '"\\u0391\\u03B8"');
  // And through the writer and the parser the diff uses.
  const r = setUnityValues(scene, [{ doc: '100', prop: 'm_Name', value: 'Κόσμος: 1' }]);
  assert.strictEqual(parseUnityYaml(r.text).get('100').props.get('m_Name'), 'Κόσμος: 1');
});

test('objectDocs lists a GameObject and its components, with every property', () => {
  const docs = parseUnityYaml(scene);
  const comps = objectDocs(docs, '100', { aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa: 'Assets/Scripts/Mover.cs' });
  // Unity's order: the GameObject's m_Component list (only the Transform is listed here), then the rest.
  assert.deepStrictEqual(comps.map(c => c.type), ['GameObject', 'Transform', 'Mover']);
  const mover = comps.find(c => c.type === 'Mover');
  assert.ok(mover.props.some(([k, v]) => k === 'speed' && v === '5'));
  // Bookkeeping lists are not offered for editing.
  assert.ok(!comps[0].props.some(([k]) => k.startsWith('m_Component')));
});

// ---------- several files at once ----------

const mat = (name, metallicAt, metallic, smooth) => HEAD + `--- !u!21 &2100000
Material:
  m_Name: ${name}
  m_SavedProperties:
    m_Floats:
${metallicAt === 0 ? `    - _Metallic: ${metallic}\n    - _Glossiness: ${smooth}` : `    - _Glossiness: ${smooth}\n    - _Metallic: ${metallic}`}
`;

test('one property across several materials matches by name, not list position', () => {
  const files = [
    { path: 'A.mat', before: parseUnityYaml(mat('A', 0, 0, 0.5)), after: parseUnityYaml(mat('A', 0, 1, 0.5)) },
    { path: 'B.mat', before: parseUnityYaml(mat('B', 1, 0, 0.5)), after: parseUnityYaml(mat('B', 1, 0, 0.5)) },
  ];
  const { rows } = multiAssetRows(files);
  assert.strictEqual(rows.length, 1);
  const r = rows[0];
  assert.strictEqual(r.prop, 'm_SavedProperties.m_Floats._Metallic');
  assert.deepStrictEqual(r.entries.map(e => [e.path, e.prop, e.value, e.changed]), [
    ['A.mat', 'm_SavedProperties.m_Floats[0]._Metallic', '1', true],
    ['B.mat', 'm_SavedProperties.m_Floats[1]._Metallic', '0', false],
  ]);
  // Writing it back hits each file's own index.
  const out = setUnityValues(mat('B', 1, 0, 0.5), [{ doc: r.entries[1].doc, prop: r.entries[1].prop, value: '1' }]);
  assert.match(out.text, /- _Glossiness: 0.5\n {4}- _Metallic: 1/);
});

const prefab = (root, scale) => HEAD + `--- !u!1 &1
GameObject:
  m_Component:
  - component: {fileID: 2}
  m_Name: ${root}
--- !u!4 &2
Transform:
  m_GameObject: {fileID: 1}
  m_LocalScale: {x: ${scale}, y: ${scale}, z: ${scale}}
  m_Children:
  - {fileID: 4}
  m_Father: {fileID: 0}
--- !u!1 &3
GameObject:
  m_Component:
  - component: {fileID: 4}
  m_Name: Mesh
--- !u!4 &4
Transform:
  m_GameObject: {fileID: 3}
  m_LocalScale: {x: 1, y: 1, z: 1}
  m_Father: {fileID: 2}
`;

test('prefabs match by path below their root, whatever the root is called', () => {
  const files = [
    { path: 'Tree.prefab', before: parseUnityYaml(prefab('Tree', 1)), after: parseUnityYaml(prefab('Tree', 2)) },
    { path: 'Rock.prefab', before: parseUnityYaml(prefab('Rock', 1)), after: parseUnityYaml(prefab('Rock', 1)) },
  ];
  const { rows } = multiAssetRows(files);
  assert.strictEqual(rows.length, 1);
  assert.strictEqual(rows[0].object, '(root)');
  assert.strictEqual(rows[0].component, 'Transform');
  assert.deepStrictEqual(rows[0].entries.map(e => [e.path, e.doc, e.value]), [
    ['Tree.prefab', '2', '{x: 2, y: 2, z: 2}'],
    ['Rock.prefab', '2', '{x: 1, y: 1, z: 1}'],
  ]);
});

// ---------- ⚙ Properties with several files selected (every shared property) ----------

test('multi Properties: every property the files share, changed or not, each file its own key', () => {
  const files = [
    { path: 'A.mat', docs: parseUnityYaml(mat('A', 0, 1, 0.5)) },
    { path: 'B.mat', docs: parseUnityYaml(mat('B', 1, 0, 0.5)) },
  ];
  const { groups, ambiguous } = multiAllProps(files);
  assert.strictEqual(ambiguous, 0);
  assert.strictEqual(groups.length, 1);
  const rows = new Map(groups[0].rows.map(r => [r.prop, r]));
  // Nothing changed against HEAD here, and yet everything is listed — the inspector, not a diff.
  assert.deepStrictEqual([...rows.keys()].sort(), ['m_Name', 'm_SavedProperties.m_Floats._Glossiness', 'm_SavedProperties.m_Floats._Metallic']);
  // Matched by name, so each file is written at its own list index.
  assert.deepStrictEqual(rows.get('m_SavedProperties.m_Floats._Metallic').entries.map(e => [e.path, e.prop, e.value]), [
    ['A.mat', 'm_SavedProperties.m_Floats[0]._Metallic', '1'],
    ['B.mat', 'm_SavedProperties.m_Floats[1]._Metallic', '0'],
  ]);
});

test('multi Properties: prefabs match below their root; bookkeeping lists are left out', () => {
  const files = [
    { path: 'Tree.prefab', docs: parseUnityYaml(prefab('Tree', 2)) },
    { path: 'Rock.prefab', docs: parseUnityYaml(prefab('Rock', 1)) },
  ];
  const { groups } = multiAllProps(files);
  // The first file's hierarchy order, components in Unity's order.
  assert.deepStrictEqual(groups.map(g => g.object + '|' + g.component),
    ['(root)|GameObject', '(root)|Transform', 'Mesh|GameObject', 'Mesh|Transform']);
  const t = groups[1].rows.find(r => r.prop === 'm_LocalScale');
  assert.deepStrictEqual(t.entries.map(e => [e.path, e.doc, e.value]),
    [['Tree.prefab', '2', '{x: 2, y: 2, z: 2}'], ['Rock.prefab', '2', '{x: 1, y: 1, z: 1}']]);
  assert.ok(!groups.some(g => g.rows.some(r => /^m_(Children|Component)/.test(r.prop))));
});

test('multi Properties: a property or object only some files have is not shown', () => {
  const extra = prefab('Rock', 1).replace('  m_Father: {fileID: 2}\n', '  m_Father: {fileID: 2}\n  m_ConstrainProportionsScale: 1\n');
  const files = [
    { path: 'Tree.prefab', docs: parseUnityYaml(prefab('Tree', 1)) },
    { path: 'Rock.prefab', docs: parseUnityYaml(extra) },
    { path: 'Bare.prefab', docs: parseUnityYaml(HEAD + '--- !u!1 &1\nGameObject:\n  m_Component:\n  - component: {fileID: 2}\n  m_Name: Bare\n' +
      '--- !u!4 &2\nTransform:\n  m_GameObject: {fileID: 1}\n  m_LocalScale: {x: 1, y: 1, z: 1}\n  m_Father: {fileID: 0}\n') },
  ];
  const { groups } = multiAllProps(files);
  // Only the root is in all three (Bare has no Mesh child); Rock's extra property never shows.
  assert.deepStrictEqual(groups.map(g => g.object + '|' + g.component), ['(root)|GameObject', '(root)|Transform']);
  assert.ok(!multiAllProps(files.slice(0, 2)).groups.some(g => g.rows.some(r => r.prop === 'm_ConstrainProportionsScale')));
});

test('multi Properties: a name that means two objects in one file is skipped, not guessed', () => {
  const twins = prefab('Tree', 1) + `--- !u!1 &5
GameObject:
  m_Component:
  - component: {fileID: 6}
  m_Name: Mesh
--- !u!4 &6
Transform:
  m_GameObject: {fileID: 5}
  m_LocalScale: {x: 3, y: 3, z: 3}
  m_Father: {fileID: 2}
`;
  const { groups, ambiguous } = multiAllProps([
    { path: 'Tree.prefab', docs: parseUnityYaml(twins) },
    { path: 'Rock.prefab', docs: parseUnityYaml(prefab('Rock', 1)) },
  ]);
  assert.ok(ambiguous > 0);
  assert.ok(!groups.some(g => g.object === 'Mesh'));
});

test('multi Properties: .meta files match key by key, whole file (doc "")', () => {
  const meta = (guid, order) => `fileFormatVersion: 2
guid: ${guid}
MonoImporter:
  executionOrder: ${order}
  icon: {instanceID: 0}
`;
  const a = metaComponents(meta('11111111111111111111111111111111', 0));
  const b = metaComponents(meta('22222222222222222222222222222222', 100));
  const { groups } = multiAllProps([{ path: 'A.cs.meta', meta: a }, { path: 'B.cs.meta', meta: b }]);
  const rows = groups.flatMap(g => g.rows);
  const order = rows.find(r => /executionOrder$/.test(r.prop));
  assert.deepStrictEqual(order.entries.map(e => [e.path, e.doc, e.value]), [['A.cs.meta', '', '0'], ['B.cs.meta', '', '100']]);
});

// ---------- texture import settings ----------

const meta = `fileFormatVersion: 2
guid: 0123456789abcdef0123456789abcdef
TextureImporter:
  serializedVersion: 12
  mipmaps:
    enableMipMap: 1
    sRGBTexture: 1
  isReadable: 0
  maxTextureSize: 2048
  textureSettings:
    serializedVersion: 2
    filterMode: 1
    wrapU: 0
    wrapV: 0
    wrapW: 0
  compressionQuality: 50
  spriteMode: 0
  textureType: 0
  platformSettings:
  - serializedVersion: 3
    buildTarget: DefaultTexturePlatform
    maxTextureSize: 2048
    textureFormat: -1
    textureCompression: 1
    compressionQuality: 50
    crunchedCompression: 0
    overridden: 0
  - serializedVersion: 3
    buildTarget: Standalone
    maxTextureSize: 2048
    textureFormat: -1
    textureCompression: 1
    compressionQuality: 50
    crunchedCompression: 0
    overridden: 0
  spriteSheet:
    serializedVersion: 2
  userData:${" "}
`;

test('texture settings are written by field, the Default size mirrored to the legacy key', () => {
  const r = applyTextureChanges(meta, [{ field: 'maxTextureSize', value: 512 }, { field: 'mipmaps', value: 0 }, { field: 'wrapMode', value: 1 }]);
  assert.ifError(r.error);
  const s = parseTextureImport(r.text);
  assert.strictEqual(s.default.maxTextureSize, 512);
  assert.strictEqual(s.mipmaps, 0);
  assert.strictEqual(s.wrapU, 1);
  assert.strictEqual(s.wrapV, 1);
  assert.match(r.text, /\n {2}maxTextureSize: 512\n/);
  assert.match(r.text, /wrapW: 0/);   // W is a 3D texture's, left alone
  // Standalone's own entry is not the Default's.
  assert.strictEqual(s.platforms[0].maxTextureSize, 2048);
});

test('switching a texture to Sprite picks sprite mode Single', () => {
  const r = applyTextureChanges(meta, [{ field: 'textureType', value: 8 }]);
  const s = parseTextureImport(r.text);
  assert.strictEqual(s.textureType, 8);
  assert.strictEqual(s.spriteMode, 1);
});

test('an override is switched on in place, or added from the Default entry', () => {
  const on = parseTextureImport(applyTextureChanges(meta, [
    { field: 'overridden', value: 1, platform: 'Standalone' }, { field: 'maxTextureSize', value: 1024, platform: 'Standalone' },
  ]).text);
  assert.deepStrictEqual([on.platforms[0].overridden, on.platforms[0].maxTextureSize], [true, 1024]);

  const r = applyTextureChanges(meta, [
    { field: 'overridden', value: 1, platform: 'Android' }, { field: 'maxTextureSize', value: 256, platform: 'Android' },
    { field: 'format', value: 50, platform: 'Android' },
  ]);
  assert.ifError(r.error);
  const s = parseTextureImport(r.text);
  const a = s.platforms.find(p => p.target === 'Android');
  assert.deepStrictEqual([a.overridden, a.maxTextureSize, a.format], [true, 256, 50]);
  // Inserted as the last platform entry, before the next key, indented like its siblings.
  assert.match(r.text, /buildTarget: Standalone[\s\S]*\n {2}- serializedVersion: 3\n {4}buildTarget: Android\n[\s\S]*\n {2}spriteSheet:/);
  assert.strictEqual(s.default.maxTextureSize, 2048);
});

test('a value that is not a number is refused, the file unchanged', () => {
  const r = applyTextureChanges(meta, [{ field: 'maxTextureSize', value: 'big' }]);
  assert.ok(r.error);
});

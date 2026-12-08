// The Changes tab's ⚙ Properties view. Its switches rewrite real files — line endings, the
// byte-order mark, .gitattributes — so a converter that touched a byte it should not have, or
// an attributes edit that matched a neighbouring path, would change something nobody asked
// for. The Unity half lists every object in a file and reads a .meta whole.
const test = require('node:test');
const assert = require('node:assert');

const fp = require('../src/main/lib/file-props');
const { fileObjectList, metaComponents, hasDocs, setUnityValues } = require('../src/main/lib/unity-edit');
const { parseUnityYaml } = require('../src/main/lib/smart-diff');

const B = (s) => Buffer.from(s, 'latin1');

test('textFacts: line endings counted by kind, mixed when more than one', () => {
  assert.deepStrictEqual(
    (({ eol, crlf, lf, cr, finalNewline }) => ({ eol, crlf, lf, cr, finalNewline }))(fp.textFacts(B('a\r\nb\r\n'))),
    { eol: 'crlf', crlf: 2, lf: 0, cr: 0, finalNewline: true });
  assert.strictEqual(fp.textFacts(B('a\nb')).eol, 'lf');
  assert.strictEqual(fp.textFacts(B('a\nb\r\n')).eol, 'mixed');
  assert.strictEqual(fp.textFacts(B('one line')).eol, 'none');
  assert.strictEqual(fp.textFacts(B('a\rb')).eol, 'cr');
});

test('textFacts: BOMs, binary by git\'s NUL rule, and UTF-16 is text but not rewritable', () => {
  assert.strictEqual(fp.textFacts(Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a])).bom, 'utf8');
  const bin = fp.textFacts(Buffer.from([0x89, 0x50, 0x00, 0x0a]));
  assert.strictEqual(bin.binary, true);
  assert.strictEqual(bin.lf, 0, 'a binary file has no line endings to count');
  const wide = fp.textFacts(Buffer.from([0xff, 0xfe, 0x61, 0x00, 0x0a, 0x00]));
  assert.deepStrictEqual([wide.bom, wide.wide, wide.binary], ['utf16le', true, false]);
});

test('convertEol: every CRLF and LF becomes one kind; a lone CR and the BOM are untouched', () => {
  const src = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), B('a\r\nb\nc\rd\r\n')]);
  assert.deepStrictEqual(fp.convertEol(src, 'lf'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), B('a\nb\nc\rd\n')]));
  assert.deepStrictEqual(fp.convertEol(src, 'crlf'), Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), B('a\r\nb\r\nc\rd\r\n')]));
  // Converting twice changes nothing more — the CRLF output is not doubled to CRCRLF.
  assert.deepStrictEqual(fp.convertEol(fp.convertEol(src, 'crlf'), 'crlf'), fp.convertEol(src, 'crlf'));
  assert.throws(() => fp.convertEol(src, 'cr'));
});

test('setUtf8Bom adds and removes exactly three bytes, and is a no-op when already right', () => {
  const plain = B('x\n');
  const withBom = fp.setUtf8Bom(plain, true);
  assert.deepStrictEqual([...withBom.subarray(0, 3)], [0xef, 0xbb, 0xbf]);
  assert.deepStrictEqual(fp.setUtf8Bom(withBom, false), plain);
  assert.strictEqual(fp.setUtf8Bom(plain, false), plain);
  assert.strictEqual(fp.setUtf8Bom(withBom, true), withBom);
});

test('git output: index mode, ls-files -v tags, check-attr -z', () => {
  assert.deepStrictEqual(fp.parseIndexEntry('100755 0123abcd 0\ttools/run.sh\0'),
    { mode: '100755', stage: 0, executable: true, symlink: false, gitlink: false });
  assert.strictEqual(fp.parseIndexEntry(''), null);
  const tags = fp.parseLsFilesTags('H a.txt\0h b c.txt\0S d.txt\0s e.txt\0');
  assert.deepStrictEqual(tags.map(t => [t.path, t.assumeUnchanged, t.skipWorktree]),
    [['a.txt', false, false], ['b c.txt', true, false], ['d.txt', false, true], ['e.txt', true, true]]);
  assert.deepStrictEqual(fp.parseCheckAttr('a b.png\0filter\0lfs\0a b.png\0text\0unset\0'),
    [{ name: 'filter', value: 'lfs' }, { name: 'text', value: 'unset' }]);
});

test('git output for many paths at once: one call answers every selected file', () => {
  // A conflicted path has three stages; the first is kept. A path with a tab-free space is fine.
  // (\x00, not \0: "\0100755" would read as an octal escape)
  const idx = fp.parseIndexEntries('100644 aa 0\ta b.cs\x00100755 bb 1\tc.sh\x00100644 cc 2\tc.sh\x00160000 dd 0\tsub\x00');
  assert.deepStrictEqual([...idx.keys()], ['a b.cs', 'c.sh', 'sub']);
  assert.strictEqual(idx.get('c.sh').executable, true);
  assert.strictEqual(idx.get('sub').gitlink, true);
  assert.strictEqual(fp.parseIndexEntries('').size, 0);
  const attrs = fp.parseCheckAttrMany('a.png\0filter\0lfs\0a.png\0diff\0lfs\0b.cs\0text\0auto\0');
  assert.deepStrictEqual(attrs.get('a.png'), [{ name: 'filter', value: 'lfs' }, { name: 'diff', value: 'lfs' }]);
  assert.deepStrictEqual(attrs.get('b.cs'), [{ name: 'text', value: 'auto' }]);
  assert.strictEqual(attrs.has('c.txt'), false);
});

test('.gitattributes: one path in or out of LFS, the neighbour with a similar name untouched', () => {
  const path = 'Assets/Art/[Big] tree.psd';
  const pat = '/Assets/Art/\\[Big\\][[:space:]]tree.psd';
  const base = '*.psd filter=lfs diff=lfs merge=lfs -text\r\n/Assets/Art/\\[Big\\][[:space:]]tree.psd.meta -text\r\n';
  const out = fp.withLfsLine(base, path, false);
  assert.ok(out.startsWith(base), 'existing lines kept byte-for-byte');
  assert.ok(out.includes(`${pat} !filter !diff !merge\r\n`), 'opt-out written with the file\'s CRLF');
  assert.deepStrictEqual(fp.linesForPath(out, path), [`${pat} !filter !diff !merge`]);
  // Putting it back first removes the opt-out — the .meta's line (a different path) survives.
  const back = fp.removePathLines(out, path);
  assert.ok(!back.includes('!filter'));
  assert.ok(back.includes('tree.psd.meta -text'));
  // And a track line replaces an opt-out rather than sitting beside it.
  const tracked = fp.withLfsLine(out, path, true);
  assert.deepStrictEqual(fp.linesForPath(tracked, path), [`${pat} filter=lfs diff=lfs merge=lfs -text`]);
  assert.strictEqual(fp.withLfsLine(tracked, path, true), tracked, 'idempotent');
});

test('.gitattributes: taking back the only line also takes back its header — the file is as before', () => {
  const base = '*.psd filter=lfs diff=lfs merge=lfs -text\n';
  const added = fp.withLfsLine(base, 'notes.txt', true);
  assert.ok(added.includes(fp.LFS_TRACK_HEADER));
  assert.strictEqual(fp.removePathLines(added, 'notes.txt'), base);
  assert.strictEqual(fp.removePathLines(fp.withLfsLine('', 'notes.txt', true), 'notes.txt'), '', 'a file we created is emptied');
  // A header that still heads another path's line stays.
  const two = fp.withLfsLine(added, 'other.txt', true);
  const one = fp.removePathLines(two, 'notes.txt');
  assert.ok(one.includes(fp.LFS_TRACK_HEADER) && one.includes('/other.txt filter=lfs'));
});

const HEAD = '%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n';
const scene = HEAD + `--- !u!1 &100
GameObject:
  m_Component:
  - component: {fileID: 101}
  m_Name: Root
--- !u!4 &101
Transform:
  m_GameObject: {fileID: 100}
  m_Children:
  - {fileID: 201}
  m_Father: {fileID: 0}
--- !u!1 &200
GameObject:
  m_Component:
  - component: {fileID: 201}
  - component: {fileID: 202}
  m_Name: Child
--- !u!4 &201
Transform:
  m_GameObject: {fileID: 200}
  m_Children: []
  m_Father: {fileID: 101}
--- !u!108 &202
Light:
  m_GameObject: {fileID: 200}
  m_Intensity: 1
--- !u!104 &2
RenderSettings:
  m_Fog: 0
`;

test('fileObjectList: the hierarchy depth-first, then what is outside it, unchanged objects included', () => {
  const list = fileObjectList(parseUnityYaml(scene));
  assert.deepStrictEqual(list.map(o => [o.name, o.depth, o.parent, o.inHierarchy]),
    [['Root', 0, '', true], ['Child', 1, 'Root', true], ['RenderSettings', 0, '', false]]);
  assert.ok(list[1].comps.includes('Light'));
  assert.strictEqual(hasDocs(scene), true);
});

const meta = `fileFormatVersion: 2\r
guid: 0123456789abcdef0123456789abcdef\r
ModelImporter:\r
  serializedVersion: 21\r
  materials:\r
    materialImportMode: 2\r
  userData: \r
  assetBundleName:\r
`;

test('metaComponents: the importer whole, empty values included, parents not', () => {
  assert.strictEqual(hasDocs(meta), false);
  const comps = metaComponents(meta);
  assert.deepStrictEqual(comps.map(c => c.type), ['ModelImporter', 'File']);
  const props = comps[0].props.map(p => p[0]);
  assert.ok(props.includes('ModelImporter.assetBundleName'));
  assert.ok(props.includes('ModelImporter.userData'));
  assert.ok(!props.includes('ModelImporter.materials'), 'a key that holds other keys is not a value');
  assert.strictEqual(comps[0].strip, 'ModelImporter.');
});

test('a .meta value is written with doc "" (the whole file), empty ones too, CRLF kept', () => {
  const r = setUnityValues(meta, [
    { doc: '', prop: 'ModelImporter.assetBundleName', value: 'level 1', expect: '' },
    { doc: '', prop: 'ModelImporter.materials.materialImportMode', value: '1', expect: '2' },
  ]);
  assert.deepStrictEqual(r.results, [{ ok: true }, { ok: true }]);
  assert.strictEqual(r.text, meta.replace('assetBundleName:\r', 'assetBundleName: level 1\r').replace('materialImportMode: 2', 'materialImportMode: 1'));
});

'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { addPackageEntries } = require('../analyzer/package-entries.js');

function fixture(t, files, modules) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-manifest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, body] of Object.entries(files)) {
    const destination = path.join(root, file);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, body);
  }
  const nodes = modules.map(file => ({ id: 'js:module:' + file, path: file, kind: 'module' }));
  const graph = { nodes, edges: [], entries: ['js:module:' + modules[0]], warnings: [] };
  addPackageEntries(root, Object.keys(files).filter(file => path.basename(file) === 'package.json'), graph);
  const entries = graph.nodes.filter(node => node.kind === 'entry').map(node => ({
    ...node, edges: graph.edges.filter(edge => edge.from === node.id)
  }));
  for (const entry of entries) {
    assert.ok(entry.id.startsWith('pkg:'));
    assert.ok(graph.entries.includes(entry.id));
    assert.ok(entry.edges.length > 0);
    for (const edge of entry.edges) {
      assert.equal(edge.line, entry.line);
      assert.equal(edge.path, entry.path);
      assert.ok(nodes.some(node => node.kind === 'module' && node.id === edge.to));
    }
  }
  assert.equal(new Set(graph.entries).size, graph.entries.length);
  assert.equal(graph.entries.at(-1), 'js:module:' + modules[0]);
  return { entries, graph };
}

test('scripts resolve to the module from the correct package and anchor the actual JSON value', t => {
  const body = String.raw`{
    "name":"worker",
    "metadata":{"start":"node src/server"},
    "scripts":{"st\u0061rt":
      "node --watch src/ser\u0076er",
      "dev": "npm run proxy",
      "proxy": "npm start",
      "watch": "NODE_ENV=development tsx watch 'src/worker entry.ts' --color"}
  }`;
  const { entries, graph } = fixture(t, {
    'a/package.json': body, 'b/package.json': '{"name":"worker","scripts":{"start":"node src/server"}}'
  }, ['a/src/server.js', 'b/src/server.js', 'a/src/worker entry.ts']);
  const expected = [
    ['a/package.json', 'npm start', 5, 'a/src/server.js'],
    ['a/package.json', 'npm run dev', 6, 'a/src/server.js'],
    ['a/package.json', 'npm run proxy', 7, 'a/src/server.js'],
    ['a/package.json', 'npm run watch', 8, 'a/src/worker entry.ts'],
    ['b/package.json', 'npm start', 1, 'b/src/server.js']
  ];
  assert.equal(entries.length, expected.length);
  for (const [manifest, command, line, module] of expected) {
    const entry = entries.find(node => node.path === manifest && node.label.includes(command));
    assert.ok(entry, command);
    assert.equal(entry.line, line);
    assert.equal(entry.edges[0].to, 'js:module:' + module);
  }
  assert.equal(new Set(entries.map(entry => entry.label)).size, expected.length);
  assert.ok(graph.entries[0].startsWith('pkg:'));
});

test('explicit bin, main and conditional exports represent distinct declarations', t => {
  const { entries } = fixture(t, { 'package.json': `{"name":"tool",
    "main":"src/index",
    "bin":{"tool":"./cli.cjs"},
    "exports":{".":{"import":"./public.mjs",
      "require":"./public.cjs","types":"./public.d.ts"},
      "./sub":"./src/sub.js","./*":"./cli.cjs",
      "./external":"../other.js"}
  }` }, ['src/index.ts', 'cli.cjs', 'public.mjs', 'public.cjs', 'public.d.ts', 'src/sub.js']);
  assert.deepEqual(entries.map(entry => [entry.line, entry.edges[0].to]).sort(), [
    [2, 'js:module:src/index.ts'], [3, 'js:module:cli.cjs'], [4, 'js:module:public.mjs'],
    [5, 'js:module:public.cjs'], [6, 'js:module:src/sub.js']
  ].sort());
});

test('ambiguous, dynamic, external and missing dispatch targets create no entries', t => {
  const scripts = {
    dynamic: 'node ${ENTRY}', chained: 'node file.js && node other.js', indirect: 'sh -c "node file.js"',
    unknown: 'node --mystery file.js', missing: 'node missing.js', shell: 'node $(touch marker)',
    cycleA: 'npm run cycleB', cycleB: 'npm run cycleA', remote: 'node https://example.com/file.js',
    outside: 'node ../../file.js', dependency: 'node node_modules/d/file.js',
    wrongWorkspace: 'npm run positive -w other', bareArgs: 'npm run positive --workspace=other',
    declaration: 'node file.d.ts', ambiguous: 'tsx src/app', eval: 'node -e "0" file.js',
    positive: 'node file.js'
  };
  const { entries } = fixture(t, {
    'package.json': JSON.stringify({ scripts }),
    'broken/package.json': '{"bad"',
    'valid-but-empty/package.json': 'null'
  }, ['file.js', 'file.d.ts', 'node_modules/d/file.js', 'src/app.ts', 'src/app.tsx']);
  assert.deepEqual(entries.map(node => node.label), ['npm run positive']);
});

test('frontend launches connect to declared Vite modules and the CRA application entry', t => {
  const { entries } = fixture(t, {
    'client/package.json': '{"scripts":{"dev":"vite","build":"vite build"}}',
    'client/index.html': `<!-- <script type="module" src="wrong.js"></script> -->
      <script>const fake = '<script type="module" src="./wrong.js">';</script>
      <script src="/src/main.tsx" type='module'></script>
      <script type="module" src="https://cdn.invalid/wrong.js"></script>`,
    'legacy/package.json': '{"scripts":{"start":"react-scripts start"}}'
  }, ['client/src/main.tsx', 'client/wrong.js', 'legacy/src/index.jsx']);
  assert.deepEqual(entries.map(node => node.edges[0].to).sort(), [
    'js:module:client/src/main.tsx', 'js:module:legacy/src/index.jsx'
  ]);
});

test('a root launch through node dot follows package main, and a string bin uses its declared name', t => {
  const { entries } = fixture(t, { 'package.json': `{
    "name":"@tools/format","scripts":{"start":"node ."},
    "main":"./lib/entry.js","bin":
    "./bin/format.js"
  }` }, ['index.js', 'lib/entry.js', 'bin/format.js']);
  assert.equal(entries.find(e => e.label === 'npm start').edges[0].to, 'js:module:lib/entry.js');
  const bin = entries.find(e => e.label.includes('format'));
  assert.equal(bin.line, 4);
  assert.equal(bin.edges[0].to, 'js:module:bin/format.js');
});

test('directory spelling, runtime switches and alias arguments cannot invent launches', t => {
  const { entries } = fixture(t, { 'package.json': JSON.stringify({ scripts: {
    directory: 'node lib/', mismatched: 'node main.js/', immediate: 'tsx --print src/index.ts',
    invalid: 'node --transpileOnly main.js', alias: 'npm run dev -- build', dev: 'vite'
  }}), 'index.html': '<script type="module" src="main.js"></script>' },
  ['lib.js', 'lib/index.js', 'main.js', 'src/index.ts']);
  assert.deepEqual(entries.map(e => [e.label, e.edges[0].to]).sort(), [
    ['npm run dev', 'js:module:main.js'], ['npm run directory', 'js:module:lib/index.js']
  ]);
});

test('a manifest symlink outside the root and unrelated project scripts stay untouched', t => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-symlink-'));
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const root = path.join(parent, 'project');
  fs.mkdirSync(root);
  const outside = path.join(parent, 'outside.json');
  fs.writeFileSync(outside, '{"scripts":{"start":"node main.js"}}');
  fs.symlinkSync(outside, path.join(root, 'package.json'));
  const graph = { nodes: [{ id: 'js:module:main.js', path: 'main.js', kind: 'module' }], edges: [], entries: [] };
  addPackageEntries(root, ['package.json'], graph);
  assert.deepEqual(graph.entries, []);
});

'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { analyzeJavaScript } = require('../analyzer/javascript.js');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-explorer-js-'));
const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-explorer-js-outside-'));
try {
  const files = {
    'src/store.ts': 'export function save() {}\nexport const drop = () => save();\nexport class DB { write() { save() } }',
    'src/barrel.ts': "export { save as persist } from './store.js';",
    'ui/App.tsx': [
      "import { persist } from '@core/barrel';",
      "import { DB } from '@core/store';",
      'const Button = () => <button/>;',
      'export function App() {',
      '  const click = () => { persist(); new DB().write() };',
      '  return <Button onClick={click}/>;',
      '}',
      'function hidden(persist: () => void) { persist() }',
      'App();',
    ].join('\n'),
    'legacy/base.cjs': 'function leaf() {}\nexports.save = () => leaf();\nexports.reset = leaf;',
    'legacy/api.cjs': 'const { save: store } = require("./base.cjs");\nfunction run() { store(); }\nmodule.exports = { run };',
    'legacy/main.cjs': [
      'const api = require("./api.cjs");', 'api.run();',
      'const { reset } = require("./base.cjs");', 'reset();',
      'function shadow(require) { require("./api.cjs").run(); }',
      'const directly = require("./direct.cjs"); directly();',
    ].join('\n'),
    'legacy/direct.cjs': 'module.exports = function direct() {};',
    'entry.mjs': 'import { go } from "./task.mjs";\ngo();',
    'task.mjs': 'export function go() { import("./late.mjs") }',
    'late.mjs': 'export default function late() {}',
    'plain.js': 'function run() {}\nfunction start() { function run() {}\nrun(); }\nstart();',
    'api/routes.ts': [
      'import express, { Router as makeRouter } from "express";',
      'import { persist } from "@core/barrel";', 'const app = express(); const router = makeRouter();',
      'const handle = () => persist();', 'app.get("/events", handle);',
      'router.post("/store", (_req, _res) => persist());',
      'declare const unrelated: any; unrelated.get("/fake", handle);',
      'function shadow(app: any) { app.get("/also-fake", handle) }',
      'declare const el: HTMLElement; el.addEventListener("click", handle);',
    ].join('\n'),
    'api/legacy.cjs': [
      'const { Router: make } = require("express");', 'const router = make();',
      'const store = require("../legacy/base.cjs");', 'router.patch("/changes", store.save);',
    ].join('\n'),
    'typed/cjs.cts': 'function act() {}\nmodule.exports = {act};',
    'typed/entry.cts': 'const { act: work } = require("./cjs.cjs"); work();\nconst t = require("../src/store.js"); t.save();',
    'typed/indirect.ts': [
      'function real(x: number) {}', 'function other(x: number) {}', 'let temp = real; temp = other; temp(0);',
      'function indirect(cb: typeof real) { cb(0) }',
    ].join('\n'),
    'ui/Inline.tsx': [
      'const pair = { save: () => 1, load: () => 2 };',
      'const Multiline =', '  () => <button onClick={() => pair.save()} />;',
    ].join('\n'),
    'side.js': "require('node:fs').writeFileSync('SHOULD_NEVER_EXIST', '');",
  };
  for (const [rel, body] of Object.entries(files)) {
    const destination = path.join(root, rel);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.writeFileSync(destination, body);
  }
  fs.writeFileSync(path.join(root, 'tsconfig.json'), '{"compilerOptions":{"paths":{"@core/*":["./src/*"]}}}');
  fs.writeFileSync(path.join(outside, 'excluded.js'), 'export function outside() {}');
  fs.symlinkSync(path.join(outside, 'excluded.js'), path.join(root, 'linked.js'));
  const inputs = [...Object.keys(files), 'linked.js', '../bad.js'];
  const graph = analyzeJavaScript(root, inputs);
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const lines = graph.edges.map(e => [nodes.get(e.from)?.path, nodes.get(e.from)?.label,
    e.label, nodes.get(e.to)?.path, nodes.get(e.to)?.label, e.line]);
  function expectEdge(sourceFile, source, label, destFile, dest, line) {
    assert.ok(lines.some(r => r[0] === sourceFile && (!source || r[1] === source) &&
      r[2] === label && r[3] === destFile && (!dest || r[4] === dest) && r[5] === line),
      JSON.stringify({missing:[sourceFile,source,label,destFile,dest,line], lines}, null, 1));
  }
  for (const p of Object.keys(files)) assert.equal(nodes.get('js:module:' + p)?.kind, 'module', p);
  expectEdge('ui/App.tsx', 'App.click', 'calls', 'src/store.ts', 'save', 5);
  expectEdge('ui/App.tsx', 'App.click', 'calls', 'src/store.ts', 'DB.write', 5);
  expectEdge('ui/App.tsx', 'App', 'onClick', 'ui/App.tsx', 'App.click', 6);
  expectEdge('ui/App.tsx', 'App', 'renders', 'ui/App.tsx', 'Button', 6);
  expectEdge('ui/App.tsx', null, 'calls', 'ui/App.tsx', 'App', 9);
  expectEdge('legacy/main.cjs', null, 'calls', 'legacy/api.cjs', 'run', 2);
  expectEdge('legacy/api.cjs', 'run', 'calls', 'legacy/base.cjs', 'save', 2);
  expectEdge('legacy/base.cjs', 'save', 'calls', 'legacy/base.cjs', 'leaf', 2);
  expectEdge('legacy/main.cjs', null, 'calls', 'legacy/base.cjs', 'leaf', 4);
  expectEdge('legacy/main.cjs', null, 'calls', 'legacy/direct.cjs', 'direct', 6);
  expectEdge('entry.mjs', null, 'calls', 'task.mjs', 'go', 2);
  expectEdge('task.mjs', 'go', 'loads', 'late.mjs', null, 1);
  expectEdge('plain.js', 'start', 'calls', 'plain.js', 'start.run', 3);
  expectEdge('api/routes.ts', 'GET /events', 'handles', 'api/routes.ts', 'handle', 5);
  expectEdge('api/routes.ts', 'POST /store', 'handles', 'api/routes.ts', null, 6);
  expectEdge('api/legacy.cjs', 'PATCH /changes', 'handles', 'legacy/base.cjs', 'save', 4);
  expectEdge('api/routes.ts', null, 'on click', 'api/routes.ts', 'handle', 9);
  expectEdge('typed/entry.cts', null, 'calls', 'typed/cjs.cts', 'act', 1);
  expectEdge('typed/entry.cts', null, 'calls', 'src/store.ts', 'save', 2);
  expectEdge('legacy/direct.cjs', null, 'exports', 'legacy/direct.cjs', 'direct', 1);
  expectEdge('src/barrel.ts', null, 'exports', 'src/store.ts', 'save', 1);
  expectEdge('src/store.ts', null, 'exposes method', 'src/store.ts', 'DB.write', 3);
  assert.ok(!lines.some(r => r[0] === 'typed/indirect.ts' && r[4] === 'real'));
  function symbolAt(relative, line, name) {
    const column = files[relative].split('\n')[line - 1].indexOf(name) + 1;
    assert.ok(column > 0);
    return graph.nodes.filter(n => n.path === relative && n.kind === 'function' && n.line <= line && n.endLine >= line &&
      (line !== n.line || column >= n.startColumn) && (line !== n.endLine || column < n.endColumn))
      .sort((a,b) => a.endLine - a.line - (b.endLine - b.line) || b.startColumn - a.startColumn)[0];
  }
  assert.equal(symbolAt('ui/Inline.tsx', 1, 'load')?.label.split('.').pop(), 'load');
  assert.equal(symbolAt('ui/Inline.tsx', 2, 'Multiline')?.label, 'Multiline');
  assert.equal(symbolAt('ui/Inline.tsx', 3, 'onClick')?.label, 'Multiline.onClick');
  assert.ok(!graph.nodes.some(n => n.label.includes('/fake') || n.label.includes('/also-fake')));
  assert.ok(graph.entries.some(id => nodes.get(id).label === 'GET /events'));
  assert.ok(graph.nodes.filter(n => n.kind === 'function').every(n => n.startColumn > 0 && n.endColumn > 0));
  assert.ok(!lines.some(r => ['hidden','shadow'].includes(r[1]) && ['calls','loads','handles'].includes(r[2])), JSON.stringify(lines));
  assert.ok(!graph.nodes.some(n => n.path === 'linked.js' || n.path === '../bad.js'));
  assert.ok(graph.entries.includes('js:module:ui/App.tsx'));
  assert.ok(graph.entries.some(id => nodes.get(id).label === 'save'));
  assert.ok(!fs.existsSync(path.join(root, 'SHOULD_NEVER_EXIST')));
  assert.ok(!fs.existsSync(path.resolve('SHOULD_NEVER_EXIST')));
  const callSites = graph.edges.filter(e => e.path === 'ui/App.tsx' && e.line === 5 && e.label === 'calls');
  assert.equal(callSites.length, 2);
  assert.ok(callSites[0].startColumn < callSites[0].endColumn && callSites[0].endColumn < callSites[1].startColumn);
  assert.equal(new Set(graph.edges.map(e=>e.id)).size, graph.edges.length);
  assert.deepEqual(graph, analyzeJavaScript(root, inputs.reverse()));
  console.log('Passed ES modules, CommonJS, TypeScript aliases, TSX callbacks, lexical scopes, bounds, and graph determinism');
} finally {
  fs.rmSync(root, {recursive:true, force:true});
  fs.rmSync(outside, {recursive:true, force:true});
}

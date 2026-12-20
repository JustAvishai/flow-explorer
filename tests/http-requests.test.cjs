'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { analyzeJavaScript } = require('../analyzer/javascript');
const { linkRequests } = require('../analyzer/http-requests');

test('fetch and resolved local URL wrappers link only to unique matching mounted routes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flow-http-'));
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}));
  fs.writeFileSync(path.join(dir, 'http.ts'), 'export function read(url: string) { return fetch(url) }');
  fs.writeFileSync(path.join(dir, 'app.ts'), [
    "import {read as load} from './http';",
    'export function go(id) {',
    '  load(`/api/orders/${id}?from=ui`);',
    '  fetch(`/api/tasks/${id}/retry`, {method:"POST"});',
    '  fetch("//elsewhere/api/orders/1"); fetch("https://elsewhere/api/orders/1");',
    '  fetch("/api/orders/1", {method: id}); fetch("/api/orders/1", {...id});',
    '  fetch("/api/shadowed"); fetch("/api/duplicate");',
    '}',
    'export function other(fetch) { return fetch("/api/orders/2") }'
  ].join('\n'));
  const graph = analyzeJavaScript(dir, ['app.ts','http.ts']);
  const labels = ['GET /api/orders/{order}', 'POST /api/tasks/{task}/retry', 'GET /api/duplicate',
    'GET /api/duplicate', 'GET /api/shadowed'];
  labels.forEach((label,i) => graph.nodes.push({id:String(i), kind:'endpoint', label, mountedRoute:i !== 4}));
  linkRequests(graph, graph.requests);
  const hits = graph.edges.filter(e => e.label === 'requests');
  assert.deepEqual(hits.map(e => [e.to,e.path,e.line]).sort(), [['0','app.ts',3],['1','app.ts',4]]);
  assert.match(hits.find(e => e.to === '0').detail, /http.ts:1/);
});

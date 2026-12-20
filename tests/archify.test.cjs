'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { Worker } = require('node:worker_threads');
const { once } = require('node:events');
const { sceneFor, diagramFor } = require('../media/archify-map');

test('a projected route retains its source hops and renders with the bundled worker', async () => {
  const records = [
    {id: 'start', label: 'POST /<item>', kind: 'endpoint', path: 'routes.py', line: 7},
    {id: 'handler', label: 'handle', kind: 'function'},
    {id: 'topic', label: 'orders & returns', kind: 'topic'}
  ];
  const nodes = new Map(records.map(n => [n.id, n]));
  const edges = new Map([
    ['a', {from: 'start', to: 'handler', label: 'handles'}],
    ['b', {from: 'handler', to: 'topic', label: 'Publishes · inferred'}]
  ]);
  const scene = sceneFor('start', id => ({items: id === 'start' ? [{edge: edges.get('b'), path: ['a', 'b']}] : [], clipped: false}));
  assert.deepEqual(scene, {ids: ['start', 'topic'], routes: [{from: 'start', path: ['a', 'b']}], limited: false});
  const ir = diagramFor(scene, nodes, edges);
  assert.deepEqual(ir.connections[0], {id: 'e0', from: 'n0', to: 'n1', label: 'Publishes · inferred'});
  const worker = new Worker(require.resolve('../archify-worker.mjs'), {workerData: ir, env: {}});
  try {
    const [svg] = await once(worker, 'message');
    assert.match(svg, /data-node-id="n1"/);
    assert.match(svg, /data-edge-id="e0"/);
    assert.match(svg, /orders &amp; returns/);
    assert.match(svg, /POST \/&lt;item&gt;/);
    assert.doesNotMatch(svg, /NaN/);
  } finally { await worker.terminate(); }
  assert.throws(() => diagramFor({...scene, routes: [{from: 'start', path: ['b']}]}, nodes, edges));
});

test('file-only entries, repeated calls, cycles and large neighborhoods stay browsable', () => {
  const leaf = sceneFor('main.js', () => ({items: [], clipped: false}));
  assert.deepEqual(leaf.ids, ['main.js']);
  assert.deepEqual(leaf.routes, []);
  const branch = (to, id) => ({edge: {to}, path: [id]});
  const cycle = sceneFor('entry', from => ({clipped: false, items: from === 'entry'
    ? [branch('run', 'a'), branch('run', 'b')] : [branch('entry', 'c')]}));
  assert.deepEqual(cycle.ids, ['entry', 'run']);
  assert.equal(cycle.routes.length, 2);
  assert.equal(cycle.limited, true);
  const large = sceneFor('entry', from => ({clipped: false,
    items: Array.from({length: 10}, (_, i) => branch(from + i, from + '-' + i))}));
  assert.equal(large.ids.length, 12);
  assert(large.routes.length <= 18);
  assert.equal(large.limited, true);
});

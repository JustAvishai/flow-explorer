'use strict';
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {FlowTree} = require('../flow-tree');
const vscode = {
  TreeItem: class { constructor(label, state) { this.label=label; this.collapsibleState=state; } },
  TreeItemCollapsibleState: {None:0, Collapsed:1},
  ThemeIcon: class {}, EventEmitter: class { fire() {} dispose() {} }
};
const node = id => ({id, kind:'function', label:id, path:'src/source.py', line:1});
const edge = (from, to) => ({from, to, label:'calls'});

test('the navigator keeps nested and shared callees under each caller, and terminates cycles', () => {
  const t = new FlowTree(vscode);
  t.reset({nodes:['ingest','enqueue','process','get_publisher'].map(node),
    suggestedEntries:['ingest'], preferredEntry:'ingest',
    edges:[edge('ingest','enqueue'), edge('ingest','enqueue'), edge('ingest','process'),
      edge('enqueue','get_publisher'),edge('process','get_publisher'),edge('get_publisher','ingest')]});
  const [root] = t.getChildren();
  assert.equal(t.getTreeItem(root).description,'Current');
  const branches = t.getChildren(root);
  assert.equal(branches.length,2);
  const helpers = branches.map(branch => t.getChildren(branch)[0]);
  assert.deepEqual(helpers.map(item=>item.path),[
    ['ingest','enqueue','get_publisher'],['ingest','process','get_publisher']]);
  assert.notEqual(t.getTreeItem(helpers[0]).id,t.getTreeItem(helpers[1]).id);
  const [cycle] = t.getChildren(helpers[0]);
  assert.equal(t.getTreeItem(cycle).collapsibleState,0);
  assert.deepEqual(t.getChildren(cycle),[]);
  t.setCurrent('process');
  assert.deepEqual(t.getChildren().map(item=>item.path[0]),['ingest','process']);
  t.reset();
  assert.deepEqual(t.getChildren(helpers[0]),[]);
});

test('a large caller exposes every distinct target through more connections', () => {
  const t = new FlowTree(vscode);
  const ids = Array.from({length:105},(_,i)=>String(i));
  t.reset({nodes:['entry',...ids].map(node), edges:ids.map(id=>edge('entry',id)), suggestedEntries:['entry']});
  let [page] = t.getChildren();
  const seen=[];
  do {
    const rows = t.getChildren(page);
    page=rows.find(item=>item.offset);
    seen.push(...rows.filter(item=>!item.offset).map(item=>item.path.at(-1)));
  } while(page);
  assert.deepEqual(seen,ids);
});

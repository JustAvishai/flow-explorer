'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const {suggestEntries, findSymbols, showEntryPicker} = require('../entry-picker');
const n = (id, kind, label, path, line=1) => ({id, kind, label, path, line});
const e = (from, to, label) => ({from, to, label});
function graph(nodes, edges, entries = nodes.map(v => v.id)) { return {nodes, edges, entries}; }

test('a mixed workspace offers distinct backend and frontend launches ahead of smoke scripts', () => {
  const roles = ['Python process', 'Backend API', 'Backend API', 'Lambda'];
  const nodes = roles.map((launchRole, i) => ({...n(String(i), 'entry', launchRole, i + '.Dockerfile'), launchRole}));
  nodes.push(n('ui','entry','npm run dev · frontend','frontend/package.json'),
    n('smoke','function','__main__','scripts/artifact_edge_smoke.py'),
    n('route','endpoint','GET /api/jobs','src/api/jobs.py'));
  assert.deepEqual(suggestEntries(graph(nodes,[])), ['1','3','0','ui']);
});

test('a UI app suggests the bootstrap and its rendered root; helpers and tests are still searchable', () => {
  const nodes = [
    n('run','module','main.tsx','src/main.tsx'), n('app','function','App','src/App.tsx'),
    n('test','module','count-scopes.spec.ts','src/count-scopes.spec.ts'), n('preview','module','preview.ts','src/preview.ts'),
    ...Array.from({length:100},(_,i)=>n('h'+i,'function',i ? 'Artifact'+i : 'isDone','src/App.tsx',20+i)),
    n('other','function','isDone','tests/preview.ts',2)
  ];
  const app = graph(nodes, [e('run','app','renders')]);
  assert.deepEqual(new Set(suggestEntries(app)), new Set(['run','app']));
  assert.deepEqual(findSymbols(nodes, 'app.tsx isdone').map(n=>n.id),['h0']);
  assert.equal(findSymbols(nodes, 'count-scopes.spec').at(0).id,'test');
  assert.equal(findSymbols(nodes,'artifact').length,30);
  assert.deepEqual(findSymbols(nodes,'absent'),[]);
});

test('library suggestions favor functions exported by the public index and omit internal module exports', () => {
  const nodes = [n('index','module','index.ts','src/index.ts'),n('other','module','utils.ts','src/utils.ts'),
    n('track','function','trackEvent','src/index.ts',77),n('date','function','date','src/utils.ts',2)];
  const g = graph(nodes,[e('index','track','exports'),e('other','date','exports')]);
  assert.deepEqual(suggestEntries(g),['track']);
});

test('C# Main signatures replace the file suggestion once the method is indexed', () => {
  const file = n('file','file','Program.cs','src/Program.cs');
  const decoys = ['Program.MainAsync()', 'Program.main()', 'Program.Visit(App.Main)'].map((label, i) =>
    n('helper' + i, 'function', label, file.path, i + 6));
  assert.deepEqual(suggestEntries(graph([file, ...decoys], [])), ['file']);
  for (const label of ['App.Program.Main()', 'Program.Main(string[] args) : int', 'Main']) {
    const method = n('method', 'function', label, file.path, 3);
    assert.deepEqual(suggestEntries(graph([file, ...decoys, method], [])), ['method']);
  }
});

test('selecting search results and clearing a query preserve a short default with bounded results', () => {
  const nodes = Array.from({length:95},(_,i)=>n(String(i),'endpoint','GET /route'+i,'app.py',i+1));
  const g = graph(nodes,[]);
  g.suggestedEntries = suggestEntries(g);
  let change, accept, result;
  const picker = {onDidChangeValue(fn){change=fn},onDidAccept(fn){accept=fn},onDidHide(){},show(){},hide(){},dispose(){}};
  showEntryPicker({window:{createQuickPick:()=>picker}},g,id=>{result=id});
  assert.equal(picker.items.length,4);
  change('route90');
  assert.equal(picker.items[0].id,'90');
  picker.selectedItems=picker.items;
  accept();
  assert.equal(result,'90');
  change('');
  assert.equal(picker.items.length,4);
});

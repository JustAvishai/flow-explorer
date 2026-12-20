'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const {test} = require('node:test');

class Position {
  constructor(line, character) { Object.assign(this, {line, character}); }
}
const range = (line, start, endLine, end) => ({
  start: new Position(line, start), end: new Position(endLine, end)
});
const uri = fsPath => ({scheme: 'file', fsPath});
const symbol = (name, kind, r, s, children = []) => ({name, kind, range: r, selectionRange: s, children});
const main = symbol('main', 11, range(0, 0, 8, 1), range(0, 3, 0, 7));
const method = symbol('run', 5, range(1, 0, 4, 1), range(1, 3, 1, 6));
const cls = symbol('Core', 4, range(0, 0, 8, 1), range(0, 6, 0, 10), [method]);
const item = (sym, dest) => ({...sym, uri: uri(dest), session: 'mock-live'});
const actual = Module._load;

async function fixture(t, configure) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'provider-regression-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  for (const name of ['entry.acme', 'impl.acme', 'README', 'focus.acme']) {
    await fs.writeFile(path.join(root, name), '\n'.repeat(12));
  }
  await fs.symlink(path.join(root, 'impl.acme'), path.join(root, 'linked.acme'));
  await fs.mkdir(path.join(root, 'vendor'));
  await fs.writeFile(path.join(root, 'vendor', 'third.acme'), '\n');
  const files = ['entry.acme','impl.acme','focus.acme','README','linked.acme','vendor/third.acme','../outside.acme'];
  const called = [];
  const fake = {
    Position, Uri: {file: uri},
    SymbolKind: {File:0,Class:4,Method:5,Constructor:8,Function:11,Event:23,Operator:24},
    extensions: {all: []}, workspace: {
      isTrusted: true,
      openTextDocument: async resource => ({uri: resource, languageId: 'acme', lineCount:13})
    },
    commands: {executeCommand: async (id, ...args) => {
      called.push(id);
      return configure(id, args, root);
    }}
  };
  const source = require.resolve('../analyzer/language-provider');
  delete require.cache[source];
  Module._load = function(name, ...args) {
    return name === 'vscode' ? fake : actual.call(this, name, ...args);
  };
  let analyze;
  try { analyze = require(source).analyzeWithProviders; } finally { Module._load = actual; }
  return {root, files, fake, called, analyze};
}

test('file-only fallback, excluded paths and trusted language activation', async t => {
  const fx = await fixture(t, () => []);
  let activated = 0;
  fx.fake.extensions.all = [{isActive:false, packageJSON:{activationEvents:['onLanguage:acme']}, activate: async () => { activated++; }}];
  fx.fake.workspace.isTrusted = false;
  const graph = await fx.analyze(fx.root, fx.files, {isCurrent:() => true});
  assert.deepEqual(graph.nodes.map(n=>n.path).sort(), ['README','entry.acme','focus.acme','impl.acme']);
  assert.equal(graph.entries.length, 4);
  assert.equal(graph.edges.length, 0);
  assert.equal(activated, 0);
  assert.match(graph.warnings.join(' '), /symbol/i);
  fx.fake.workspace.isTrusted = true;
  await fx.analyze(fx.root, fx.files, {isCurrent:() => true});
  assert.equal(activated, 1);
});

test('qualified symbols, authentic outgoing sites, local boundaries and recursive discovery', async t => {
  const fx = await fixture(t, (cmd, args, root) => {
    const file = name => path.join(root, name);
    if (cmd.endsWith('executeDocumentSymbolProvider')) {
      if (args[0].fsPath === file('entry.acme')) return [main];
      if (args[0].fsPath === file('impl.acme')) return [cls];
      return [];
    }
    if (cmd.endsWith('prepareCallHierarchy')) {
      if (args[0].fsPath === file('entry.acme')) return [item(main, file('entry.acme'))];
      return [];
    }
    assert.equal(cmd, 'vscode.provideOutgoingCalls');
    const [source] = args;
    assert.equal(source.session, 'mock-live');
    if (source.name === 'main') {
      return [
        {to:item(method,file('impl.acme')), fromRanges:[range(3,2,3,5),range(3,11,3,14)]},
        {to:item(method,file('../outside.acme')), fromRanges:[range(3,1,3,2)]},
        {to:item(method,file('linked.acme')), fromRanges:[range(5,0,5,2)]},
        {to:item(method,file('vendor/third.acme')), fromRanges:[range(6,0,6,2)]}
      ];
    }
    return [{to:item(main,file('entry.acme')), fromRanges:[range(2,1,2,4)]}];
  });
  const graph = await fx.analyze(fx.root, fx.files, {isCurrent:() => true});
  const byId = new Map(graph.nodes.map(n=>[n.id,n]));
  const outgoing = graph.edges.filter(e=>e.label === 'calls');
  assert.equal(outgoing.length, 3);
  assert.equal(new Set(outgoing.map(e=>e.id)).size, 3);
  assert.equal(byId.get(graph.entries[0]).label, 'main');
  assert.ok(outgoing.every(e => byId.has(e.from) && byId.has(e.to)));
  assert.deepEqual(outgoing.filter(e=>e.path==='entry.acme').map(e=>e.line), [4,4]);
  assert.deepEqual(outgoing.filter(e=>e.path==='entry.acme').map(e=>[e.startColumn,e.endColumn]), [[3,6],[12,15]]);
  const nested = graph.nodes.find(n=>n.label === 'Core.run');
  assert.ok(nested);
  assert.equal(nested.startColumn,4);
  assert.equal(graph.edges.find(e=>e.label==='defines' && e.to===nested.id).from, graph.nodes.find(n=>n.label==='Core').id);
  assert.equal(graph.nodes.filter(n=>n.label.includes('run')).length, 1);
});

test('Roslyn outline and call hierarchy resolve to the same selectable Main method', async t => {
  const start = symbol('Main(string[]) : void', 5, range(2,2,5,1), range(2,16,2,20));
  const run = symbol('Run() : void', 5, range(7,2,8,1), range(7,16,7,19));
  const program = symbol('Program', 4, range(0,0,9,1), range(0,6,0,13), [start, run]);
  const fx = await fixture(t, (cmd, args, root) => {
    const file = path.join(root, 'Program.cs');
    const call = (s, name) => ({...item(s, file), name});
    if (cmd.endsWith('executeDocumentSymbolProvider')) return [program];
    if (cmd.endsWith('prepareCallHierarchy')) return args[1].line === 2
      ? [call(start, 'Program.Main(string[])')] : [call(run, 'Program.Run()')];
    return args[0].name === 'Program.Main(string[])'
      ? [{to:call(run, 'Program.Run()'), fromRanges:[range(4,4,4,7)]}] : [];
  });
  await fs.writeFile(path.join(fx.root, 'Program.cs'), '\n'.repeat(10));
  fx.fake.workspace.openTextDocument = async () => ({languageId:'csharp', lineCount:11});
  const graph = await fx.analyze(fx.root, ['Program.cs']);
  const {suggestEntries} = require('../entry-picker');
  const [entry] = suggestEntries(graph);
  assert.deepEqual(graph.nodes.filter(n => n.kind === 'function').map(n => n.label).sort(),
    ['Program.Main(string[])', 'Program.Run()']);
  assert.equal(graph.nodes.find(n => n.id === entry).label, 'Program.Main(string[])');
  assert.ok(graph.edges.some(e => e.from === entry && e.label === 'calls' && e.line === 5));
  assert.ok(graph.edges.some(e => e.from === graph.nodes.find(n => n.label === 'Program').id && e.to === entry));
});

test('cursor prepares calls directly when the file has no outline and preserves its leaf', async t => {
  const fx = await fixture(t, (cmd,args,root) => {
    if (cmd.endsWith('prepareCallHierarchy') && path.basename(args[0].fsPath)==='focus.acme' && args[1].character===5) {
      return [item(method,path.join(root,'focus.acme'))];
    }
    return [];
  });
  const graph = await fx.analyze(fx.root, fx.files, {isCurrent:() => true,focus:{path:'focus.acme',line:1,character:5}});
  assert.equal(graph.nodes.find(n=>n.id===graph.preferredEntry).label,'run');
  assert.ok(graph.entries.includes(graph.preferredEntry));
  assert.equal(graph.edges.filter(e=>e.label==='calls').length, 0);
  assert.match(graph.warnings.join(' '), /outgoing|call sites/i);
});

test('a stalled language server releases the scan after cancellation', async t => {
  let live = true;
  const fx = await fixture(t, () => {
    setTimeout(() => {live=false;}, 30);
    return new Promise(()=>{});
  });
  const before = Date.now();
  await fx.analyze(fx.root, fx.files, {isCurrent:() => live});
  assert.ok(Date.now()-before < 750);
});

test('mixed languages retain file-only and outline-only coverage notes alongside verified calls', async t => {
  const fx = await fixture(t, (cmd, args, root) => {
    const file = name => path.join(root, name);
    if (cmd.endsWith('executeDocumentSymbolProvider')) {
      if (args[0].fsPath === file('entry.acme')) return [{...main, name:'main()'}];
      if (args[0].fsPath === file('impl.acme')) return [cls];
      return [];
    }
    if (cmd.endsWith('prepareCallHierarchy') && args[0].fsPath === file('entry.acme')) return [item(main, file('entry.acme'))];
    if (cmd.endsWith('provideOutgoingCalls') && args[0].name === 'main') return [
      {to:item(method,file('focus.acme')),fromRanges:[range(3,2,3,5)]}
    ];
    return [];
  });
  fx.fake.workspace.openTextDocument = async uri => ({
    uri, lineCount:13, languageId:({'README':'plaintext','impl.acme':'types-only'})[path.basename(uri.fsPath)] || 'acme'
  });
  const graph = await fx.analyze(fx.root,fx.files,{isCurrent:()=>true});
  assert.ok(graph.warnings.some(w=>w.includes('plaintext') && /files? only|file-level|only files/i.test(w)));
  assert.ok(graph.warnings.some(w=>w.includes('types-only') && /call sites/i.test(w)));
  assert.equal(graph.nodes.filter(n=>n.kind==='function' && n.path==='entry.acme').length,1);
  const source = graph.nodes.find(n=>n.id===graph.edges.find(e=>e.label==='calls').from);
  assert.equal(source.label,'main()');
});

'use strict';

const path = require('node:path').posix;
const SUGGESTIONS = 4;
const SEARCH_RESULTS = 30;

function auxiliary(file) {
  return /(?:^|\/)(?:__tests__|tests?|specs?|fixtures?|__mocks__|mocks?|examples?|stories|docs)(?:\/|$)/i.test(file)
    || /(?:^|[./_-])(?:spec|test|smoke|benchmark|stories|mock|mockup|preview|config)(?:[./_-]|$)/i.test(path.basename(file));
}

function isCSharpMain(n) {
  return n.kind === 'function' && /\.cs$/i.test(n.path)
    && /(?:^|\.)Main$/.test(n.label.split('(', 1)[0].trimEnd());
}

function suggestEntries(graph) {
  const nodes = new Map(graph.nodes.map(n => [n.id, n]));
  const incoming = new Map(), downstream = new Set(), bootstrap = new Set(), api = new Map();
  for (const e of graph.edges) {
    const from = nodes.get(e.from);
    if (!from || !nodes.has(e.to) || auxiliary(from.path)) continue;
    if (!incoming.has(e.to)) incoming.set(e.to, []);
    incoming.get(e.to).push(e.from);
    if (e.label !== 'registers') downstream.add(e.to);
    if (e.label === 'renders' && from.kind === 'module') bootstrap.add(e.to);
    if (e.label === 'exports' && /^(?:index|__init__)\./.test(path.basename(from.path))) {
      const depth = from.path.split('/').length;
      api.set(e.to, Math.min(api.get(e.to) ?? Infinity, depth));
    }
  }
  // Prioritize external routes whose reachable graph contains a real service boundary.
  const queue = graph.nodes.filter(n => ['service','table','topic'].includes(n.kind)).map(n => n.id);
  const reachesService = new Set(queue);
  for (let i = 0; i < queue.length; i++) {
    for (const id of incoming.get(queue[i]) || []) {
      if (!reachesService.has(id)) { reachesService.add(id); queue.push(id); }
    }
  }
  const all = [...new Set([...graph.entries, ...bootstrap, ...api.keys()])].map(id => nodes.get(id)).filter(Boolean);
  const production = all.filter(n => !auxiliary(n.path));
  const choices = production.length ? production : all;
  const csharpMainFiles = new Set(choices.filter(isCSharpMain).map(n => n.path));
  const fileOrder = (a, b) => a.path.split('/').length - b.path.split('/').length
    || a.path.localeCompare(b.path) || a.line - b.line || a.label.localeCompare(b.label);
  function importance(n) {
    if (n.launchRole === 'Backend API') return -3;
    if (n.launchRole === 'Lambda') return -2;
    if (n.launchRole === 'Python process') return -1;
    if (n.kind === 'entry' && /^(?:npm (?:start|run (?:dev|serve|start))|CLI\b|Package CLI)/i.test(n.label)) return 0;
    if (n.kind === 'endpoint') {
      if (/(?:^|\/)(?:healthz?|readyz?|livez?|metrics)(?:\s|\/|$)/i.test(n.label)) return 6;
      return reachesService.has(n.id) && !downstream.has(n.id) ? 0 : 3;
    }
    if (bootstrap.has(n.id)) return 1;
    if (isCSharpMain(n) || (n.kind === 'function' && /(?:^|[.:])(?:main|__main__|cli)$/i.test(n.label))) {
      return /(?:^|\/)(?:scripts|tools|migrations)\//i.test(n.path) ? 5 : 2;
    }
    if (['file','module'].includes(n.kind) && !csharpMainFiles.has(n.path)
      && /^(?:main|server|program)\.[^.]+$/i.test(path.basename(n.path))) return 2;
    return Infinity;
  }
  const starts = choices.filter(n => Number.isFinite(importance(n)));
  if (starts.length) {
    starts.sort((a,b) => importance(a) - importance(b) || fileOrder(a,b));
    // Reserve a place for distinct launches, so a directory full of processes or routes
    // cannot crowd a frontend or a second backend out of a mixed workspace.
    const categories = new Set();
    const first = [];
    for (const n of starts) {
      const category = n.launchRole || (n.kind === 'endpoint' ? 'route' : n.kind === 'entry' ? 'package' : undefined);
      if (category && !categories.has(category)) {
        categories.add(category);
        first.push(n);
      }
    }
    const visible = [...new Set([...first, ...starts])].slice(0, SUGGESTIONS);
    return starts.filter(n => visible.includes(n)).map(n => n.id);
  }
  const publicApi = choices.filter(n => api.has(n.id));
  if (publicApi.length) return publicApi.sort((a,b) => api.get(a.id) - api.get(b.id) || fileOrder(a,b)).slice(0,SUGGESTIONS).map(n => n.id);
  const declarations = choices.filter(n => n.kind === 'entry' && !/^npm\b/.test(n.label));
  if (declarations.length) return declarations.slice(0,SUGGESTIONS).map(n => n.id);
  // Without a recognizable launch or library entry, offer one starting place.
  const fallback = choices.find(n => /^(?:index|app|__init__)\./i.test(path.basename(n.path)) && ['module','file'].includes(n.kind))
    || choices[0] || graph.nodes[0];
  return fallback ? [fallback.id] : [];
}

function findSymbols(nodes, query) {
  const q = query.trim().toLowerCase();
  const terms = q.split(/\s+/);
  const matches = [];
  for (const n of nodes) {
    const label = n.label.toLowerCase(), location = n.path.toLowerCase() + ':' + n.line;
    if (!terms.every(term => label.includes(term) || location.includes(term))) continue;
    const rank = label === q ? 0 : label.startsWith(q) ? 1 : label.includes(q) ? 2 : 3;
    matches.push({ n, rank });
  }
  return matches.sort((a,b) => a.rank - b.rank || a.n.label.length - b.n.label.length
    || a.n.path.localeCompare(b.n.path) || a.n.line - b.n.line).slice(0, SEARCH_RESULTS).map(hit => hit.n);
}

function showEntryPicker(vscode, graph, select, onClose = () => {}) {
  const picker = vscode.window.createQuickPick();
  const byId = new Map(graph.nodes.map(n => [n.id, n]));
  const suggested = graph.suggestedEntries.map(id => byId.get(id)).filter(Boolean);
  function update(value) {
    const results = value.trim() ? findSymbols(graph.nodes, value) : suggested;
    picker.items = results.map(n => ({ id: n.id, label: n.label, description: n.path + ':' + n.line, alwaysShow: true }));
  }
  picker.title = 'Choose a starting point';
  picker.placeholder = 'Search all symbols by name or file path';
  picker.matchOnDescription = true;
  update('');
  picker.onDidChangeValue(update);
  picker.onDidAccept(() => {
    const item = picker.selectedItems[0];
    picker.hide();
    if (item) select(item.id);
  });
  picker.onDidHide(() => { onClose(picker); picker.dispose(); });
  picker.show();
  return picker;
}

module.exports = { suggestEntries, findSymbols, showEntryPicker };

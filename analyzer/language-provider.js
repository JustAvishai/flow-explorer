'use strict';

const vscode = require('vscode');
const fs = require('node:fs/promises');
const path = require('node:path');
const { eligible } = require('./discovery');

const MAX_FILES = 600;
const MAX_OUTLINES = 100;
const MAX_SYMBOLS = 1800;
const MAX_PREPARES = 140;
const MAX_EXPANSIONS = 200;
const MAX_CALL_SITES = 2400;
const SCAN_MS = 18000;
const REQUEST_MS = 2500;

const generatedSource = /(?:^|\/)generated\/|(?:\.(?:generated|designer|g)\.[^.]+|\.pb\.go)$/i;
const entryFile = /^(?:main|program|app|server|application|index)(?:\.|$)/i;
const isMain = name => /(?:^|[.:])main(?:\s*\(|\s*$)/i.test(name);
const leafName = file => path.posix.basename(file);

function filePriority(file) {
  if (entryFile.test(leafName(file))) return 0;
  if (/(?:^|\/)(?:test|tests|docs|examples|fixtures)(?:\/|$)/i.test(file)) return 3;
  if (/\.(?:md|txt|json|ya?ml|toml|css|xml|html)$/i.test(file)) return 2;
  return 1;
}

function validPosition(p) {
  return p && Number.isSafeInteger(p.line) && p.line >= 0 && Number.isSafeInteger(p.character) && p.character >= 0;
}

function comparePosition(a, b) {
  return a.line - b.line || a.character - b.character;
}

function validRange(r) {
  return r && validPosition(r.start) && validPosition(r.end) && comparePosition(r.start, r.end) <= 0;
}

function covers(r, p) {
  return comparePosition(r.start, p) <= 0 && comparePosition(p, r.end) <= 0;
}

function rangeKey(r) {
  return [r.start.line, r.start.character, r.end.line, r.end.character].join('.');
}

function isSourcePath(file) {
  if (typeof file !== 'string' || !file || file.includes('\0') || path.isAbsolute(file)) return false;
  const parts = file.split('/');
  if (parts.some(p => !p || p === '..' || p === '.')) return false;
  if (path.sep === '\\' && file.includes('\\')) return false;
  return eligible(file) && !generatedSource.test(file);
}

async function projectFiles(root, canonical, candidates, current) {
  const found = new Map();
  // realpath excludes both direct links and links in parent directories.
  for (let start = 0; start < candidates.length && current(); start += 24) {
    const chunk = candidates.slice(start, start + 24);
    const valid = await Promise.all(chunk.map(async file => {
      const absolute = path.join(canonical, file);
      try {
        if (await fs.realpath(absolute) !== absolute) return;
        const stat = await fs.stat(absolute);
        if (stat.isFile() && stat.size <= 1024 * 1024) return file;
      } catch { /* The source may disappear during a refresh. */ }
    }));
    for (const file of valid) {
      if (!file) continue;
      found.set(file, {file, uri: vscode.Uri.file(path.join(root, file)), id:'provider:file:' + encodeURIComponent(file)});
    }
  }
  return found;
}

// Opening the document triggers normal VS Code language activation. In a trusted
// workspace, wait for extensions declaring that language before the first query.
async function activateLanguage(language) {
  if (!language || !vscode.workspace.isTrusted) return;
  const matches = vscode.extensions.all.filter(extension => {
    if (extension.isActive) return false;
    const manifest = extension.packageJSON;
    return manifest?.activationEvents?.includes('onLanguage:' + language)
      || manifest?.contributes?.languages?.some(l => l.id === language);
  });
  await Promise.allSettled(matches.map(extension => extension.activate()));
}

function callable(kind) {
  const k = vscode.SymbolKind;
  return [k.Method, k.Function, k.Constructor, k.Operator, k.Event].includes(kind);
}

function summarizeLanguages(names) {
  const sorted = names.sort();
  const listed = sorted.slice(0, 6).join(', ');
  return sorted.length <= 6 ? listed : listed + ' and ' + (sorted.length - 6) + ' more';
}

async function analyzeWithProviders(root, paths, options = {}) {
  const {focus, isCurrent = () => true} = options;
  const deadline = Date.now() + SCAN_MS;
  const current = () => isCurrent() && Date.now() < deadline;
  const warnings = new Set();
  const partial = () => warnings.add('The language-provider scan reached its work or time limit. Use Explore Flow from Cursor to prioritize a location.');
  const candidates = [...new Set(paths.filter(isSourcePath))].sort((a, b) =>
    Number(b === focus?.path) - Number(a === focus?.path) || filePriority(a) - filePriority(b) || a.localeCompare(b));
  if (candidates.length > MAX_FILES) partial();
  const canonicalRoot = await fs.realpath(root);
  const files = await projectFiles(root, canonicalRoot, candidates.slice(0, MAX_FILES), current);
  const fileByUri = new Map();
  const nodes = new Map();
  const edges = new Map();
  const parents = new Map();
  const symbols = new Map();
  const anchors = new Map();
  const seeds = new Map();
  const expanded = new Set();
  const warmedLanguages = new Set();
  const timedOut = new Set();
  let prepared = 0, expansions = 0, callSites = 0, outlines = 0, preparedAny = false;
  let preferredEntry;
  for (const f of files.values()) {
    fileByUri.set(path.normalize(f.uri.fsPath), f);
    fileByUri.set(path.join(canonicalRoot, f.file), f);
    nodes.set(f.id, {id:f.id, kind:'file', label:leafName(f.file), path:f.file, line:1, endLine:1, detail:'Project file'});
  }

  // The public provider commands do not take a CancellationToken. Drop late
  // results and stop querying a timed-out language feature for this scan.
  async function request(feature, run) {
    if (!current() || timedOut.has(feature)) return;
    let timer, poll;
    const limit = new Promise(resolve => {
      timer = setTimeout(() => {
        timedOut.add(feature);
        partial();
        resolve(undefined);
      }, Math.min(REQUEST_MS, Math.max(0, deadline - Date.now())));
      poll = setInterval(() => { if (!isCurrent()) resolve(undefined); }, 80);
    });
    try {
      const result = await Promise.race([Promise.resolve().then(run), limit]);
      return current() ? result : undefined;
    } catch {
      warnings.add('A VS Code language provider could not finish a request. The map includes the results it returned.');
    } finally { clearTimeout(timer); clearInterval(poll); }
  }

  function local(uri) {
    return uri?.scheme === 'file' && typeof uri.fsPath === 'string' && fileByUri.get(path.normalize(uri.fsPath));
  }

  function remember(f, item, parent, isOutline) {
    if (!f || typeof item?.name !== 'string' || !item.name) return;
    const span = item.range || item.location?.range;
    if (!validRange(span)) return;
    const sel = validRange(item.selectionRange) ? item.selectionRange : span;
    const pos = sel.start;
    const name = item.name;
    const anchor = f.id + ':' + rangeKey(sel) + ':' + item.kind;
    const key = anchor + ':' + encodeURIComponent(name);
    let stored = symbols.get(key);
    // Outlines can display a signature while call hierarchies display a short
    // name. Join only across different features at the exact same selection.
    const anchored = anchors.get(anchor) || [];
    if (!stored) stored = anchored.find(candidate => candidate.outlineName === name || candidate.hierarchyName === name);
    const csharpMethod = f.language === 'csharp' && item.kind === vscode.SymbolKind.Method;
    // Roslyn qualifies the call hierarchy name and adds a return type in the outline.
    const stem = text => {
      const head = text.split('(', 1)[0].trim();
      return csharpMethod ? head.slice(head.lastIndexOf('.') + 1) : head;
    };
    const other = anchored.length === 1 ? anchored[0] : undefined;
    if (!stored && other && stem(other.name) === stem(name) && (isOutline ? !other.outlineName : !other.hierarchyName)) {
      stored = other;
    }
    const qualifiers = parent ? nodes.get(parent)?.label : item.containerName;
    const displayName = isOutline && csharpMethod ? name.replace(/\)\s*:\s*.+$/s, ')') : name;
    const label = qualifiers ? qualifiers + '.' + displayName : displayName;
    if (!stored) {
      if (symbols.size >= MAX_SYMBOLS) { partial(); return; }
      const id = key.replace('provider:file:', 'provider:symbol:');
      const node = {id, kind:callable(item.kind) ? 'function' : 'symbol', label, path:f.file,
        line:pos.line + 1, startColumn:pos.character + 1, endLine:span.end.line + 1, endColumn:span.end.character + 1,
        detail: item.detail || 'Reported by the VS Code language provider.'};
      nodes.set(id, node);
      stored = {id, f, name, span, pos};
      symbols.set(key, stored);
      anchored.push(stored);
      anchors.set(anchor, anchored);
      parents.set(id, parent || f.id);
    } else if (isOutline) {
      nodes.get(stored.id).label = label;
      parents.set(stored.id, parent || f.id);
    }
    if (isOutline) stored.outlineName = name;
    else stored.hierarchyName = name;
    if (isOutline && callable(item.kind)) seeds.set(stored.id, stored);
    return stored;
  }

  function addOutline(f, items) {
    // Bound stack size and depth even if a provider returns an enormous tree.
    let count = 0;
    function visit(list, parent, depth) {
      if (!Array.isArray(list) || depth > 32) return;
      for (const s of list) {
        if (count++ >= 250 || symbols.size >= MAX_SYMBOLS) { partial(); break; }
        if (s?.location?.uri && local(s.location.uri) !== f) continue;
        const stored = remember(f, s, parent, true);
        if (stored) visit(s.children, stored.id, depth + 1);
      }
    }
    visit(items, undefined, 0);
  }

  async function outline(f) {
    if (++outlines > MAX_OUTLINES) { partial(); return; }
    const doc = await request('open ' + path.extname(f.file), () => vscode.workspace.openTextDocument(f.uri));
    if (!doc) return;
    f.language = doc.languageId;
    nodes.get(f.id).endLine = doc.lineCount;
    if (!warmedLanguages.has(f.language)) {
      warmedLanguages.add(f.language);
      await request('activation ' + f.language, () => activateLanguage(f.language));
    }
    const items = await request('outline ' + f.language, () => vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', f.uri));
    addOutline(f, items);
  }

  function addCall(from, to, r) {
    if (!validRange(r)) return;
    const id = 'provider:calls:' + JSON.stringify([from.id, to.id, rangeKey(r)]);
    if (edges.has(id)) return;
    edges.set(id, {id, from:from.id, to:to.id, label:'calls', path:from.f.file, line:r.start.line + 1,
      startColumn:r.start.character + 1, endLine:r.end.line + 1, endColumn:r.end.character + 1,
      detail:'Call site reported by VS Code at column ' + (r.start.character + 1) + '.'});
    callSites++;
  }

  async function trace(f, position, focused = false) {
    if (++prepared > MAX_PREPARES) { partial(); return; }
    const roots = await request('prepare ' + (f.language || path.extname(f.file)), () =>
      vscode.commands.executeCommand('vscode.prepareCallHierarchy', f.uri, new vscode.Position(position.line, position.character)));
    if (!Array.isArray(roots)) return;
    const queue = [];
    function enqueue(item, stored) {
      if (expanded.has(stored.id) || queue.length >= MAX_EXPANSIONS) return;
      expanded.add(stored.id);
      queue.push({item, stored});
    }
    for (const item of roots.slice(0, 16)) {
      const stored = remember(local(item?.uri), item);
      if (!stored) continue;
      preparedAny = true;
      if (focused && !preferredEntry) preferredEntry = stored.id;
      enqueue(item, stored);
    }
    // Finish each provider session before preparing more roots. VS Code keeps
    // only a small number of sessions and outgoing items carry session identity.
    for (let i = 0; i < queue.length && current(); i++) {
      if (++expansions > MAX_EXPANSIONS || callSites >= MAX_CALL_SITES) { partial(); break; }
      const {item, stored} = queue[i];
      const calls = await request('outgoing ' + (stored.f.language || path.extname(stored.f.file)), () =>
        vscode.commands.executeCommand('vscode.provideOutgoingCalls', item));
      if (!Array.isArray(calls)) continue;
      if (calls.length > MAX_CALL_SITES) partial();
      for (const call of calls.slice(0, MAX_CALL_SITES)) {
        if (callSites >= MAX_CALL_SITES) { partial(); break; }
        if (!Array.isArray(call?.fromRanges) || !call.fromRanges.length) continue;
        const target = remember(local(call.to?.uri), call.to);
        if (!target) continue;
        for (const r of call.fromRanges.slice(0, MAX_CALL_SITES - callSites)) addCall(stored, target, r);
        enqueue(call.to, target);
      }
    }
  }

  const focusedFile = focus && validPosition(focus) ? files.get(focus.path) : undefined;
  if (focusedFile && current()) {
    await outline(focusedFile);
    await trace(focusedFile, focus, true);
  }
  const outlineDeadline = deadline - SCAN_MS / 2;
  for (const f of files.values()) {
    if (!current()) break;
    if (f === focusedFile) continue;
    if (outlines >= MAX_OUTLINES || Date.now() >= outlineDeadline) { partial(); break; }
    await outline(f);
  }
  const orderedSeeds = [...seeds.values()].sort((a,b) => Number(isMain(b.name)) - Number(isMain(a.name))
    || Number(b.f === focusedFile) - Number(a.f === focusedFile) || filePriority(a.f.file) - filePriority(b.f.file));
  for (const seed of orderedSeeds) {
    if (!current()) break;
    if (expanded.has(seed.id)) continue;
    if (prepared >= MAX_PREPARES || expansions >= MAX_EXPANSIONS || callSites >= MAX_CALL_SITES) { partial(); break; }
    await trace(seed.f, seed.pos);
  }
  if (Date.now() >= deadline) partial();

  if (focusedFile && !preferredEntry) {
    const inside = [...symbols.values()].filter(s => s.f === focusedFile && covers(s.span, focus));
    inside.sort((a,b) => comparePosition(b.span.start, a.span.start) || comparePosition(a.span.end, b.span.end));
    preferredEntry = inside[0]?.id || focusedFile.id;
  }
  const outgoing = new Set();
  const incoming = new Set();
  for (const e of edges.values()) { outgoing.add(e.from); incoming.add(e.to); }
  const withSymbols = new Set([...symbols.values()].map(s => s.f.language));
  const withCalls = new Set([...outgoing, ...incoming].map(id => files.get(nodes.get(id).path).language));
  const inspected = [...new Set([...files.values()].map(f => f.language).filter(Boolean))];
  if (symbols.size) {
    const fileOnly = inspected.filter(language => !withSymbols.has(language));
    if (fileOnly.length) warnings.add('File-level navigation only for ' + summarizeLanguages(fileOnly) + '. VS Code returned no symbols in these languages.');
  }
  if (callSites) {
    const outlineOnly = inspected.filter(language => withSymbols.has(language) && !withCalls.has(language));
    if (outlineOnly.length) warnings.add('VS Code returned declarations without project-local call sites for ' + summarizeLanguages(outlineOnly) + '. “Defines” links show those declarations.');
  }
  for (const [to, from] of parents) {
    const n = nodes.get(to);
    const id = 'provider:defines:' + to;
    edges.set(id, {id, from, to, label:'defines', path:n.path, line:n.line, startColumn:n.startColumn,
      detail:'Definition reported by the VS Code language provider.'});
  }
  const entries = [...new Set([preferredEntry, ...[...outgoing].sort((a,b) =>
    Number(isMain(nodes.get(b).label)) - Number(isMain(nodes.get(a).label)) || Number(incoming.has(a)) - Number(incoming.has(b))),
    ...orderedSeeds.map(s => s.id), ...[...files.values()].map(f => f.id)].filter(Boolean))];
  if (files.size && !symbols.size) {
    warnings.add('VS Code returned no document symbols or call hierarchy items for the inspected files. Select a file to view its source.');
  } else if (files.size && !callSites) {
    warnings.add(preparedAny
      ? 'The provider reported no project-local outgoing call sites for the inspected items.'
      : 'VS Code returned no call hierarchy items for the inspected symbols. “Defines” links show symbol declarations.');
  }
  return {nodes:[...nodes.values()], edges:[...edges.values()], entries, warnings:[...warnings], preferredEntry};
}

module.exports = {analyzeWithProviders};

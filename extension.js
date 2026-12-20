'use strict';

const vscode = require('vscode');
const path = require('node:path');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { Worker } = require('node:worker_threads');
const { discover, eligible } = require('./analyzer/discovery');
const { analyzeWithProviders } = require('./analyzer/language-provider');
const { linkRequests } = require('./analyzer/http-requests');
const { randomBytes } = require('node:crypto');

const { suggestEntries, showEntryPicker } = require('./entry-picker');
const { diagramFor } = require('./media/archify-map');
const { FlowTree } = require('./flow-tree');

const PANEL_TYPE = 'flowExplorer.map';
const OUTPUT_LIMIT = 48 * 1024 * 1024;

function inside(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

async function findPython() {
  const windows = process.platform === 'win32';
  const names = windows ? ['python.exe', 'py.exe'] : ['python3'];
  const candidates = windows ? [] : ['/usr/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3'];
  const directories = (process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  for (const name of names) {
    for (const dir of directories) candidates.push(path.join(dir, name));
  }
  const folderPaths = (vscode.workspace.workspaceFolders || []).map(folder => folder.uri.fsPath);
  const roots = await Promise.all(folderPaths.map(folder => fs.realpath(folder).catch(() => folder)));
  for (const candidate of new Set(candidates)) {
    try {
      const resolved = await fs.realpath(candidate);
      if ([candidate, resolved].some(file => roots.some(root => inside(root, file)))) continue;
      await fs.access(resolved, require('node:fs').constants.X_OK);
      if ((await fs.stat(resolved)).isFile()) return candidate;
    } catch { /* Try the next installed interpreter. */ }
  }
  throw new Error('Python and Terraform analysis needs Python 3.9+ on the extension host.');
}

async function localRoot(resource) {
  const folders = (vscode.workspace.workspaceFolders || []).filter(f => f.uri.scheme === 'file');
  if (!folders.length) {
    vscode.window.showInformationMessage('Open a local folder to explore its code flow.');
    return;
  }
  if (resource && resource.scheme === 'file' && folders.some(f => inside(f.uri.fsPath, resource.fsPath))) {
    const stat = await vscode.workspace.fs.stat(resource);
    return stat.type & vscode.FileType.Directory ? resource : vscode.workspace.getWorkspaceFolder(resource).uri;
  }
  if (folders.length === 1) return folders[0].uri;
  const choice = await vscode.window.showQuickPick(folders.map(f => ({label: f.name, description: f.uri.fsPath, uri: f.uri})), {
    placeHolder: 'Choose the folder to analyze'
  });
  return choice?.uri;
}

async function webviewHTML(context, webview) {
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const template = await fs.readFile(vscode.Uri.joinPath(media, 'view.html').fsPath, 'utf8');
  const tokens = {
    STYLE_URI: webview.asWebviewUri(vscode.Uri.joinPath(media, 'view.css')).toString(),
    MAP_URI: webview.asWebviewUri(vscode.Uri.joinPath(media, 'archify-map.js')).toString(),
    SCRIPT_URI: webview.asWebviewUri(vscode.Uri.joinPath(media, 'view.js')).toString(),
    NONCE: randomBytes(18).toString('hex'),
    CSP_SOURCE: webview.cspSource
  };
  return template.replace(/\{\{(STYLE_URI|MAP_URI|SCRIPT_URI|NONCE|CSP_SOURCE)\}\}/g, (_, key) => tokens[key]);
}

function runJavaScript(root, inventory, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error('Scan cancelled'));
    const worker = new Worker(path.join(__dirname, 'analyzer', 'js-worker.js'), {
      workerData: {root, sources: inventory.js, manifests: inventory.manifests},
      execArgv: [], resourceLimits: {maxOldGenerationSizeMb: 512}
    });
    const stop = () => { void worker.terminate(); };
    const timer = setTimeout(stop, 60000);
    signal.addEventListener('abort', stop, {once: true});
    worker.once('message', value => value.error ? reject(new Error(value.error)) : resolve(value.graph));
    worker.once('error', reject);
    worker.once('exit', () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', stop);
      reject(new Error(signal.aborted ? 'Scan cancelled' : 'JavaScript analysis stopped before producing a graph.'));
    });
  });
}

function mergeGraphs(graphs, warnings) {
  const graph = {nodes: [], edges: [], entries: [], warnings};
  for (const part of graphs) {
    for (const key of ['nodes', 'edges', 'entries', 'warnings']) {
      for (const value of part[key] || []) graph[key].push(value);
    }
  }
  graph.entries = [...new Set(graph.entries)];
  graph.warnings = [...new Set(graph.warnings)];
  linkRequests(graph, graphs.flatMap(part => part.requests || []));
  return graph;
}

function symbolAtCursor(graph, focus) {
  if (!focus) return;
  const line = focus.line + 1, column = focus.character + 1;
  const candidates = graph.nodes.filter(node => node.path === focus.path && node.line <= line
    && (node.endLine || node.line) >= line && !(node.line === line && node.startColumn > column)
    && !(node.endLine === line && node.endColumn <= column));
  const rank = node => ['module', 'file'].includes(node.kind) ? 1 : 0;
  candidates.sort((a,b) => rank(a) - rank(b) || (a.endLine-a.line) - (b.endLine-b.line)
    || (b.startColumn || 0) - (a.startColumn || 0));
  return candidates[0]?.id;
}

class FlowPanel {
  constructor(context, root, onClose, focus, tree, view) {
    this.context = context;
    this.root = root;
    this.focus = focus;
    this.tree = tree;
    this.view = view;
    this.state = {type: 'loading'};
    this.panel = vscode.window.createWebviewPanel(PANEL_TYPE, 'Flow Explorer', vscode.ViewColumn.Active, {
      enableScripts: true, retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')]
    });
    this.panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'flow.svg');
    this.panel.onDidDispose(() => {
      this.closed = true;
      this.cancelRender();
      this.picker?.hide();
      clearTimeout(this.timer);
      this.scanController?.abort();
      onClose();
    });
    this.panel.webview.onDidReceiveMessage(message => {
      this.message(message).catch(error => vscode.window.showErrorMessage(error.message));
    });
  }

  async start() {
    const html = await webviewHTML(this.context, this.panel.webview);
    if (this.closed) return;
    this.panel.webview.html = html;
    return this.scan(!!this.focus);
  }

  update(state) {
    if (this.closed) return;
    this.cancelRender();
    this.state = state;
    if (state.type === 'graph') {
      this.tree.reset(state.graph);
      this.view.message = state.graph.nodes.length ? undefined : 'No source entries found in this folder.';
    } else {
      if (state.type === 'error') this.tree.reset();
      this.view.message = state.type === 'loading' ? 'Scanning folder…' : state.message;
    }
    void this.panel.webview.postMessage(state);
  }

  async scan(preferCursor = false) {
    this.picker?.hide();
    this.scanController?.abort();
    const controller = this.scanController = new AbortController();
    const signal = controller.signal;
    const isCurrent = () => !signal.aborted && !this.closed;
    this.update({type: 'loading'});
    try {
      const root = await fs.realpath(this.root.fsPath);
      const inventory = await discover(root, signal, this.focus?.path);
      const notes = [...inventory.warnings];
      const generic = [...inventory.generic];
      const graphs = await Promise.all([
        this.nativePart('JavaScript/TypeScript', inventory.js, () => runJavaScript(root, inventory, signal), generic, notes),
        this.nativePart('Python/Terraform', inventory.python, () => this.runPython(root, signal), generic, notes)
      ]);
      if (!isCurrent()) return;
      const native = graphs.filter(Boolean);
      const hasPrimary = generic.length || native.some(part => part.nodes.length);
      // Markup and styles are source languages too. Keep prose and incidental metadata
      // out of a mixed code map, but make them browsable when selected or on their own.
      const supporting = hasPrimary ? inventory.ancillary.filter(file => /\.(?:html?|css|scss|less|xml)$/i.test(file)) : inventory.ancillary;
      generic.push(...supporting);
      if (!hasPrimary) generic.push(...inventory.manifests);
      const focusedFile = this.focus?.path;
      if (focusedFile && [inventory.ancillary, inventory.manifests, inventory.js, inventory.python].some(paths => paths.includes(focusedFile))
        && !native.some(part => symbolAtCursor(part, this.focus))) generic.unshift(focusedFile);
      let supplied;
      if (generic.length) {
        const paths = [...new Set(generic)];
        try {
          supplied = await analyzeWithProviders(root, paths, {isCurrent,
            focus: this.focus && paths.includes(this.focus.path) ? this.focus : undefined});
          native.push(supplied);
        } catch (error) {
          notes.push('Editor language analysis: ' + error.message);
        }
      }
      if (!isCurrent()) return;
      const graph = mergeGraphs(native, notes);
      const focusId = supplied?.preferredEntry || symbolAtCursor(graph, this.focus);
      graph.suggestedEntries = suggestEntries(graph);
      graph.preferredEntry = focusId || graph.suggestedEntries[0];
      this.nodes = new Map(graph.nodes.map(node => [node.id, node]));
      this.edges = new Map(graph.edges.map(edge => [edge.id, edge]));
      this.update({type: 'graph', workspace: path.basename(root), graph,
        focusEntry: preferCursor && focusId ? focusId : undefined});
      return graph;
    } catch (error) {
      if (isCurrent()) this.update({type:'error', message: error.message});
    }
  }

  async nativePart(label, files, run, fallback, warnings) {
    if (!files.length) return;
    try {
      const result = await run();
      if (!result.nodes.length) fallback.push(...files);
      return result;
    } catch (error) {
      warnings.push(label + ': ' + error.message);
      fallback.push(...files);
    }
  }

  async runPython(root, signal) {
    const interpreter = await findPython();
    const analyzer = vscode.Uri.joinPath(this.context.extensionUri, 'analyzer', 'indexer.py').fsPath;
    const args = ['-I', '-S', '-B', analyzer, root];
    if (path.basename(interpreter).toLowerCase() === 'py.exe') args.unshift('-3');
    return new Promise((resolve, reject) => {
      const options = {cwd: this.context.extensionUri.fsPath, timeout: 90000, maxBuffer: OUTPUT_LIMIT, windowsHide: true, signal};
      execFile(interpreter, args, options, (error, stdout, stderr) => {
        if (error) {
          const reason = stderr.trim().split('\n').pop() || error.message;
          return reject(new Error(reason.slice(0, 500)));
        }
        try { resolve(JSON.parse(stdout)); }
        catch { reject(new Error('The Python analyzer returned an unreadable graph.')); }
      });
    });
  }

  cancelRender() {
    if (!this.renderWorker) return;
    const worker = this.renderWorker;
    this.renderWorker = undefined;
    clearTimeout(this.renderTimer);
    void worker.terminate();
  }

  renderArchify(message) {
    this.cancelRender();
    const reply = payload => this.panel.webview.postMessage({type: 'archifyResult', request: message.request, ...payload});
    try {
      const ir = diagramFor(message, this.nodes, this.edges);
      const worker = new Worker(path.join(__dirname, 'archify-worker.mjs'), {
        workerData: ir, execArgv: [], env: {}, resourceLimits: {maxOldGenerationSizeMb: 192}
      });
      this.renderWorker = worker;
      const finish = payload => {
        if (worker !== this.renderWorker) return;
        this.cancelRender();
        void reply(payload);
      };
      this.renderTimer = setTimeout(() => finish({error: 'Layout timed out. Try a smaller starting point.'}), 10000);
      worker.once('message', svg => finish({svg}));
      worker.once('error', error => finish({error: error.message}));
      worker.once('exit', () => finish({error: 'Layout stopped before finishing.'}));
    } catch (error) { void reply({error: error.message}); }
  }

  async openSource(type, id) {
    if (this.state.type !== 'graph') return;
    const item = type === 'openEdge' ? this.edges?.get(id) : this.nodes?.get(id);
    if (!item || typeof item.path !== 'string' || !Number.isSafeInteger(item.line)) return;
    const root = await fs.realpath(this.root.fsPath);
    const target = await fs.realpath(path.resolve(root, item.path));
    if (!inside(root, target)) return;
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    const line = Math.min(Math.max(item.line - 1, 0), document.lineCount - 1);
    const length = document.lineAt(line).range.end.character;
    const start = Number.isSafeInteger(item.startColumn) ? Math.max(0, Math.min(item.startColumn - 1, length)) : 0;
    const hasEnd = Number.isSafeInteger(item.endColumn) && (item.endLine === undefined || item.endLine === item.line);
    const end = hasEnd ? Math.min(length, Math.max(start, item.endColumn - 1)) : length;
    const selection = new vscode.Range(line, start, line, end);
    // Reveal in the pane to the right of the map, even after an editor has taken focus.
    const column = Math.min((this.panel.viewColumn || vscode.ViewColumn.One) + 1, vscode.ViewColumn.Nine);
    const editor = await vscode.window.showTextDocument(document, {viewColumn: column, selection, preserveFocus: true, preview: true});
    editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  }

  async message(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'renderArchify' && this.state.type === 'graph' && Number.isSafeInteger(message.request)) {
      return this.renderArchify(message);
    }
    if (message.type === 'ready') return this.panel.webview.postMessage(this.state);
    if (message.type === 'refresh') return this.scan();
    if (message.type === 'entryChanged' && this.state.type === 'graph') {
      this.tree.setCurrent(message.id);
      return;
    }
    if (message.type === 'pickEntry' && this.state.type === 'graph') {
      this.picker?.hide();
      const graph = this.state.graph;
      const picker = showEntryPicker(vscode, graph, id => {
        if (!this.closed && this.state.graph === graph && this.nodes.has(id)) {
          void this.panel.webview.postMessage({type: 'chosenEntry', id});
        }
      }, closed => { if (this.picker === closed) this.picker = undefined; });
      this.picker = picker;
      return;
    }
    if (['openNode', 'openEdge'].includes(message.type) && typeof message.id === 'string') {
      return this.openSource(message.type, message.id);
    }
  }

  saved(uri) {
    if (uri.scheme !== 'file' || !inside(this.root.fsPath, uri.fsPath) || !eligible(path.relative(this.root.fsPath, uri.fsPath).split(path.sep).join('/'))) return;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.scan(), 500);
  }
}

function activate(context) {
  let active;
  const tree = new FlowTree(vscode);
  const launcher = vscode.window.createTreeView('flowExplorer.launcher', {treeDataProvider:tree});
  async function open(resource, focus) {
    const root = await localRoot(resource);
    if (!root) return;
    if (active && active.root.fsPath === root.fsPath) {
      active.panel.reveal(active.panel.viewColumn);
      if (focus) { active.focus = focus; return active.scan(true); }
      if (active.state.type === 'graph') return active.state.graph;
      return active.scan();
    }
    active?.panel.dispose();
    const current = new FlowPanel(context, root, () => {
      if (active === current) {
        active = undefined;
        tree.reset();
        launcher.message = undefined;
        void vscode.commands.executeCommand('setContext', 'flowExplorer.hasPanel', false);
      }
    }, focus, tree, launcher);
    active = current;
    void vscode.commands.executeCommand('setContext', 'flowExplorer.hasPanel', true);
    try { return await current.start(); }
    catch (error) { current.panel.dispose(); throw error; }
  }
  async function fromCursor() {
    const editor = vscode.window.activeTextEditor;
    const uri = editor?.document.uri;
    const folder = uri && vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || uri.scheme !== 'file') {
      return vscode.window.showInformationMessage('Place the cursor in a source file in the open workspace.');
    }
    const position = editor.selection.active;
    const root = active && inside(active.root.fsPath, uri.fsPath) ? active.root : folder.uri;
    const relative = path.relative(root.fsPath, uri.fsPath).split(path.sep).join('/');
    return open(root, {path: relative, line: position.line, character: position.character});
  }
  async function navigateTree(item) {
    const current = active;
    if (current?.state.type !== 'graph' || item?.revision !== tree.revision || !Array.isArray(item.path)) return;
    const id = item.path.at(-1);
    if (!current.nodes.has(id) || !current.nodes.has(item.path[0])) return;
    current.panel.reveal(current.panel.viewColumn, true);
    if (tree.current !== item.path[0]) {
      await current.panel.webview.postMessage({type:'chosenEntry', id:item.path[0]});
    }
    if (item.path.length > 1 && !current.closed) await current.openSource('openNode', id);
  }
  let opening;
  function revealMap() {
    if (active) return active.panel.reveal(active.panel.viewColumn);
    if (opening || !vscode.workspace.workspaceFolders?.some(folder => folder.uri.scheme === 'file')) return;
    opening = open().catch(error => vscode.window.showErrorMessage(error.message))
      .finally(() => { opening = undefined; });
  }
  context.subscriptions.push(
    tree, launcher,
    launcher.onDidChangeVisibility(({visible}) => { if (visible) revealMap(); }),
    vscode.commands.registerCommand('flowExplorer.fromCursor', fromCursor),
    vscode.commands.registerCommand('flowExplorer.open', open),
    vscode.commands.registerCommand('flowExplorer.navigateTree', navigateTree),
    vscode.commands.registerCommand('flowExplorer.chooseEntry', () => {
      if (!active) return;
      active.panel.reveal(active.panel.viewColumn, true);
      return active.message({type:'pickEntry'});
    }),
    vscode.commands.registerCommand('flowExplorer.refresh', () => active?.scan()),
    vscode.workspace.onDidSaveTextDocument(doc => active?.saved(doc.uri)),
    { dispose: () => active?.panel.dispose() }
  );
  if (launcher.visible || (vscode.workspace.workspaceFolders?.length === 1 && vscode.workspace.getConfiguration('flowExplorer').get('openOnStartup'))) {
    revealMap();
  }
}
module.exports = {activate};

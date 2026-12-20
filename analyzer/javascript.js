'use strict';

const fs = require('node:fs');
const path = require('node:path');
const ts = require('../vendor/typescript/typescript.js');

const extensions = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];
const maxFileBytes = 1024 * 1024;
const maxTotalBytes = 12 * 1024 * 1024;
const maxAstNodes = 400000;
const maxSymbols = 12000;
const maxEdges = 50000;
const httpMethods = new Set(['all', 'get', 'post', 'put', 'patch', 'delete', 'head', 'options']);

function inside(root, file) {
  const rel = path.relative(root, file);
  return rel && !rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel);
}

// The compiler only sees the selected sources. Config parsing reads JSONC as data,
// never plugins, package resolvers, JS configuration or compiler extensions.
function readLocal(root, file, limit) {
  if (!inside(root, file) || fs.realpathSync(file) !== file) return;
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return;
    if (stat.size > limit) throw new Error('file exceeds the size limit');
    const buffer = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const read = fs.readSync(fd, buffer, size, buffer.length - size);
      if (!read) break;
      size += read;
    }
    if (size > limit || size > stat.size) throw new Error('file changed during scan');
    return { text: buffer.toString('utf8', 0, size), size };
  } finally {
    fs.closeSync(fd);
  }
}

function createResolver(root, sources) {
  const configs = new Map();
  function configFor(dir) {
    if (configs.has(dir)) return configs.get(dir);
    let config;
    for (const name of ['tsconfig.json', 'jsconfig.json']) {
      try {
        const file = path.join(dir, name);
        const data = readLocal(root, file, 128 * 1024);
        if (!data) continue;
        const parsed = ts.parseConfigFileTextToJson(file, data.text);
        const opts = parsed.config?.compilerOptions || {};
        const base = typeof opts.baseUrl === 'string' ? path.resolve(dir, opts.baseUrl) : dir;
        const paths = opts.paths && typeof opts.paths === 'object' ? Object.entries(opts.paths) : [];
        // Prefer exact matches, then the wildcard with the longest prefix.
        const aliases = paths.slice(0, 128).filter(([key, values]) => key.length <= 512 && Array.isArray(values))
          .sort(([a], [b]) => (a.includes('*') - b.includes('*')) || (b.split('*')[0].length - a.split('*')[0].length));
        config = { base, hasBase: typeof opts.baseUrl === 'string', aliases };
        break;
      } catch { /* Missing, unreadable, or unsupported config. */ }
    }
    if (!config && dir !== root) config = configFor(path.dirname(dir));
    configs.set(dir, config);
    return config;
  }
  function lookup(file) {
    if (sources.has(file)) return file;
    const ext = path.extname(file);
    const alternatives = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] };
    for (const suffix of alternatives[ext] || []) {
      const candidate = file.slice(0, -ext.length) + suffix;
      if (sources.has(candidate)) return candidate;
    }
    for (const suffix of extensions) if (sources.has(file + suffix)) return file + suffix;
    for (const suffix of extensions) {
      const index = path.join(file, 'index' + suffix);
      if (sources.has(index)) return index;
    }
  }
  return function resolve(specifier, from) {
    if (typeof specifier !== 'string' || specifier.length > 2048) return;
    const dir = path.dirname(from);
    if (specifier.startsWith('.')) return lookup(path.resolve(dir, specifier));
    if (path.isAbsolute(specifier) || specifier.includes(':')) return;
    const config = configFor(dir);
    if (!config) return;
    for (const [key, values] of config.aliases) {
      const star = key.indexOf('*');
      let replace = '';
      if (star < 0) {
        if (key !== specifier) continue;
      } else {
        const prefix = key.slice(0, star), suffix = key.slice(star + 1);
        if (!specifier.startsWith(prefix) || !specifier.endsWith(suffix) || specifier.length < prefix.length + suffix.length) continue;
        replace = specifier.slice(prefix.length, specifier.length - suffix.length);
      }
      for (const value of values.slice(0, 16)) {
        if (typeof value !== 'string') continue;
        const candidate = lookup(path.resolve(config.base, value.replace('*', () => replace)));
        if (candidate) return candidate;
      }
      break;
    }
    if (config.hasBase) return lookup(path.resolve(config.base, specifier));
  };
}

function programFor(root, sources, resolve) {
  const options = { allowJs: true, checkJs: true, noLib: true, noEmit: true, types: [],
    jsx: ts.JsxEmit.Preserve, module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.Latest, moduleDetection: ts.ModuleDetectionKind.Force };
  const host = {
    getCurrentDirectory: () => root, getCanonicalFileName: file => file, useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n', getDefaultLibFileName: () => '', writeFile() {}, readFile: file => sources.get(file)?.text,
    fileExists: file => sources.has(file), getSourceFile: file => sources.get(file),
    resolveModuleNames(names, from) {
      return names.map(name => {
        const file = resolve(name, from);
        return file && { resolvedFileName: file, extension: path.extname(file), isExternalLibraryImport: false };
      });
    },
  };
  return ts.createProgram([...sources.keys()], options, host);
}

function simpleName(node) {
  if (!node) return '';
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node) || ts.isNumericLiteral(node) || ts.isPrivateIdentifier(node)) return node.text;
  return '';
}

function functionName(fn, file) {
  if (fn.name && simpleName(fn.name)) return simpleName(fn.name);
  if (ts.isConstructorDeclaration(fn)) return 'constructor';
  const parent = fn.parent;
  if (ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) {
    if (simpleName(parent.name)) return simpleName(parent.name);
  }
  if (ts.isBinaryExpression(parent) && parent.right === fn) {
    const target = parent.left;
    if (ts.isPropertyAccessExpression(target)) return target.name.text === 'exports' ? 'default' : target.name.text;
    if (simpleName(target)) return simpleName(target);
  }
  if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) return simpleName(parent.parent.name);
  if (ts.isExportAssignment(parent) || (ts.getCombinedModifierFlags(fn) & ts.ModifierFlags.Default)) return 'default';
  const location = file.getLineAndCharacterOfPosition(fn.getStart(file));
  return 'callback at ' + (location.line + 1) + ':' + (location.character + 1);
}

function definitionStart(fn, source) {
  const parent = fn.parent;
  if (ts.isArrowFunction(fn) || ts.isFunctionExpression(fn)) {
    if ((ts.isVariableDeclaration(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent)) &&
      parent.initializer === fn) return parent.name.getStart(source);
    if (ts.isBinaryExpression(parent) && parent.right === fn) return parent.left.getStart(source);
    if (ts.isJsxExpression(parent) && ts.isJsxAttribute(parent.parent)) return parent.parent.name.getStart(source);
  }
  return fn.getStart(source);
}

function unwrap(expr) {
  while (expr && (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr) ||
    ts.isSatisfiesExpression(expr) || ts.isTypeAssertionExpression(expr))) expr = expr.expression;
  return expr;
}

function analyzeJavaScript(folder, paths) {
  const root = fs.realpathSync(folder);
  const graph = { nodes: [], edges: [], entries: [], warnings: [] };
  const seenWarnings = new Set();
  function warn(message) {
    if (!seenWarnings.has(message) && seenWarnings.size < 40) {
      seenWarnings.add(message);
      graph.warnings.push(message);
    }
  }
  const sources = new Map();
  const metadata = new Map();
  let totalBytes = 0, astNodes = 0;
  for (const relative of [...new Set(paths)].sort()) {
    if (typeof relative !== 'string' || path.isAbsolute(relative) || relative.split('/').includes('..') ||
      !extensions.includes(path.extname(relative)) || /\.d\.[cm]?ts$/i.test(relative)) continue;
    const file = path.resolve(root, relative);
    if (sources.has(file)) continue;
    if (sources.size >= 1500 || totalBytes >= maxTotalBytes || astNodes >= maxAstNodes) {
      warn('JavaScript/TypeScript scan reached the source limit.');
      break;
    }
    try {
      const data = readLocal(root, file, Math.min(maxFileBytes, maxTotalBytes - totalBytes));
      if (!data) continue;
      totalBytes += data.size;
      const source = ts.createSourceFile(file, data.text, ts.ScriptTarget.Latest, true);
      astNodes += source.nodeCount;
      if (astNodes > maxAstNodes) {
        warn('JavaScript/TypeScript scan reached the syntax tree limit.');
        break;
      }
      if (source.parseDiagnostics.length) {
        const d = source.parseDiagnostics[0];
        const line = source.getLineAndCharacterOfPosition(d.start || 0).line + 1;
        warn('Partial JavaScript/TypeScript parse at ' + relative + ':' + line + '.');
      }
      sources.set(file, source);
      metadata.set(source, { relative, module: 'js:module:' + relative });
    } catch (error) {
      warn('Skipped ' + relative + ' (' + (error.code || error.message) + ').');
    }
  }
  if (!sources.size) return graph;
  const resolve = createResolver(root, sources);
  const program = programFor(root, sources, resolve);
  const checker = program.getTypeChecker();
  const definitions = new Map(), sites = [], topCalls = new Set(), exported = new Set();
  const incoming = new Set(), edgeIds = new Set(), endpoints = [];
  const changedBindings = new Set(), commonExports = new Map();
  function addCommonExport(source, key, value) {
    if (!commonExports.has(source)) commonExports.set(source, new Map());
    const table = commonExports.get(source);
    table.set(key, table.has(key) ? undefined : value);
  }
  function isBuiltinName(expr, name) {
    if (!expr || !ts.isIdentifier(expr) || expr.text !== name) return false;
    // TS also creates synthetic declarations for Node's CommonJS globals.
    return !(checker.getSymbolAtLocation(expr)?.declarations || []).some(d =>
      ts.isParameter(d) || ts.isBindingElement(d) || ts.isVariableDeclaration(d) ||
      ts.isFunctionDeclaration(d) || ts.isClassDeclaration(d) || ts.isImportClause(d) ||
      ts.isImportSpecifier(d) || ts.isImportEqualsDeclaration(d) || ts.isNamespaceImport(d));
  }
  function isModuleExports(expr) {
    return ts.isPropertyAccessExpression(expr) && expr.name.text === 'exports' && isBuiltinName(expr.expression, 'module');
  }
  function trackWrite(node, source) {
    if (node.operatorToken.kind < ts.SyntaxKind.FirstAssignment || node.operatorToken.kind > ts.SyntaxKind.LastAssignment) return;
    if (ts.isIdentifier(node.left)) {
      const binding = checker.getSymbolAtLocation(node.left);
      if (binding) changedBindings.add(binding);
    }
    if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return;
    const left = node.left;
    if (isModuleExports(left)) {
      addCommonExport(source, 'export=', node.right);
      if (ts.isObjectLiteralExpression(node.right)) {
        for (const prop of node.right.properties) {
          const name = simpleName(prop.name);
          if (!name) continue;
          if (ts.isPropertyAssignment(prop)) addCommonExport(source, name, prop.initializer);
          if (ts.isShorthandPropertyAssignment(prop) || ts.isMethodDeclaration(prop)) addCommonExport(source, name, prop);
        }
      }
    } else if (ts.isPropertyAccessExpression(left) && (isModuleExports(left.expression) || isBuiltinName(left.expression, 'exports'))) {
      addCommonExport(source, left.name.text, node.right);
    }
  }
  function addEdge(from, to, label, source, site, detail) {
    if (!to) return;
    if (graph.edges.length >= maxEdges) { warn('JavaScript/TypeScript scan reached the connection limit.'); return; }
    const { relative } = metadata.get(source);
    const start = site.getStart(source);
    const id = 'js:edge:' + JSON.stringify([from, to, label, start]);
    if (edgeIds.has(id)) return;
    edgeIds.add(id);
    const first = source.getLineAndCharacterOfPosition(start), end = source.getLineAndCharacterOfPosition(site.end);
    const edge = { id, from, to, label, path: relative, line: first.line + 1, startColumn: first.character + 1, detail };
    if (end.line === first.line) edge.endColumn = end.character + 1;
    graph.edges.push(edge);
    if (['calls', 'constructs', 'renders', 'loads'].includes(label) && from === metadata.get(source).module) topCalls.add(from);
    incoming.add(to);
  }

  for (const source of sources.values()) {
    const { relative, module } = metadata.get(source);
    graph.nodes.push({ id: module, label: path.basename(relative), kind: 'module', path: relative, line: 1,
      endLine: source.getLineAndCharacterOfPosition(source.end).line + 1, detail: 'Module initialization in ' + relative });
    const stack = [{ node: source, owner: module, prefix: '' }];
    while (stack.length) {
      const frame = stack.pop(), node = frame.node;
      let { owner, prefix } = frame;
      if (ts.isFunctionLike(node) && node.body) {
        if (definitions.size >= maxSymbols) { warn('JavaScript/TypeScript scan reached the symbol limit.'); continue; }
        const name = functionName(node, source);
        prefix = prefix ? prefix + '.' + name : name;
        const start = node.getStart(source);
        owner = 'js:fn:' + relative + ':' + start;
        definitions.set(node, owner);
        const first = source.getLineAndCharacterOfPosition(definitionStart(node, source));
        const end = source.getLineAndCharacterOfPosition(node.end);
        graph.nodes.push({ id: owner, kind: 'function', label: prefix, path: relative,
          line: first.line + 1, startColumn: first.character + 1, endLine: end.line + 1, endColumn: end.character + 1,
          detail: (ts.isMethodDeclaration(node) ? 'Method ' : 'Function ') + prefix });
      } else if (ts.isClassLike(node)) {
        const name = simpleName(node.name) || simpleName(node.parent?.name);
        if (name) prefix = prefix ? prefix + '.' + name : name;
      }
      if (ts.isCallExpression(node) || ts.isNewExpression(node) || ts.isJsxOpeningElement(node) ||
        ts.isJsxSelfClosingElement(node) || ts.isJsxAttribute(node) || ts.isExportDeclaration(node) ||
        ts.isImportEqualsDeclaration(node) || ts.isImportDeclaration(node)) sites.push({ node, source, owner });
      if (ts.isBinaryExpression(node)) trackWrite(node, source);
      const children = [];
      ts.forEachChild(node, child => { children.push(child); });
      for (let i = children.length - 1; i >= 0; i--) stack.push({ node: children[i], owner, prefix });
    }
  }

  function symbolTarget(symbol, visited) {
    if (!symbol || changedBindings.has(symbol) || visited.has(symbol) || visited.size > 32) return;
    visited.add(symbol);
    if (symbol.flags & ts.SymbolFlags.Alias) return symbolTarget(checker.getAliasedSymbol(symbol), visited);
    for (const decl of symbol.declarations || []) {
      if (definitions.has(decl)) return definitions.get(decl);
      if (ts.isClassLike(decl)) {
        const ctor = decl.members.find(m => ts.isConstructorDeclaration(m) && definitions.has(m));
        if (ctor) return definitions.get(ctor);
      } else if (ts.isShorthandPropertyAssignment(decl)) {
        const target = symbolTarget(checker.getShorthandAssignmentValueSymbol(decl), visited);
        if (target) return target;
      } else if ((ts.isVariableDeclaration(decl) || ts.isPropertyAssignment(decl) || ts.isPropertyDeclaration(decl)) && decl.initializer) {
        const target = expressionTarget(decl.initializer, visited);
        if (target) return target;
      } else if (ts.isBindingElement(decl) && ts.isObjectBindingPattern(decl.parent)) {
        const binding = decl.parent.parent;
        const target = ts.isVariableDeclaration(binding) && moduleMember(requiredModule(binding.initializer), simpleName(decl.propertyName || decl.name), visited);
        if (target) return target;
      } else if (ts.isExportAssignment(decl)) {
        const target = expressionTarget(decl.expression, visited);
        if (target) return target;
      } else if (ts.isPropertyAccessExpression(decl) && ts.isBinaryExpression(decl.parent) &&
        decl.parent.left === decl && decl.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const target = expressionTarget(decl.parent.right, visited);
        if (target) return target;
      } else if (ts.isBinaryExpression(decl) && decl.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
        const target = expressionTarget(decl.right, visited);
        if (target) return target;
      }
    }
  }
  // In .ts files an untyped require() returns any. Resolve literal local requires
  // and concrete export assignments independently of installed @types packages.
  function requiredModule(expr, seen = new Set()) {
    expr = unwrap(expr);
    if (!expr || seen.has(expr) || seen.size > 24) return;
    seen.add(expr);
    if (ts.isCallExpression(expr) && isBuiltinName(expr.expression, 'require') && expr.arguments.length === 1 &&
      ts.isStringLiteralLike(expr.arguments[0])) return sources.get(resolve(expr.arguments[0].text, expr.getSourceFile().fileName));
    if (ts.isIdentifier(expr)) {
      const sym = checker.getSymbolAtLocation(expr);
      if (changedBindings.has(sym)) return;
      const decl = sym?.valueDeclaration;
      if (decl && ts.isVariableDeclaration(decl)) return requiredModule(decl.initializer, seen);
    }
  }
  function moduleMember(source, key, visited) {
    if (!source || !key) return;
    const common = commonExports.get(source);
    if (common?.has(key)) return expressionTarget(common.get(key), visited);
    const module = checker.getSymbolAtLocation(source) || source.symbol;
    if (module) return symbolTarget(checker.tryGetMemberInModuleExports(key, module), visited);
  }
  function expressionTarget(expr, visited = new Set()) {
    expr = unwrap(expr);
    if (!expr || visited.has(expr) || visited.size > 32) return;
    visited.add(expr);
    if (definitions.has(expr)) return definitions.get(expr);
    if (ts.isCallExpression(expr)) return moduleMember(requiredModule(expr), 'export=', visited);
    if (ts.isShorthandPropertyAssignment(expr)) return symbolTarget(checker.getShorthandAssignmentValueSymbol(expr), visited);
    if (!(ts.isIdentifier(expr) || ts.isPropertyAccessExpression(expr) || ts.isElementAccessExpression(expr))) return;
    const location = ts.isPropertyAccessExpression(expr) ? expr.name : expr;
    const target = symbolTarget(checker.getSymbolAtLocation(location), visited);
    if (target || ts.isIdentifier(expr)) return target;
    const name = ts.isPropertyAccessExpression(expr) ? expr.name.text :
      ts.isStringLiteralLike(expr.argumentExpression) ? expr.argumentExpression.text : '';
    return moduleMember(requiredModule(expr.expression), name, visited);
  }
  function moduleEdge(site, spec, label) {
    if (!spec || !ts.isStringLiteralLike(spec)) return;
    const target = sources.get(resolve(spec.text, site.source.fileName));
    if (target) addEdge(site.owner, metadata.get(target).module, label, site.source, spec, 'Local module ' + spec.text);
  }
  // Prove the receiver's origin before treating a method named get/post as HTTP.
  // Dependencies themselves never enter the compiler's filesystem view.
  function expressRole(expr, seen = new Set()) {
    expr = unwrap(expr);
    if (!expr || seen.has(expr) || seen.size > 24) return;
    seen.add(expr);
    if (ts.isCallExpression(expr)) {
      if (isBuiltinName(expr.expression, 'require') && expr.arguments.length === 1 &&
        ts.isStringLiteralLike(expr.arguments[0]) && expr.arguments[0].text === 'express') return 'express';
      const factory = expressRole(expr.expression, seen);
      if (factory === 'express' || factory === 'Router') return 'router';
    } else if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'Router') {
      if (expressRole(expr.expression, seen) === 'express') return 'Router';
    } else if (ts.isIdentifier(expr)) {
      for (const d of checker.getSymbolAtLocation(expr)?.declarations || []) {
        if (ts.isImportClause(d) && !d.isTypeOnly && d.parent.moduleSpecifier.text === 'express') return 'express';
        if (ts.isNamespaceImport(d) && !d.parent.isTypeOnly && d.parent.parent.moduleSpecifier.text === 'express') return 'express';
        if (ts.isImportSpecifier(d) && !d.isTypeOnly && !d.parent.parent.isTypeOnly &&
          d.parent.parent.parent.moduleSpecifier.text === 'express' && (d.propertyName || d.name).text === 'Router') return 'Router';
        if (ts.isImportEqualsDeclaration(d) && !d.isTypeOnly && d.moduleReference.expression?.text === 'express') return 'express';
        if (ts.isVariableDeclaration(d) && d.initializer && (d.parent.flags & ts.NodeFlags.Const)) return expressRole(d.initializer, seen);
        if (ts.isBindingElement(d) && (d.propertyName || d.name).text === 'Router') {
          const binding = d.parent.parent;
          if (ts.isVariableDeclaration(binding) && (binding.parent.flags & ts.NodeFlags.Const) &&
            expressRole(binding.initializer, seen) === 'express') return 'Router';
        }
      }
    }
  }
  function registerRoute(site) {
    const { node, source, owner } = site;
    const fn = node.expression;
    if (!ts.isPropertyAccessExpression(fn) || !httpMethods.has(fn.name.text) || node.arguments.length < 2) return false;
    const address = node.arguments[0];
    if (!ts.isStringLiteralLike(address) || !address.text.startsWith('/') || expressRole(fn.expression) !== 'router') return false;
    if (endpoints.length >= maxSymbols) { warn('JavaScript/TypeScript scan reached the endpoint limit.'); return true; }
    const start = node.getStart(source);
    const first = source.getLineAndCharacterOfPosition(start), end = source.getLineAndCharacterOfPosition(node.end);
    const { relative } = metadata.get(source);
    const id = 'js:http:' + relative + ':' + start;
    const label = fn.name.text.toUpperCase() + ' ' + address.text;
    graph.nodes.push({ id, kind: 'endpoint', label, path: relative, line: first.line + 1, startColumn: first.character + 1,
      endLine: end.line + 1, endColumn: end.character + 1, detail: 'Express route path as declared on this app or router' });
    endpoints.push(id);
    addEdge(owner, id, 'registers', source, node, 'Registers the Express route');
    for (let i = 1; i < node.arguments.length; i++) {
      const arg = node.arguments[i];
      const role = i === node.arguments.length - 1 ? 'handles' : 'middleware';
      for (const step of ts.isArrayLiteralExpression(arg) ? arg.elements : [arg]) {
        addEdge(id, expressionTarget(step), role, source, step, 'Handler registered for ' + label);
      }
    }
    return true;
  }
  function linkCallbacks(site) {
    const { node, source, owner } = site;
    const fn = node.expression, args = node.arguments;
    if (!args.length) return;
    const event = ts.isPropertyAccessExpression(fn) &&
      ['addEventListener', 'on', 'once'].includes(fn.name.text) && ts.isStringLiteralLike(args[0]) ? args[0].text : '';
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const label = event && i === 1 ? 'on ' + event : 'passes callback';
      addEdge(owner, expressionTarget(arg), label, source, arg, label === 'passes callback' ?
        'Passes this function as an argument' : 'Registers the callback for ' + event);
    }
  }
  function runtimeBindings(clause) {
    if (!clause) return true;
    if (clause.isTypeOnly) return false;
    if (clause.name) return true;
    const binds = clause.namedBindings || clause.exportClause;
    return !binds || !binds.elements || binds.elements.length === 0 || binds.elements.some(e => !e.isTypeOnly);
  }

  for (const site of sites) {
    const { node, source, owner } = site;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (runtimeBindings(ts.isImportDeclaration(node) ? node.importClause : node)) moduleEdge(site, node.moduleSpecifier, 'imports');
    } else if (ts.isImportEqualsDeclaration(node)) {
      if (!node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference)) moduleEdge(site, node.moduleReference.expression, 'imports');
    } else if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression;
      if (ts.isCallExpression(node) && (callee.kind === ts.SyntaxKind.ImportKeyword || isBuiltinName(callee, 'require'))) {
        moduleEdge(site, node.arguments[0], 'loads');
        continue;
      }
      if (ts.isCallExpression(node)) {
        if (registerRoute(site)) continue;
        linkCallbacks(site);
      }
      const target = expressionTarget(callee);
      const label = ts.isNewExpression(node) ? 'constructs' : 'calls';
      addEdge(owner, target, label, source, node, label === 'constructs' ? 'Constructs an instance' : 'Invokes a project function');
    } else if (ts.isJsxAttribute(node)) {
      const name = simpleName(node.name);
      if (/^on[A-Z]/.test(name) && node.initializer && ts.isJsxExpression(node.initializer))
        addEdge(owner, expressionTarget(node.initializer.expression), name, source, node.name, 'JSX event handler for ' + name);
    } else {
      const tag = node.tagName;
      if (!(ts.isIdentifier(tag) && /^[a-z]/.test(tag.text)))
        addEdge(owner, expressionTarget(tag), 'renders', source, tag, 'Renders a project JSX component');
    }
  }

  const knownEntries = new Set(graph.nodes.filter(n => n.kind === 'endpoint').map(n => n.path));
  for (const source of sources.values()) {
    const info = metadata.get(source);
    if (topCalls.has(info.module)) knownEntries.add(info.relative);
    const mod = checker.getSymbolAtLocation(source) || source.symbol;
    const names = new Set([...(mod?.exports?.keys() || []), ...(commonExports.get(source)?.keys() || [])]);
    for (const name of names) {
      const sym = mod?.exports?.get(name);
      if (sym && (sym.flags & ts.SymbolFlags.Alias) && checker.getTypeOnlyAliasDeclaration(sym)) continue;
      const local = commonExports.get(source)?.get(name);
      const target = moduleMember(source, name, new Set());
      const decl = sym?.declarations?.find(d => d.getSourceFile() === source) || local;
      if (!decl) continue;
      if (ts.isClassLike(decl)) {
        for (const member of decl.members) {
          const method = definitions.get(member) || definitions.get(member.initializer);
          if (!method || !member.name || ts.isPrivateIdentifier(member.name) ||
            (ts.getCombinedModifierFlags(member) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected))) continue;
          exported.add(method);
          knownEntries.add(info.relative);
          addEdge(info.module, method, 'exposes method', source, member.name, 'Public method on exported class ' + String(name));
        }
      }
      if (!target) continue;
      exported.add(target);
      knownEntries.add(info.relative);
      addEdge(info.module, target, 'exports', source, decl, 'Exports ' + (name === 'export=' ? 'the module value' : String(name)));
    }
  }
  const roots = graph.nodes.filter(n => n.kind === 'function' && !knownEntries.has(n.path) &&
    !incoming.has(n.id) && !n.label.includes('.')).map(n => n.id);
  graph.entries = [...new Set([...endpoints, ...topCalls, ...exported, ...roots])];
  if (!graph.entries.length) graph.entries = [...metadata.values()].map(v => v.module);
  graph.requests = require('./http-requests').collectRequests(sites, checker, definitions,
    changedBindings, isBuiltinName, expressionTarget, metadata);
  return graph;
}

module.exports = { analyzeJavaScript };

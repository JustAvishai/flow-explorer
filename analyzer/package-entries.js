'use strict';

const fs = require('node:fs');
const path = require('node:path');
const posix = path.posix;
const extensions = ['.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.mts', '.cts'];

// Only inspect small, ordinary files under the selected workspace. Never load a
// project module, run its scripts, or follow a manifest symlink outside the root.
function readText(root, relativePath) {
  if (posix.isAbsolute(relativePath) || relativePath.split('/').some(p => p === '..' || p === 'node_modules')) return;
  try {
    const file = fs.realpathSync(path.resolve(root, relativePath));
    const relative = path.relative(root, file);
    if (!relative || path.isAbsolute(relative) || relative.split(path.sep).some(p => p === '..' || p === 'node_modules')) return;
    const stat = fs.statSync(file);
    if (stat.isFile() && stat.size <= 1024 * 1024) return fs.readFileSync(file, 'utf8');
  } catch { /* Missing or inaccessible file. */ }
}

// JSON.parse validates the document. This second, positional pass preserves the
// line of each value, including repeated strings and escaped property names.
function locatedJson(text) {
  text = text.replace(/^\uFEFF/, '');
  JSON.parse(text);
  const tokens = /([ \t\r\n]*)("(?:\\.|[^"\\])*"|[{}\[\],:]|[^\s{}\[\],:]+)/gy;
  let line = 1;
  function next() {
    const match = tokens.exec(text);
    line += (match[1].match(/\r\n|\n|\r/g) || []).length;
    return match[2];
  }
  function read(token, depth) {
    if (depth > 100) throw new Error('Too deeply nested');
    const valueLine = line;
    if (token === '{') {
      const value = new Map();
      let key = next();
      while (key !== '}') {
        next(); // colon
        value.set(JSON.parse(key), read(next(), depth + 1));
        if (next() === '}') break;
        key = next();
      }
      return { value, line: valueLine };
    }
    if (token === '[') {
      const value = [];
      let item = next();
      while (item !== ']') {
        value.push(read(item, depth + 1));
        if (next() === ']') break;
        item = next();
      }
      return { value, line: valueLine };
    }
    return { value: JSON.parse(token), line: valueLine };
  }
  return read(next(), 0).value;
}

function localModule(dir, target, modules, manifests) {
  if (typeof target !== 'string' || !target || /^[/~]/.test(target) ||
      /[\\:*?#\x00-\x1f]/.test(target) || target.split('/').includes('node_modules')) return;
  const relative = posix.normalize(posix.join(dir, target)).replace(/\/$/, '');
  if (relative === '..' || relative.startsWith('../') || /\.d\.[cm]?ts$/i.test(relative)) return;
  if (!/(?:\/|(?:^|\/)\.{1,2})$/.test(target)) {
    if (modules.has(relative)) return relative;
    if (posix.extname(relative)) return;
    const candidates = extensions.map(ext => relative + ext).filter(file => modules.has(file));
    if (candidates.length) return candidates.length === 1 ? candidates[0] : undefined;
  }
  // A nested package may have its own main. Do not guess its index.
  if (relative !== dir && manifests.has(posix.join(relative, 'package.json'))) return;
  const indexes = extensions.map(ext => posix.join(relative, 'index' + ext)).filter(file => modules.has(file));
  if (indexes.length === 1) return indexes[0];
}

function commandWords(command) {
  if (typeof command !== 'string' || command.length > 8192 || /[\x00-\x1f\\;&|$`<>()[\]{}*!?#~]/.test(command)) return;
  const matcher = /\s*(?:'([^']*)'|"([^"]*)"|([^\s'"]+))(?=\s|$)/gy;
  const words = [];
  command = command.trim();
  while (matcher.lastIndex < command.length) {
    const match = matcher.exec(command);
    if (!match) return;
    words.push(match[1] ?? match[2] ?? match[3]);
  }
  return words;
}

function launchFile(words) {
  const [runtime, ...args] = words;
  if (!['node', 'tsx', 'ts-node', 'ts-node-esm', 'nodemon'].includes(runtime)) return;
  let i = runtime === 'tsx' && args[0] === 'watch' ? 1 : 0;
  while (i < args.length && args[i].startsWith('-')) {
    const flag = args[i++];
    if (flag === '--') break;
    if (/^(?:--transpile-only|--transpileOnly|--esm)$/.test(flag) && runtime.startsWith('ts-node')) continue;
    if (/^(?:--watch|--watch-preserve-output|--enable-source-maps|--no-warnings|--trace-warnings|--inspect(?:-brk)?(?:=[\w.:_-]+)?|--experimental-strip-types)$/.test(flag) && !runtime.startsWith('ts-node')) continue;
    if (/^(?:-r|--require|--loader|--import|--env-file)$/.test(flag) && args[i] && !args[i].startsWith('-')) { i++; continue; }
    if (!/^--(?:require|loader|import|env-file)=.+/.test(flag)) return;
  }
  return args[i];
}

// Vite's default HTML entry can declare more than one module. Skip comments,
// raw-text elements and template contents, where a script tag is inert.
function viteModules(html, resolve) {
  if (!html) return [];
  const tags = /<!--[^]*?(?:-->|$)|<(\/?)([a-z][\w:-]*)\b((?:"[^"]*"|'[^']*'|[^<>'"])*)>/gi;
  const rawText = new Set(['script', 'style', 'title', 'textarea', 'xmp', 'iframe', 'noembed', 'noframes', 'noscript']);
  const targets = new Set();
  let tag;
  let templateDepth = 0;
  while ((tag = tags.exec(html))) {
    if (!tag[2]) continue;
    const name = tag[2].toLowerCase();
    if (name === 'template') templateDepth = Math.max(0, templateDepth + (tag[1] ? -1 : 1));
    if (tag[1]) continue;
    if (name === 'base' && !templateDepth) return [];
    if (name === 'script' && !templateDepth) {
      const attrs = new Map();
      const attribute = /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
      let attr;
      while ((attr = attribute.exec(tag[3]))) {
        const key = attr[1].toLowerCase();
        if (!attrs.has(key)) attrs.set(key, attr[2] ?? attr[3] ?? attr[4] ?? '');
      }
      const src = attrs.get('src');
      if (attrs.get('type')?.toLowerCase() === 'module' && src && !src.startsWith('//') && !/[&%]/.test(src)) {
        const target = resolve(src.replace(/^\//, ''));
        if (target) targets.add(target);
      }
    }
    if (rawText.has(name)) {
      const closing = new RegExp('</' + name + '\\s*>', 'ig');
      closing.lastIndex = tags.lastIndex;
      if (!closing.exec(html)) break;
      tags.lastIndex = closing.lastIndex;
    }
  }
  return [...targets];
}

function isViteDev(args) {
  let i = ['dev', 'serve'].includes(args[0]) ? 1 : 0;
  while (i < args.length) {
    const flag = args[i++];
    if (flag === '--host' && args[i] && !args[i].startsWith('-')) { i++; continue; }
    if (flag === '--port' && /^\d+$/.test(args[i])) { i++; continue; }
    if (!/^(?:--host(?:=[\w.:-]+)?|--port=\d+|--strictPort|--open)$/.test(flag)) return false;
  }
  return true;
}

function addPackageEntries(root, manifests, graph) {
  const modules = new Set(graph.nodes.filter(node => node.kind === 'module' && node.id === 'js:module:' + node.path).map(node => node.path));
  if (!modules.size) return graph;
  root = fs.realpathSync(root);
  const knownManifests = new Set(manifests);
  const newEntries = [];
  const nodeIds = new Set(graph.nodes.map(node => node.id));
  for (const manifest of [...knownManifests].sort()) {
    if (posix.basename(manifest) !== 'package.json') continue;
    const text = readText(root, manifest);
    if (!text) continue;
    let fields;
    try { fields = locatedJson(text); } catch { continue; }
    if (!(fields instanceof Map)) continue;
    const dir = posix.dirname(manifest);
    const resolve = file => localModule(dir, file, modules, knownManifests);
    function add(key, label, site, targets, edgeLabel, priority) {
      if (!targets?.length) return;
      const id = 'pkg:' + JSON.stringify([manifest, ...key]);
      if (nodeIds.has(id)) return;
      nodeIds.add(id);
      const entryLabel = dir === '.' ? label : label + ' · ' + dir;
      const detail = label + ' ' + edgeLabel + ' ' + targets.join(', ');
      const source = { path: manifest, line: site.line, endLine: site.line };
      graph.nodes.push({ id, kind: 'entry', label: entryLabel, detail, ...source });
      newEntries.push({ id, priority });
      for (const target of targets) {
        const to = 'js:module:' + target;
        graph.edges.push({ id: JSON.stringify([id, to]), from: id, to, label: edgeLabel, detail, ...source });
      }
    }
    const scripts = fields.get('scripts')?.value;
    const main = fields.get('main');
    if (scripts instanceof Map) {
      const cache = new Map();
      let vite;
      function scriptTargets(name) {
        if (cache.has(name)) return cache.get(name);
        const chain = [];
        const seen = new Set();
        let result = [];
        while (scripts.has(name) && !seen.has(name)) {
          if (cache.has(name)) { result = cache.get(name); break; }
          chain.push(name);
          seen.add(name);
          const words = commandWords(scripts.get(name).value);
          if (!words?.length) break;
          while (/^(?:NODE_ENV|PORT)=[\w.-]+$/.test(words[0])) words.shift();
          if (words[0] === 'npm') {
            const run = words[1] === 'run' || words[1] === 'run-script';
            const alias = run ? words[2] : words[1];
            const extras = words.slice(run ? 3 : 2);
            if (!alias || alias.startsWith('-') || (!run && !['start', 'test', 'stop', 'restart'].includes(alias)) ||
                (extras.length && !(extras.length === 1 && extras[0] === '--'))) break;
            name = alias;
            continue;
          }
          if (words[0] === 'vite' && isViteDev(words.slice(1))) {
            vite ??= viteModules(readText(root, posix.join(dir, 'index.html')), resolve);
            result = vite;
          } else {
            let file = launchFile(words);
            if (words.length === 2 && words[0] === 'react-scripts' && words[1] === 'start') file = 'src/index';
            if (file === '.' && typeof main?.value === 'string') file = main.value;
            const target = resolve(file);
            if (target) result = [target];
          }
          break;
        }
        for (const item of chain) cache.set(item, result);
        return result;
      }
      for (const [name, site] of scripts) {
        const command = ['start', 'test', 'stop', 'restart'].includes(name) ? 'npm ' + name : 'npm run ' + name;
        add(['scripts', name], command, site, scriptTargets(name), 'starts', name === 'start' ? 0 : 1);
      }
    }
    function declare(keys, label, site) {
      const target = resolve(site?.value);
      if (target) add(keys, label, site, [target], 'points to', 2);
    }
    declare(['main'], 'Package main', main);
    const bin = fields.get('bin');
    if (bin?.value instanceof Map) {
      for (const [name, site] of bin.value) declare(['bin', name], 'CLI ' + name, site);
    } else if (typeof bin?.value === 'string') {
      const name = fields.get('name')?.value;
      declare(['bin'], typeof name === 'string' ? 'CLI ' + posix.basename(name) : 'Package CLI', bin);
    }
    function visitExport(site, keys) {
      const value = site?.value;
      if (typeof value === 'string') {
        if (!value.startsWith('./') || value.split('/').includes('..')) return;
        declare(['exports', ...keys], 'Export ' + (keys.join(' · ') || '.'), site);
      } else if (value instanceof Map) {
        for (const [key, child] of value) {
          if (key.includes('*') || /^types(?:@|$)/.test(key)) continue;
          visitExport(child, [...keys, key]);
        }
      } else if (Array.isArray(value)) {
        // These are declared alternatives. Label each with its fallback position.
        value.forEach((child, index) => visitExport(child, [...keys, '[' + index + ']']));
      }
    }
    visitExport(fields.get('exports'), []);
  }
  newEntries.sort((left, right) => left.priority - right.priority);
  graph.entries = [...newEntries.map(item => item.id), ...graph.entries];
  return graph;
}

module.exports = { addPackageEntries };

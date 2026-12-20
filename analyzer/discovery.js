'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

const ignoredDirs = new Set([
  'node_modules', 'vendor', 'third_party', 'site-packages', 'venv', '__pycache__',
  '__pypackages__', 'target', 'out', 'dist', 'build', 'coverage', 'Pods', 'obj',
  'DerivedData', 'bin-debug', 'cmake-build-debug', 'cdk.out'
]);
const jsSource = /\.(?:[cm]?[jt]s|[jt]sx)$/i;
const generated = /(?:\.min\.(?:js|css)|\.d\.[cm]?ts|\.map|\.lock|\.tsbuildinfo|_pb2(?:_grpc)?\.py)$/i;
const binaries = /\.(?:png|jpe?g|gif|webp|svgz?|ico|bmp|tiff?|mp[34]|mov|avi|wav|ogg|pdf|woff2?|ttf|otf|eot|zip|gz|tgz|bz2|xz|jar|vsix|7z|rar|pyc|pyo|class|dll|exe|so|dylib|o|a|wasm|bin|db|sqlite3?|pem|key|p12|pfx|der|xlsx?|docx?|pptx?)$/i;
const ancillary = /\.(?:md|markdown|rst|txt|csv|tsv|toml|ini|jsonc?|ya?ml|xml|css|scss|less|html?)$|^(?:LICENSE|NOTICE|COPYING|CHANGELOG|README)(?:$|\.)/i;
const ignoredNames = new Set(['package-lock.json', 'Cargo.lock', 'go.sum', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'Thumbs.db']);
const MAX_FILES = 1800;
const MAX_DIRS = 4000;
const MAX_FILE_SIZE = 1024 * 1024;

function eligible(relative) {
  const parts = relative.split('/');
  const name = parts.pop();
  return !!name && !name.startsWith('.') && !ignoredNames.has(name) && !binaries.test(name)
    && !generated.test(name) && !parts.some(dir => dir.startsWith('.') || ignoredDirs.has(dir));
}

async function textFile(file) {
  // Unknown extensions and extensionless scripts can be source. Check a small prefix for binary data.
  const stream = await fs.open(file, 'r');
  try {
    const sample = Buffer.alloc(512);
    const { bytesRead } = await stream.read(sample, 0, sample.length, 0);
    return !sample.subarray(0, bytesRead).includes(0);
  } finally { await stream.close(); }
}

async function discover(root, signal, focusPath) {
  const inventory = {js: [], python: [], generic: [], manifests: [], ancillary: [], warnings: []};
  let files = 0, oversized = 0;
  const queue = [''];
  async function include(relative) {
    if (!eligible(relative)) return;
    const file = path.join(root, relative);
    const stat = await fs.lstat(file);
    if (!stat.isFile()) return;
    if (stat.size > MAX_FILE_SIZE) { oversized++; return; }
    if (!await textFile(file)) return;
    files++;
    const name = path.posix.basename(relative);
    if (jsSource.test(name)) inventory.js.push(relative);
    else if (/\.(?:py|tf)$/i.test(name)) inventory.python.push(relative);
    else if (name === 'package.json') inventory.manifests.push(relative);
    else if (ancillary.test(name)) inventory.ancillary.push(relative);
    else inventory.generic.push(relative);
  }
  // Admit the user's selected file even when it sorts after the discovery budget.
  if (focusPath && eligible(focusPath)) {
    const candidate = path.resolve(root, focusPath);
    if (await fs.realpath(candidate).catch(() => '') === candidate) {
      await include(focusPath).catch(() => {});
    }
  }
  for (let cursor = 0; cursor < queue.length; cursor++) {
    if (signal.aborted) throw new Error('Scan cancelled');
    if (files >= MAX_FILES || cursor >= MAX_DIRS) { inventory.warnings.push('Workspace discovery reached its limit. Open a subfolder or explore from the cursor for a narrower map.'); break; }
    const folder = queue[cursor];
    let items;
    try { items = await fs.readdir(path.join(root, folder), {withFileTypes: true}); }
    catch { inventory.warnings.push('Could not read folder ' + (folder || '.')); continue; }
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (signal.aborted) throw new Error('Scan cancelled');
      if (item.name.startsWith('.') || item.isSymbolicLink()) continue;
      const relative = folder ? folder + '/' + item.name : item.name;
      if (item.isDirectory()) {
        if (!ignoredDirs.has(item.name) && queue.length <= MAX_DIRS) queue.push(relative);
      } else if (item.isFile() && relative !== focusPath) {
        if (files >= MAX_FILES) { inventory.warnings.push('File discovery limit reached. Open a smaller folder to see more files.'); break; }
        try { await include(relative); } catch { /* A file can disappear during discovery. */ }
      }
    }
  }
  if (oversized) inventory.warnings.push('Skipped ' + oversized + ' files larger than 1 MiB.');
  return inventory;
}
module.exports = { discover, eligible };

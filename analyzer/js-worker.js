'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { analyzeJavaScript } = require('./javascript');
const { addPackageEntries } = require('./package-entries');

try {
  const {root, sources, manifests} = workerData;
  const graph = analyzeJavaScript(root, sources);
  addPackageEntries(root, manifests, graph);
  parentPort.postMessage({graph});
} catch (error) {
  parentPort.postMessage({error: error.message});
}

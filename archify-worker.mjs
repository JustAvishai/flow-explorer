import { parentPort, workerData } from 'node:worker_threads';
import { compileArchitecture } from './vendor/archify/renderers/architecture/architecture-compiler.mjs';

const result = compileArchitecture(workerData, { discoverFixes: false });
parentPort.postMessage(result.renderSvg());

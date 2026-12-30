// Compile worker. Runs in its own thread with a memory cap and no
// environment, so a hostile input can at worst use up this thread, which the
// pool then kills. User code is parsed and type-checked here, never run.
import { parentPort } from 'node:worker_threads';
import ts from 'typescript';
import { createCompiler } from './compile.js';
import { loadSdk } from './loadSdk.js';

const sdk = await loadSdk();
const compile = createCompiler(ts, sdk);
// Parse the TypeScript libs once so the first real job is not slowed.
compile({ regions: sdk.template.defaultRegions(), limits: { max_source_kb: 64, max_timeframes: 8, max_symbols: 20, max_warmup_candles: 5000 } });

parentPort.on('message', ({ id, job }) => {
  try {
    parentPort.postMessage({ id, result: compile(job) });
  } catch (err) {
    parentPort.postMessage({ id, result: { ok: false, errors: [{ region: null, rule: 'internal', message: 'The compiler failed on this input.' }] }, crashed: String(err?.message || err) });
  }
});
parentPort.postMessage({ ready: true, sdkVersion: sdk.sdkVersion });

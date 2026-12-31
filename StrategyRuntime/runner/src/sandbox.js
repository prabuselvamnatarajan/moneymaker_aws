// One user strategy in one V8 isolate. The isolate has its own heap with a
// hard cap, no host objects, no require, no timers and no I/O. Only JSON
// text crosses in or out. A callback that runs too long, or an isolate that
// hits its memory cap, ends the sandbox for good: the gateway then marks
// the deployment Failed rather than trusting a half-run callback.
import ivm from 'isolated-vm';
import { createHash } from 'node:crypto';
import { BOOTSTRAP_SOURCE } from './bootstrap.js';
import { sdkRuntimeSource } from './sdk.js';

export class SandboxFatal extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

const LOAD_TIMEOUT_MS = 1000;

// Removed from every context before any strategy code runs: V8's console
// (writes nowhere, but is not needed), code that bypasses the JS heap limits,
// shared memory, and GC-timing APIs that would make backtests unrepeatable.
const REMOVED_GLOBALS = ['console', 'WebAssembly', 'SharedArrayBuffer', 'Atomics', 'FinalizationRegistry', 'WeakRef'];

function classify(err) {
  const msg = String(err?.message || err);
  if (/memory limit|disposed/i.test(msg)) return new SandboxFatal('memory', 'The strategy used more memory than its limit.');
  if (/timed out/i.test(msg)) return new SandboxFatal('timeout', 'A callback ran longer than its time limit.');
  return new SandboxFatal('crash', `The strategy sandbox failed: ${msg.slice(0, 300)}`);
}

export class Sandbox {
  constructor({ memoryMb = 64, callbackMs = 50, stateKb = 1024 } = {}) {
    this.memoryMb = memoryMb;
    this.callbackMs = callbackMs;
    this.stateKb = stateKb;
    this.isolate = null;
    this.handle = null;
    this.dead = null;
    this.stateStrikes = 0;
  }

  /** Load compiled strategy JavaScript after checking it matches its hash. */
  async load(compiledJs, compiledHash) {
    if (this.isolate) throw new Error('already loaded');
    const actual = createHash('sha256').update(compiledJs).digest('hex');
    if (actual !== compiledHash) throw new SandboxFatal('hash', 'Compiled code does not match its published hash.');

    this.isolate = new ivm.Isolate({ memoryLimit: this.memoryMb });
    try {
      const context = await this.isolate.createContext();
      await context.eval(`for (const k of ${JSON.stringify(REMOVED_GLOBALS)}) delete globalThis[k];`, { timeout: LOAD_TIMEOUT_MS });
      const sdk = await this.isolate.compileModule(sdkRuntimeSource(), { filename: 'file:///sdk.js' });
      const user = await this.isolate.compileModule(compiledJs, { filename: 'file:///strategy.js' });
      const boot = await this.isolate.compileModule(BOOTSTRAP_SOURCE, { filename: 'file:///bootstrap.js' });
      const modules = { '@moneymaker/strategy-sdk': sdk, 'user-strategy': user };
      const resolve = (specifier) => {
        const m = modules[specifier];
        if (!m) throw new Error(`Cannot import ${specifier}`);
        return m;
      };
      await sdk.instantiate(context, () => { throw new Error('The SDK has no imports'); });
      await user.instantiate(context, (spec) => {
        if (spec !== '@moneymaker/strategy-sdk') throw new Error(`Cannot import ${spec}`);
        return sdk;
      });
      await boot.instantiate(context, resolve);
      await boot.evaluate({ timeout: LOAD_TIMEOUT_MS });
      this.handle = await context.global.get('__mm_handle', { reference: true });
      if (this.handle.typeof !== 'function') throw new Error('bootstrap did not install its handler');
      this.context = context;
    } catch (err) {
      this.fail(err instanceof SandboxFatal ? err : classify(err));
      throw this.dead;
    }
  }

  fail(fatal) {
    this.dead = fatal;
    try { this.isolate?.dispose(); } catch { /* already gone */ }
    this.handle = null;
  }

  /**
   * Run one event. Returns { state, intents, logs, warnings, error }.
   * Throws SandboxFatal when the sandbox can no longer be trusted.
   */
  async run(event, state) {
    if (this.dead) throw this.dead;
    if (!this.handle) throw new Error('not loaded');
    const input = JSON.stringify({ event, state: state ?? {} });
    let output;
    try {
      output = await this.handle.apply(undefined, [input], {
        timeout: this.callbackMs,
        arguments: { copy: true },
        result: { copy: true },
      });
    } catch (err) {
      this.fail(classify(err));
      throw this.dead;
    }
    let parsed;
    try {
      parsed = JSON.parse(output);
    } catch {
      this.fail(new SandboxFatal('crash', 'The strategy returned output that is not valid.'));
      throw this.dead;
    }
    const result = {
      state: state ?? {},
      intents: Array.isArray(parsed.intents) ? parsed.intents : [],
      logs: Array.isArray(parsed.logs) ? parsed.logs : [],
      warnings: Array.isArray(parsed.warnings) ? parsed.warnings : [],
      error: typeof parsed.error === 'string' ? parsed.error : null,
    };
    if (typeof parsed.state === 'string') {
      if (Buffer.byteLength(parsed.state, 'utf8') > this.stateKb * 1024) {
        this.stateStrikes += 1;
        if (this.stateStrikes >= 2) {
          this.fail(new SandboxFatal('state', `ctx.state is over ${this.stateKb} KB again.`));
          throw this.dead;
        }
        result.warnings.push(`ctx.state is over ${this.stateKb} KB; this change was not saved. Next time the deployment stops.`);
      } else {
        this.stateStrikes = 0;
        result.state = JSON.parse(parsed.state);
      }
    }
    return result;
  }

  heapUsedBytes() {
    try {
      return this.isolate && !this.dead ? this.isolate.getHeapStatisticsSync().used_heap_size : 0;
    } catch {
      return 0;
    }
  }

  dispose() {
    this.fail(this.dead || new SandboxFatal('stopped', 'Stopped.'));
  }
}

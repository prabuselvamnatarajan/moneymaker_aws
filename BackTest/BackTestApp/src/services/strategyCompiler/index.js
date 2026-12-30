// A small pool of compile workers. Each job gets a hard time limit; a worker
// that goes over is terminated and replaced, so one slow or hostile input
// cannot hold the API or other users' compiles.
import { Worker } from 'node:worker_threads';

const WORKER_URL = new URL('./worker.js', import.meta.url);

const timeoutResult = (ms) => ({
  ok: false,
  errors: [{ region: null, rule: 'timeout', message: `Compiling took longer than ${ms / 1000} s and was stopped.`, hint: 'Simplify complex types or split large helpers.' }],
});
const busyResult = () => ({
  ok: false,
  busy: true,
  errors: [{ region: null, rule: 'busy', message: 'The compiler is busy. Try again in a few seconds.' }],
});
const crashResult = () => ({
  ok: false,
  errors: [{ region: null, rule: 'internal', message: 'The compiler stopped unexpectedly. Try again.' }],
});

export class CompilerPool {
  constructor({
    size = Number(process.env.STRATEGY_COMPILE_WORKERS) || 2,
    timeoutMs = Number(process.env.STRATEGY_COMPILE_TIMEOUT_MS) || 5000,
    maxQueue = 20,
    startupMs = 30000,
    memoryMb = 256,
  } = {}) {
    Object.assign(this, { size, timeoutMs, maxQueue, startupMs, memoryMb });
    this.idle = [];
    this.starting = 0;
    this.all = new Set();
    this.queue = [];
    this.nextId = 1;
  }

  compile(job) {
    if (this.queue.length >= this.maxQueue) return Promise.resolve(busyResult());
    return new Promise((resolve) => {
      this.queue.push({ job, resolve });
      this.pump();
    });
  }

  pump() {
    while (this.queue.length && this.idle.length) this.dispatch(this.idle.pop(), this.queue.shift());
    if (this.queue.length > this.starting && this.all.size < this.size) this.spawn();
  }

  spawn() {
    this.starting += 1;
    const worker = new Worker(WORKER_URL, {
      env: {},
      resourceLimits: { maxOldGenerationSizeMb: this.memoryMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
      stdout: true,
      stderr: true,
    });
    this.all.add(worker);
    let ready = false;
    const startTimer = setTimeout(() => worker.terminate(), this.startupMs);
    worker.on('message', (msg) => {
      if (msg?.ready && !ready) {
        ready = true;
        clearTimeout(startTimer);
        this.starting -= 1;
        this.idle.push(worker);
        this.pump();
      }
    });
    worker.on('exit', () => {
      clearTimeout(startTimer);
      if (!ready) this.starting -= 1;
      this.all.delete(worker);
      this.idle = this.idle.filter((w) => w !== worker);
      if (worker.current) {
        const { resolve, timer } = worker.current;
        clearTimeout(timer);
        worker.current = null;
        resolve(crashResult());
      }
      if (!ready && this.queue.length && this.all.size === 0) {
        // Startup failed and nothing else can serve the queue.
        for (const item of this.queue.splice(0)) item.resolve(crashResult());
        return;
      }
      this.pump();
    });
    worker.on('error', () => {});
  }

  dispatch(worker, { job, resolve }) {
    const id = this.nextId++;
    const onMessage = (msg) => {
      if (msg?.id !== id) return;
      worker.off('message', onMessage);
      clearTimeout(timer);
      worker.current = null;
      resolve(msg.result);
      this.idle.push(worker);
      this.pump();
    };
    const timer = setTimeout(() => {
      worker.off('message', onMessage);
      worker.current = null;
      resolve(timeoutResult(this.timeoutMs));
      worker.terminate();
    }, this.timeoutMs);
    worker.current = { resolve, timer };
    worker.on('message', onMessage);
    worker.postMessage({ id, job });
  }

  async close() {
    await Promise.all([...this.all].map((w) => w.terminate()));
  }
}

let shared;
export function compileStrategy(job) {
  shared ??= new CompilerPool();
  return shared.compile(job);
}

// One worker per attempt isolates the module-level result file, warnings and driver globals.
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import { chromeTaskSpace } from './chrome-task.mjs';
import { reviewArgs } from './chrome-browser.mjs';
import { loadDriverJob } from './driver-contract.mjs';

const pending = new Map();
let seq = 0;
parentPort.on('message', ({ seq, value, error }) => {
  const waiter = pending.get(seq);
  if (!waiter) return;
  pending.delete(seq);
  if (error) waiter.reject(new Error(error));
  else waiter.resolve(value);
});
globalThis.taskSpace = chromeTaskSpace(request => new Promise((resolve, reject) => {
  pending.set(++seq, { resolve, reject });
  parentPort.postMessage({ seq, request });
}));
globalThis.takeOverTaskSpace = async () => { throw new Error('CHROME_NO_TAKEOVER'); };
const job = loadDriverJob({ opArgs: workerData.args, argv: [] });
globalThis.__OP_ARGS__ = reviewArgs(workerData, job);
globalThis.__OP_CHROME__ = {
  done: () => parentPort.postMessage({ done: true, code: process.exitCode || 0 }),
  redact: text => String(text).replace(/https?:\/\/[^\s]+/gi, '[URL]'),
};
await import(pathToFileURL(workerData.scriptPath).href);

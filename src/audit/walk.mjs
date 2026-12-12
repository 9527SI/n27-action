import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { packageAt } from './packages.mjs';
import { runQueue } from './queue.mjs';

const stats = { bigint: true };

// Drain in-flight filesystem operations before rejecting, including on abort.
async function settle(tasks) {
  const results = await Promise.allSettled(tasks);
  const error = results.find(r => r.status === 'rejected');
  if (error) throw error.reason;
  return results.map(r => r.value);
}

// Keep at most four handles open and 16 pending file stats per directory.
export async function walk(root, visit, signal, { packageName, rankPackages, progress } = {}) {
  let matchedFolders = 0;
  async function scan(directory, stop, enqueue) {
    stop.throwIfAborted();
    const current = await lstat(directory, stats);
    if (current.isSymbolicLink() || !current.isDirectory()) {
      throw new Error('Not a physical directory: ' + directory);
    }
    stop.throwIfAborted();
    const owner = packageName || rankPackages ? packageAt(root, directory) : null;
    const includeFiles = !packageName || owner?.name === packageName;
    if (packageName && includeFiles && owner.atRoot) matchedFolders++;
    const batch = [];
    async function flush() {
      const entries = await settle(batch.map(path => lstat(path, stats)));
      stop.throwIfAborted();
      let files = 0;
      for (const [i, s] of entries.entries()) {
        if (s.isSymbolicLink()) continue;
        if (s.isDirectory()) enqueue(batch[i]);
        else if (s.isFile()) {
          files++;
          const work = visit(batch[i], s, owner?.name, stop);
          if (work) await work;
        }
      }
      batch.length = 0;
      const tick = progress?.files(files);
      if (tick) await tick;
    }
    for await (const entry of await opendir(directory)) {
      stop.throwIfAborted();
      if (entry.isDirectory()) enqueue(join(directory, entry.name));
      else if (includeFiles && entry.isFile()) batch.push(join(directory, entry.name));
      if (batch.length === 16) await flush();
    }
    stop.throwIfAborted();
    if (batch.length) await flush();
  }
  await runQueue([root], scan, signal);
  return matchedFolders;
}

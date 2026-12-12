import { lstat, opendir } from 'node:fs/promises';
import { join } from 'node:path';
import { packageAt } from './packages.mjs';
import { runQueue } from './queue.mjs';

const stats = { bigint: true };

// Explicit audits stop on repeated physical directories, including bind
// aliases across projects and store trees. A bounded folder scan supplies
// its own visitor to report these as partial results instead. Post-install
// reports can also restrict each tree to its original device.
export function physicalEntries(trees) {
  const seen = new Set();
  return (stat, index) => {
    if (trees && index !== undefined && stat.dev !== trees[index].dev) {
      throw new Error('Unexpected nested volume.');
    }
    if (stat.ino && stat.isDirectory()) {
      const id = stat.dev + ':' + stat.ino;
      if (seen.has(id)) throw new Error('Repeated directory in audit. Check mounts and aliases.');
      seen.add(id);
    }
    return true;
  };
}

// Drain in-flight filesystem operations before rejecting, including on abort.
async function settle(tasks, unavailable) {
  const results = await Promise.allSettled(tasks);
  return results.map(result => {
    if (result.status === 'fulfilled') return result.value;
    if (!unavailable) throw result.reason;
    return unavailable(result.reason);
  });
}

// Keep at most four handles open and 16 pending file stats per directory.
export async function walk(root, visit, signal, { packageName, rankPackages, progress, accept, unavailable } = {}) {
  let matchedFolders = 0;
  const inspect = task => unavailable ? task.catch(unavailable) : task;
  async function scan(directory, stop, enqueue) {
    stop.throwIfAborted();
    const current = await inspect(lstat(directory, stats));
    if (!current) return;
    if (current.isSymbolicLink() || !current.isDirectory()) {
      throw new Error('Not a physical directory: ' + directory);
    }
    stop.throwIfAborted();
    // A bounded folder scan must check the directory before listing entries.
    if (accept && !accept(current)) return;
    const owner = packageName || rankPackages ? packageAt(root, directory) : null;
    const includeFiles = !packageName || owner?.name === packageName;
    if (packageName && includeFiles && owner.atRoot) matchedFolders++;
    const batch = [];
    async function flush() {
      const entries = await settle(batch.map(path => lstat(path, stats)), unavailable);
      stop.throwIfAborted();
      let files = 0;
      for (const [i, s] of entries.entries()) {
        if (!s || s.isSymbolicLink()) continue;
        if (s.isDirectory()) enqueue(batch[i]);
        else if (s.isFile() && (!accept || accept(s))) {
          files++;
          const work = visit(batch[i], s, owner?.name, stop);
          if (work) await work;
        }
      }
      batch.length = 0;
      const tick = progress?.files(files);
      if (tick) await tick;
    }
    const handle = await inspect(opendir(directory));
    if (!handle) return;
    for await (const entry of handle) {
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

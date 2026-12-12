import { createHash } from 'node:crypto';
import { relative, sep } from 'node:path';
import { digest } from './digest.mjs';
import { concurrency, runQueue } from './queue.mjs';

// Index the selected project contents, never the entire store. A pnpm 10
// address is only a lookup hint. Re-read every potential match before
// counting it. Keep sizes grouped by device, like the project audit.
export class StoreCopies {
  #groups = new Map();
  #singletons = new Map();
  #buffers = [];
  #progress;

  constructor(progress) {
    this.#progress = progress;
  }

  defer(file) {
    if (file.ino) this.#singletons.set(file.dev + ':' + file.size, file);
  }

  // Directory workers may encounter two same-size store entries at once.
  // Share one pending read, with at most one buffer per active worker.
  async #read(file, signal) {
    const buffer = this.#buffers.pop() ?? Buffer.allocUnsafe(128 * 1024);
    try { await this.project(file, buffer, signal); }
    finally {
      this.#buffers.push(buffer);
      this.#singletons.delete(file.dev + ':' + file.size);
    }
  }

  async project(file, buffer, signal) {
    if (!file.ino) return digest(file, buffer, signal, { progress: this.#progress });
    const address = createHash('sha512');
    const hash = await digest(file, buffer, signal, { address, progress: this.#progress });
    // A folder scan may skip a locked file. An unused hash state would
    // otherwise probe the empty-content address, regardless of file size.
    if (hash === null) return null;
    const id = file.dev + ':' + address.digest('hex');
    let group = this.#groups.get(id);
    if (!group) {
      group = { hash, size: file.size, count: 0, candidates: [] };
      this.#groups.set(id, group);
    } else if (group.hash !== hash || group.size !== file.size) {
      throw new Error('Inconsistent project file hashes.');
    }
    // A later alias can mark this ID shared while its read is pending.
    if (!file.inStore) {
      group.count++;
      // Retain only counter references, never paths or entire snapshots.
      // Equal contents can belong to separate IDs with different owners.
      if (file.attribution) {
        file.attribution.next = group.members;
        group.members = file.attribution;
      }
    }
    file.storeGroup = group;
    return hash;
  }

  *addresses(device) {
    const prefix = device + ':';
    for (const [key, group] of this.#groups) {
      if (key.startsWith(prefix)) yield [key.slice(prefix.length), group];
    }
  }

  // Called once for an ID observed on both sides, even if the other path
  // is in the index or has a nonstandard filename.
  shared(file) {
    if (!file) return;
    file.inStore = true;
    if (file.attribution) {
      file.attribution.row = null;
      file.attribution.project = null;
    }
    if (file.storeGroup) file.storeGroup.count--;
    else this.#singletons.delete(file.dev + ':' + file.size);
  }

  candidate(root, path, stat, signal) {
    if (!stat.size || !stat.ino || !(this.#groups.size || this.#singletons.size)) return;
    const parts = relative(root, path).split(sep);
    if (parts.length !== 2 || !/^[a-f0-9]{2}$/.test(parts[0]) || !/^[a-f0-9]{126}(?:-exec)?$/.test(parts[1])) return;
    const { dev, ino, size, mtimeNs, ctimeNs } = stat;
    const key = dev + ':' + parts[0] + parts[1].slice(0, 126);
    const single = this.#singletons.get(dev + ':' + size);
    const match = () => {
      const group = this.#groups.get(key);
      if (group?.size === size) group.candidates.push({ path, dev, ino, size, mtimeNs, ctimeNs });
    };
    if (!single) return match();
    if (single.inStore) return;
    single.pending ??= this.#read(single, signal);
    return single.pending.then(match);
  }

  async report(signal) {
    this.#singletons.clear();
    let files = 0, bytes = 0n;
    const groups = this.#groups.values();
    const progress = this.#progress;
    async function worker(buffer, stop) {
      for (const group of groups) {
        stop.throwIfAborted();
        if (!group.count) continue;
        for (const file of group.candidates) {
          if (await digest(file, buffer, stop, { progress }) !== group.hash) continue;
          files += group.count;
          bytes += BigInt(group.count) * group.size;
          for (let item = group.members; item; item = item.next) {
            if (item.row) item.row.separate += group.size;
            if (item.project) item.project.separate += group.size;
          }
          break;
        }
      }
    }
    signal?.throwIfAborted();
    if (this.#groups.size) {
      while (this.#buffers.length < concurrency) this.#buffers.push(Buffer.allocUnsafe(128 * 1024));
      await runQueue(this.#buffers, worker, signal);
    }
    this.#groups.clear();
    return { files, bytes: String(bytes) };
  }
}

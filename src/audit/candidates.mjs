import { digestPrefix } from './digest.mjs';
import { runQueue } from './queue.mjs';

function collect(index, key, file, groups) {
  const prior = index.get(key);
  if (!prior) index.set(key, file);
  else if (Array.isArray(prior)) prior.push(file);
  else {
    const group = [prior, file];
    groups.push(group);
    index.set(key, group);
  }
}

// A unique length on one device cannot produce a duplicate. Keep just its
// first snapshot until another file qualifies for a content comparison.
export class Candidates {
  #devices = new Map();
  #groups = [];

  add(file) {
    let sizes = this.#devices.get(file.dev);
    if (!sizes) {
      sizes = new Map();
      this.#devices.set(file.dev, sizes);
    }
    collect(sizes, file.size, file, this.#groups);
  }

  // A file without a same-size peer only needs a digest if a separate
  // store blob on its device could match. Let the store walk decide.
  takeGroups(copies, lookupDevice) {
    if (copies) {
      for (const sizes of this.#devices.values()) {
        for (const file of sizes.values()) {
          if (Array.isArray(file)) continue;
          if (lookupDevice === undefined) copies.defer(file);
          // Direct lookups need the hash even when the size is unique.
          else if (file.ino && file.dev === lookupDevice) this.#groups.push([file]);
        }
      }
    }
    this.#devices.clear();
    const groups = this.#groups;
    this.#groups = [];
    return groups;
  }
}

// Compare the first 16 KiB only for files of at least 1 MiB. A unique
// prefix rules out all peers of that length on that device. Re-open every
// remaining candidate against its original snapshot for a full digest.
export async function screenLargeFiles(groups, buffers, signal, progress) {
  const large = [];
  let kept = 0;
  for (const files of groups) {
    if (files[0].size >= 1048576n) large.push(files);
    else groups[kept++] = files;
  }
  if (!large.length) return;
  groups.length = kept;
  function* candidates() {
    while (large.length) {
      const files = large.pop(), prefixes = new Map();
      while (files.length) yield { file: files.pop(), prefixes };
    }
  }
  const work = candidates();
  await runQueue(buffers, async (buffer, stop) => {
    for (const { file, prefixes } of work) {
      stop.throwIfAborted();
      collect(prefixes, await digestPrefix(file, buffer, stop, progress), file, groups);
    }
  }, signal);
}

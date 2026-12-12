import { relative, sep } from 'node:path';
import { isPackageName } from '../package-name.mjs';

// Directory names match the physical package filter. The closest node_modules
// boundary also covers npm nesting and pnpm's versioned virtual store.
export function packageAt(root, directory) {
  const parts = relative(root, directory).split(sep);
  const start = parts.lastIndexOf('node_modules') + 1;
  const length = parts[start]?.startsWith('@') ? 2 : 1;
  const name = parts.slice(start, start + length).join('/');
  if (!isPackageName(name)) return null;
  return { name, atRoot: parts.length === start + length };
}

function rank(a, b) {
  if (a.bytes !== b.bytes) return a.bytes > b.bytes ? -1 : 1;
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

// Account for file IDs independently of content. A second name for the
// same ID can make ownership ambiguous, but can never add another file.
export class PackageFootprints {
  #packages = new Map();

  first(owner, size) {
    if (!owner) return null;
    let row = this.#packages.get(owner);
    if (!row) {
      row = { name: owner, files: 0, bytes: 0n, shared: 0n, separate: 0n };
      this.#packages.set(owner, row);
    }
    row.files++;
    row.bytes += size;
    return row;
  }

  again(entry, owner) {
    const row = entry.package;
    if (row && row.name !== owner) {
      row.files--;
      row.bytes -= entry.size;
      entry.package = null;
      if (entry.file?.attribution) entry.file.attribution.row = null;
    }
  }

  report(limit, unique, redact, store) {
    const rows = [...this.#packages.values()].filter(row => row.files).sort(rank);
    const largestPackages = [];
    let attributed = 0n, sharedTotal = 0n, other = 0n, otherShared = 0n;
    let separateTotal = 0n, otherSeparate = 0n;
    for (const { name, files, bytes, shared, separate } of rows) {
      attributed += bytes;
      sharedTotal += shared;
      separateTotal += separate;
      if (largestPackages.length < limit) {
        largestPackages.push({
          ...(!redact && { name }), files, uniqueFileBytes: String(bytes),
          ...(store && { storeSharedBytes: String(shared) }),
          ...(store?.separateCopies && { storeCopyBytes: String(separate) }),
        });
      } else {
        other += bytes;
        otherShared += shared;
        otherSeparate += separate;
      }
    }
    return {
      largestPackages,
      otherPackageUniqueFileBytes: String(other),
      unattributedUniqueFileBytes: String(unique - attributed),
      ...(store && {
        otherPackageStoreSharedBytes: String(otherShared),
        unattributedStoreSharedBytes: String(BigInt(store.sharedBytes) - sharedTotal),
      }),
      ...(store?.separateCopies && {
        otherPackageStoreCopyBytes: String(otherSeparate),
        unattributedStoreCopyBytes: String(BigInt(store.separateCopies.bytes) - separateTotal),
      }),
    };
  }
}

export class PackageTotals {
  #bytes = 0n;
  #packages = new Map();

  // Only charge an entire content group when all aliases and all copies
  // agree on a single owner. An ambiguous LICENSE contributes to no package.
  collect(groups) {
    for (const { owner, bytes, copies } of groups) {
      if (!owner || !bytes) continue;
      let entry = this.#packages.get(owner);
      if (!entry) {
        entry = { name: owner, bytes: 0n, duplicateGroups: 0, extraFiles: 0 };
        this.#packages.set(owner, entry);
      }
      entry.bytes += bytes;
      entry.duplicateGroups++;
      entry.extraFiles += copies - 1;
      this.#bytes += bytes;
    }
  }

  report(limit, duplicate, redact) {
    const rows = [...this.#packages.values()].sort(rank);
    let shown = 0n;
    const topPackages = rows.slice(0, limit).map(({ name, bytes, duplicateGroups, extraFiles }) => {
      shown += bytes;
      return { ...(!redact && { name }), duplicateBytes: String(bytes), duplicateGroups, extraFiles };
    });
    return {
      topPackages,
      otherPackageDuplicateBytes: String(this.#bytes - shown),
      unattributedDuplicateBytes: String(duplicate - this.#bytes),
    };
  }
}

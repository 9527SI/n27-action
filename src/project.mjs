import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
} from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

// Windows realpathSync can preserve DOS short names. Use the native spelling
// for identity and reserved-name checks, while localDirectory still rejects
// paths that reach the selected directory through a link.
export const physicalPath = process.platform === 'win32' ? realpathSync.native : realpathSync;
export const info = path => lstatSync(path, { throwIfNoEntry: false, bigint: true });
export const sameEntry = (a, b) => Boolean(a && b && a.dev === b.dev && a.ino === b.ino);
export const manifestLimit = 8n * 1024n * 1024n;
const chunkBytes = 128 * 1024;

function fileError(message, path) {
  return Object.assign(new Error(message + ': ' + path), { path });
}

export function regular(path, s = info(path)) {
  if (!s?.isFile() || s.isSymbolicLink() || s.nlink !== 1n) {
    throw fileError('Expected an unlinked regular file', path);
  }
  return s;
}

// Read no more than the original length, even if a writer is appending to
// the file. The callback must consume the slice before the next read.
export function readChunks(path, snapshot, consume) {
  readStable(path, snapshot, consume, false);
}

function readStable(path, snapshot, consume, shared) {
  const changed = () => { throw fileError('File changed while reading', path); };
  function verify(s) {
    if (!s.isFile() || (!shared && s.nlink !== 1n) || !sameEntry(snapshot, s) || s.size !== snapshot.size ||
        s.mtimeNs !== snapshot.mtimeNs || s.ctimeNs !== snapshot.ctimeNs) changed();
  }
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    verify(fstatSync(fd, { bigint: true }));
    const buffer = Buffer.allocUnsafe(Math.min(chunkBytes, Number(snapshot.size)));
    let left = snapshot.size;
    while (left > 0n) {
      const n = readSync(fd, buffer, 0, Math.min(buffer.length, Number(left)), null);
      if (!n) changed();
      consume(buffer.subarray(0, n));
      left -= BigInt(n);
    }
    verify(fstatSync(fd, { bigint: true }));
    verify(info(path) ?? changed());
  } finally { closeSync(fd); }
}

export function readSmall(path, limit, stat = regular(path)) {
  return contents(path, limit, stat, false);
}

// Installed manifests often share an ID with the store. Only this specific
// read-only operation accepts them. Project inputs still require one link.
export function readInstalledManifest(directory) {
  const path = join(directory, 'package.json');
  const stat = info(path);
  if (!stat?.isFile()) throw fileError('Expected an installed manifest', path);
  return contents(path, manifestLimit, stat, true);
}

function contents(path, limit, stat, shared) {
  if (stat.size > limit) throw fileError('Unexpected file size', path);
  const data = Buffer.allocUnsafe(Number(stat.size));
  let offset = 0;
  readStable(path, stat, chunk => { offset += chunk.copy(data, offset); }, shared);
  return data;
}

// Compare a previously captured input without allocating another copy.
export function sameContents(path, expected, snapshot = regular(path)) {
  if (snapshot.size !== BigInt(expected.length)) return false;
  let equal = true, offset = 0;
  readChunks(path, snapshot, chunk => {
    if (!chunk.equals(expected.subarray(offset, offset + chunk.length))) equal = false;
    offset += chunk.length;
  });
  return equal;
}

export function readManifest(root) {
  const manifest = join(root, 'package.json');
  const manifestStat = regular(manifest);
  if (manifestStat.size > manifestLimit) throw new Error('package.json exceeds the 8 MiB manifest limit.');
  const current = readSmall(manifest, manifestLimit, manifestStat);
  let pkg;
  try { pkg = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(current)); }
  catch { throw new Error('Expected valid UTF-8 JSON in package.json.'); }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    throw new Error('Expected a JSON object in package.json.');
  }
  return { manifest, manifestStat, current, pkg };
}

export function localDirectory(path) {
  const s = info(path);
  if (!s?.isDirectory() || s.isSymbolicLink() || relative(path, realpathSync(path)) !== '') {
    throw fileError('Expected a physical directory', path);
  }
  return s;
}

export function lockfiles(root, capture) {
  const present = name => {
    const path = join(root, name);
    const stat = info(path);
    if (stat) regular(path, stat);
    capture?.(path, stat);
    return Boolean(stat);
  };
  return {
    hasPnpmLock: present('pnpm-lock.yaml'),
    npmLocks: ['package-lock.json', 'npm-shrinkwrap.json'].filter(present),
    foreign: ['yarn.lock', 'bun.lock', 'bun.lockb'].filter(present),
  };
}

function inMigrationBackup(root) {
  return [root, physicalPath(root)].some(path =>
    path.split(sep).some(part => /^\.n27-migration-/i.test(part)));
}

export function checkStandalone(root, pkg) {
  if (inMigrationBackup(root)) {
    const error = new Error('Keep the migration backup intact. Use the original project or a clean copy.');
    error.code = 'N27_MIGRATION_BACKUP';
    throw error;
  }
  if (pkg.workspaces) throw new Error('Use a standalone project. Workspace installs need separate review.');
  for (let dir = root; ; dir = dirname(dir)) {
    if (info(join(dir, 'pnpm-workspace.yaml'))) {
      throw new Error('Found a pnpm workspace. Run N27 in a standalone copy outside the workspace.');
    }
    if (dirname(dir) === dir) break;
  }
}

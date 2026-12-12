import { lstatSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { physicalPath } from './project.mjs';

// pnpm 10 appends its store version unless the supplied path already ends
// with it. Check the directory the engine will use, including existing links.
export function versionedStore(store) {
  const base = resolve(store);
  return base.endsWith(sep + 'v10') ? base : join(base, 'v10');
}

function checkPath(root, path) {
  const reserved = path.split(sep).some(part =>
    /^(?:node_modules|\.git|\.n27-migration(?:\.lock|-.*))$/i.test(
      process.platform === 'win32' ? part.replace(/[. ]+$/, '') : part
    ));
  if (reserved || relative(root, path) === '') {
    throw new Error('Choose an N27_STORE_DIR separate from the project root, node_modules, .git and migration backups.');
  }
}

// Resolve only existing ancestors so a preflight never creates a store.
function inspect(root, path) {
  checkPath(root, path);
  let existing = path;
  const suffix = [];
  while (!lstatSync(existing, { throwIfNoEntry: false })) {
    const parent = dirname(existing);
    if (parent === existing) throw new Error('Cannot find a volume for N27_STORE_DIR.');
    suffix.push(basename(existing));
    existing = parent;
  }
  const location = statSync(existing, { bigint: true });
  if (!location.isDirectory()) throw new Error('N27_STORE_DIR must point to a directory.');
  const physical = join(physicalPath(existing), ...suffix.reverse());
  checkPath(root, physical);
  return location.dev;
}

export function storeLocation(project, store = process.env.N27_STORE_DIR) {
  if (!store) return { source: 'engine', volume: 'unknown' };
  if (!isAbsolute(store) || (process.platform === 'win32' && /^[\\/](?![\\/])/.test(store))) {
    throw new Error('N27_STORE_DIR must be an absolute path.');
  }
  const root = physicalPath(project);
  const path = resolve(store);
  const versioned = versionedStore(path);
  if (versioned !== path) inspect(root, path);
  const device = inspect(root, versioned);
  for (const name of ['files', 'index', 'projects']) {
    const entry = lstatSync(join(versioned, name), { throwIfNoEntry: false });
    if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) {
      throw new Error('N27_STORE_DIR requires physical directories for store data.');
    }
  }
  const projectDevice = statSync(root, { bigint: true }).dev;
  return { source: 'N27_STORE_DIR', volume: device === projectDevice ? 'same' : 'different' };
}

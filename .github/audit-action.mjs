import { closeSync, constants, fstatSync, lstatSync, openSync, realpathSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, sep, win32 } from 'node:path';
import { audit } from '../src/audit/index.mjs';
import { budgetFlags, checkBudgets, checkFolders, parseBudget, validateFolderRule } from '../src/audit/budget.mjs';
import { physicalPath } from '../src/project.mjs';
import { isPackageName } from '../src/package-name.mjs';

function directories(workspace, input, single = false) {
  if (!isAbsolute(workspace)) throw new Error();
  const root = realpathSync(workspace);
  if (single && /[\r\n]/.test(input)) throw new Error();
  const paths = input.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!paths.length) throw new Error();
  return paths.map(path => {
    if (win32.parse(path).root || /[\\:\x00-\x1f]/.test(path)) throw new Error();
    let dir = root;
    for (const part of path.split('/')) {
      if (!part || part === '.') continue;
      if (part === '..' || (process.platform === 'win32' && /[ .]$/.test(part))) throw new Error();
      dir = join(dir, part);
      const s = lstatSync(dir);
      if (!s.isDirectory() || s.isSymbolicLink() || relative(dir, realpathSync(dir))) throw new Error();
    }
    if (single && dir === root) throw new Error();
    return dir;
  });
}

function projectStoreRows(projects, common, shown) {
  const compare = common.storeCopyBytes !== undefined;
  const row = (label, size, shared, copies) =>
    '| ' + label + ' | ' + size + ' | ' + shared + ' |' + (compare ? ' ' + copies + ' |' : '');
  const lines = ['### Store matches by project', '',
    row('Group', 'Unique bytes', 'Linked to store', 'Separate matches'),
    row('---', '---:', '---:', '---:')];
  // Each file ID belongs to one row, even when more than 50 projects share it.
  let size = 0n, shared = 0n, copies = 0n;
  for (const [i, { sharing: s }] of projects.entries()) {
    if (i < shown) {
      lines.push(row('project-' + (i + 1) + ' · Only here',
        s.onlyHereBytes, s.onlyHereStoreSharedBytes, s.onlyHereStoreCopyBytes));
    } else {
      size += BigInt(s.onlyHereBytes);
      shared += BigInt(s.onlyHereStoreSharedBytes);
      if (compare) copies += BigInt(s.onlyHereStoreCopyBytes);
    }
  }
  if (projects.length > shown) lines.push(row('Remaining projects · Only here', size, shared, copies));
  lines.push(row('Shared across projects', common.bytes, common.storeSharedBytes, common.storeCopyBytes), '',
    'Each file ID counts once. The last row includes all files seen in multiple projects.', '');
  return lines;
}

function summaryDetails({ projects, sharedAcrossProjects, linkScope, store, storeLookup }) {
  const lines = [];
  if (sharedAcrossProjects) {
    const { files, bytes } = sharedAcrossProjects;
    const display = projects.slice(0, 50);
    lines.push('### Sharing between projects', '',
      'File IDs in more than one project · **' + files + '** &nbsp; Shared bytes · **' + bytes + '**', '',
      '| Project | Unique bytes | Also in other projects | Only here |', '| --- | ---: | ---: | ---: |',
      ...display.map(({ sharing: row }, i) => '| project-' + (i + 1) + ' | ' + row.uniqueFileBytes + ' | ' +
        row.sharedBytes + ' | ' + row.onlyHereBytes + ' |'),
      '', 'The shared total counts each file ID once. Links outside these projects may exist.', '');
    if (projects.length > display.length) lines.push('Showing the first 50 projects. Totals include all projects.', '');
    if (linkScope) {
      lines.push('### Links for files seen in only one project', '',
        '| Project | All links here | Also linked elsewhere | Unknown |', '| --- | ---: | ---: | ---: |',
        ...display.map(({ sharing: { onlyHereLinks: r } }, i) =>
          '| project-' + (i + 1) + ' | ' + r.withinScanBytes + ' | ' + r.alsoOutsideBytes + ' | ' + r.unknownBytes + ' |'),
        '', 'Each row splits that project’s Only here bytes by hard-link count.', '');
    }
    if (store || storeLookup) lines.push(...projectStoreRows(projects, sharedAcrossProjects, display.length));
  }
  if (linkScope) {
    lines.push('### Project hard links', '',
      '| File IDs by link count | Files | Bytes |', '| --- | ---: | ---: |',
      ...[['All links within selection', linkScope.withinScan], ['Also linked elsewhere', linkScope.alsoOutside],
        ['Unknown', linkScope.unknown]].map(([title, row]) => '| ' + title + ' | ' + row.files + ' | ' + row.bytes + ' |'),
      '', 'These rows divide the selected project total. Other links can belong to any directory.', '');
  }
  if (storeLookup) {
    lines.push('### Targeted pnpm lookup', '',
      'Addresses checked · **' + storeLookup.addresses + '** &nbsp; Store files found · **' + storeLookup.files +
      '** &nbsp; Bytes also linked to the store · **' + storeLookup.sharedBytes + '**', '',
      'Only matching content addresses were checked. A zero result does not establish sharing or measure the full store.', '');
  }
  if (store) {
    lines.push('### Projects and selected pnpm store', '',
      '| Measurement | Bytes by unique file ID |', '| --- | ---: |',
      '| Store | ' + store.uniqueFileBytes + ' |',
      '| Subtract files also in the projects (' + store.sharedFiles + ') | ' + store.sharedBytes + ' |',
      '| Combined | ' + store.combinedUniqueFileBytes + ' |', '',
      'The combined total includes the entire selected store, even packages outside the project filter.', '');
  }
  return lines;
}

// Append only to the regular files prepared by the runner. Never create paths
// in the checkout or emit project-controlled text as a workflow command.
function append(file, text, workspace) {
  const path = relative(physicalPath(workspace), physicalPath(file));
  if (!isAbsolute(path) && !path.startsWith('..' + sep)) throw new Error();
  const original = lstatSync(file, { bigint: true });
  if (!original.isFile() || original.nlink !== 1n) throw new Error();
  const fd = openSync(file, constants.O_APPEND | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const opened = fstatSync(fd, { bigint: true });
    if (opened.dev !== original.dev || opened.ino !== original.ino) throw new Error();
    writeFileSync(fd, text + '\n');
  } finally { closeSync(fd); }
}

async function run(env) {
  let error = 'N27 needs the output and summary files supplied by GitHub Actions.';
  try {
    if (env.GITHUB_ACTIONS !== 'true' || !env.GITHUB_OUTPUT || !env.GITHUB_STEP_SUMMARY) throw new Error();
    const limits = {};
    for (const [flag, key] of Object.entries(budgetFlags)) {
      const name = flag.slice(2);
      const value = env['INPUT_' + name.toUpperCase()]?.trim();
      error = 'Set ' + name + ' to a nonnegative decimal byte count or omit it.';
      if (value) limits[key] = parseBudget(value);
    }
    const { limit, uniqueLimit, combinedLimit, storeCopyLimit, packageLimit, packageDuplicateLimit } = limits;
    error = 'Provide include-store with max-combined-bytes.';
    const storeInput = env['INPUT_INCLUDE-STORE']?.trim();
    const lookupInput = env['INPUT_LOOKUP-STORE']?.trim();
    if (combinedLimit !== undefined && !storeInput) throw new Error();
    error = 'Set links-only to true or false. Duplicate budgets require a full scan.';
    const mode = (env['INPUT_LINKS-ONLY'] ?? 'false').trim().toLowerCase();
    const linksOnly = mode === 'true';
    if (!['true', 'false'].includes(mode) || (linksOnly && (limit !== undefined || packageDuplicateLimit !== undefined))) throw new Error();
    error = 'Set compare-store to true or false. Comparing contents requires include-store and a full scan.';
    const compare = (env['INPUT_COMPARE-STORE'] ?? 'false').trim().toLowerCase();
    const compareStore = compare === 'true';
    if (!['true', 'false'].includes(compare) || (compareStore && (!storeInput || linksOnly))) throw new Error();
    error = 'Use lookup-store without include-store, compare-store or links-only.';
    if (lookupInput && (storeInput || compareStore || linksOnly)) throw new Error();
    error = 'Enable compare-store or use lookup-store with max-store-copy-bytes.';
    if (storeCopyLimit !== undefined && !compareStore && !lookupInput) throw new Error();
    error = 'Set link-scope to true or false.';
    const scope = (env['INPUT_LINK-SCOPE'] ?? 'false').trim().toLowerCase();
    if (!['true', 'false'].includes(scope)) throw new Error();
    error = 'Set project-sharing to true or false.';
    const sharing = (env['INPUT_PROJECT-SHARING'] ?? 'false').trim().toLowerCase();
    if (!['true', 'false'].includes(sharing)) throw new Error();
    error = 'Choose an exact package name without paths, globs or version ranges.';
    const packageName = env.INPUT_PACKAGE?.trim() || undefined;
    if (packageName && !isPackageName(packageName)) throw new Error();
    error = 'Omit package with max-package-bytes or max-package-duplicate-bytes. Use the total budgets for a single package.';
    if (packageName && (packageLimit !== undefined || packageDuplicateLimit !== undefined)) throw new Error();
    error = 'Set expect-folder to present or absent and provide package.';
    const expectFolder = env['INPUT_EXPECT-FOLDER']?.trim() || undefined;
    validateFolderRule(expectFolder, packageName);
    error = 'Choose existing project folders within the checkout, one per line. Use forward slashes and avoid links.';
    const projects = directories(env.GITHUB_WORKSPACE, env.INPUT_PROJECTS ?? '.');
    error = 'Choose one physical pnpm 10 store directory inside the checkout for include-store or lookup-store.';
    const includeStore = storeInput ? directories(env.GITHUB_WORKSPACE, storeInput, true)[0] : undefined;
    const lookupStore = lookupInput ? directories(env.GITHUB_WORKSPACE, lookupInput, true)[0] : undefined;
    error = 'N27 could not finish the audit. Check installed node_modules, permissions and concurrent writes.';
    const result = await audit(projects, {
      largestPackages: Number(packageLimit !== undefined), topPackages: Number(packageDuplicateLimit !== undefined),
      redact: true, linksOnly, linkScope: scope === 'true', projectSharing: sharing === 'true', includeStore, lookupStore, compareStore, package: packageName,
    });
    const budgets = checkBudgets(result, limits);
    const copies = (result.store ?? result.storeLookup)?.separateCopies;
    const folders = checkFolders(result, expectFolder);
    const metrics = {
      projects: result.projects.length,
      files: result.projects.reduce((sum, p) => sum + p.files, 0),
      ...(packageName && { 'matched-folders': result.matchedFolders }),
      'logical-bytes': result.logicalBytes,
      'unique-file-bytes': result.uniqueFileBytes,
      'hardlink-reuse-bytes': result.hardlinkReuseBytes,
      'duplicate-bytes': result.sameVolumeDuplicateBytes ?? '',
      ...(result.sharedAcrossProjects && {
        'project-shared-files': result.sharedAcrossProjects.files,
        'project-shared-bytes': result.sharedAcrossProjects.bytes,
      }),
      ...(result.linkScope && {
        'within-scan-bytes': result.linkScope.withinScan.bytes,
        'also-outside-bytes': result.linkScope.alsoOutside.bytes,
        'unknown-link-bytes': result.linkScope.unknown.bytes,
      }),
      ...(result.store && {
        'store-unique-file-bytes': result.store.uniqueFileBytes,
        'store-shared-bytes': result.store.sharedBytes,
        'combined-unique-file-bytes': result.store.combinedUniqueFileBytes,
      }),
      ...(result.storeLookup && {
        'store-lookup-addresses': result.storeLookup.addresses,
        'store-lookup-files': result.storeLookup.files,
        'store-shared-bytes': result.storeLookup.sharedBytes,
      }),
      ...(copies && {
        'store-copy-files': copies.files,
        'store-copy-bytes': copies.bytes,
      }),
      ...(budgets.packageSize && {
        'largest-package-bytes': budgets.packageSize.bytes,
        'unattributed-file-bytes': result.unattributedUniqueFileBytes,
      }),
      ...(budgets.packageDuplicates && {
        'largest-package-duplicate-bytes': budgets.packageDuplicates.bytes,
        'unattributed-duplicate-bytes': result.unattributedDuplicateBytes,
      }),
      ...(folders && { 'folder-mismatches': folders.count }),
      'over-budget': budgets.over,
    };
    const limited = Object.keys(limits).length > 0;
    const status = limited ? (budgets.over ? 'Exceeded' : 'Within budget') : (folders ? 'Folder check' : 'Report only');
    const rule = expectFolder === 'present' ? 'at least one matching folder per project' : 'no matching folders in any project';
    const showLimit = (n, exceeded) => n === undefined ? '—' : String(n) + (exceeded ? ' (exceeded)' : '');
    error = 'N27 could not write the workflow outputs or job summary.';
    append(env.GITHUB_OUTPUT, Object.entries(metrics).map(([key, val]) => key + '=' + val).join('\n'), env.GITHUB_WORKSPACE);
    append(env.GITHUB_STEP_SUMMARY, [
      '## N27 dependency disk audit', '',
      'Projects measured · ' + metrics.projects + ' &nbsp; File paths · ' + metrics.files + ' &nbsp; **' + status + '**', '',
      ...(packageName ? ['Matching physical package folders · **' + result.matchedFolders + '**', ''] : []),
      ...(folders ? [
        'Expected ' + rule + '. Projects failing the check · **' + folders.count +
          '**' + (folders.count ? ' (' + folders.examples + ')' : ''), '',
      ] : []),
      '| Measurement | Bytes | Limit (bytes) |', '| --- | ---: | ---: |',
      '| All file paths | ' + result.logicalBytes + ' | — |',
      '| Unique file IDs | ' + result.uniqueFileBytes + ' | ' + showLimit(uniqueLimit, budgets.unique) + ' |',
      '| Already hard-linked | ' + result.hardlinkReuseBytes + ' | — |',
      '| Extra copies on the same volume | ' + (result.sameVolumeDuplicateBytes ?? 'Not measured') +
        ' | ' + showLimit(limit, budgets.duplicate) + ' |',
      ...(budgets.packageSize ? [
        '| Largest package by file ID | ' + budgets.packageSize.bytes + ' | ' + showLimit(packageLimit, budgets.packageSize.over) + ' |',
        '| File bytes without one package owner | ' + result.unattributedUniqueFileBytes + ' | — |',
      ] : []),
      ...(budgets.packageDuplicates ? [
        '| Most extra bytes in one package | ' + budgets.packageDuplicates.bytes + ' | ' +
          showLimit(packageDuplicateLimit, budgets.packageDuplicates.over) + ' |',
        '| Extra bytes without one package owner | ' + result.unattributedDuplicateBytes + ' | — |',
      ] : []),
      ...(result.store ? ['| Projects and store | ' + result.store.combinedUniqueFileBytes +
        ' | ' + showLimit(combinedLimit, budgets.combined) + ' |'] : []),
      ...(copies ? ['| Separate project copies matching the store (' + copies.files + ') | ' + copies.bytes +
        ' | ' + showLimit(storeCopyLimit, budgets.storeCopies) + ' |'] : []), '',
      ...(budgets.packageSize || budgets.packageDuplicates ? [
        'Per-package limits group versions by name. Bytes without one owner still count toward global limits.', '',
      ] : []),
      ...(copies ? ['Same-volume store matches may overlap duplicate bytes. Do not add them together.', ''] : []),
      ...summaryDetails(result),
      'Read-only scan. File lengths cannot measure copy-on-write sharing or predict free space.',
    ].join('\n'), env.GITHUB_WORKSPACE);
    console.log('N27 measured ' + result.uniqueFileBytes + ' bytes by unique file ID across ' + metrics.files + ' file paths.');
    if (budgets.duplicate) console.error('::error::N27 duplicate bytes exceeded the limit of ' + limit + ' bytes.');
    if (budgets.unique) console.error('::error::N27 unique file bytes exceeded the limit of ' + uniqueLimit + ' bytes.');
    if (budgets.packageSize?.over) console.error('::error::N27 file bytes in one package exceeded the limit of ' + packageLimit + ' bytes.');
    if (budgets.packageDuplicates?.over) console.error('::error::N27 duplicate bytes in one package exceeded the limit of ' + packageDuplicateLimit + ' bytes.');
    if (budgets.combined) console.error('::error::N27 combined project and store bytes exceeded the limit of ' + combinedLimit + ' bytes.');
    if (budgets.storeCopies) console.error('::error::N27 separate store copy bytes exceeded the limit of ' + storeCopyLimit + ' bytes.');
    if (folders?.count) {
      console.error('::error::N27 expected ' + rule + '. Failed in ' +
        folders.count + ' of ' + metrics.projects + ' projects (' + folders.examples + ').');
    }
    if (budgets.over || folders?.count) process.exitCode = 2;
  } catch {
    console.error('::error::' + error);
    process.exitCode = 1;
  }
}

await run(process.env);

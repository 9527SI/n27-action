export const budgetFlags = Object.freeze({
  '--max-duplicate-bytes': 'limit',
  '--max-unique-file-bytes': 'uniqueLimit',
  '--max-combined-bytes': 'combinedLimit',
  '--max-store-copy-bytes': 'storeCopyLimit',
  '--max-package-bytes': 'packageLimit',
  '--max-package-duplicate-bytes': 'packageDuplicateLimit',
});

export function parseBudget(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,29})$/.test(value)) {
    throw new Error('Pass a nonnegative decimal byte count with up to 30 digits and no leading zeros.');
  }
  return BigInt(value);
}

// Both rankings are sorted by descending byte count before truncation.
// An empty ranking means no attributed bytes. An absent one was never measured.
function packageBudget(rows, key, limit) {
  if (limit === undefined) return;
  if (!Array.isArray(rows)) throw new Error('A package budget requires the corresponding package ranking.');
  const bytes = rows.length ? rows[0][key] : '0';
  return { bytes, over: BigInt(bytes) > limit };
}

export function checkBudgets(report, { limit, uniqueLimit, combinedLimit, storeCopyLimit,
  packageLimit, packageDuplicateLimit } = {}) {
  if (limit !== undefined && report.sameVolumeDuplicateBytes === null) {
    throw new Error('A duplicate budget requires a full audit.');
  }
  if (combinedLimit !== undefined && report.store?.combinedUniqueFileBytes == null) {
    throw new Error('A combined budget requires a store measurement.');
  }
  const copies = (report.store ?? report.storeLookup)?.separateCopies?.bytes;
  if (storeCopyLimit !== undefined && copies == null) {
    throw new Error('A store copy budget requires a store content comparison.');
  }
  const storeCopies = storeCopyLimit !== undefined && BigInt(copies) > storeCopyLimit;
  const duplicate = limit !== undefined && BigInt(report.sameVolumeDuplicateBytes) > limit;
  const unique = uniqueLimit !== undefined && BigInt(report.uniqueFileBytes) > uniqueLimit;
  const combined = combinedLimit !== undefined && BigInt(report.store.combinedUniqueFileBytes) > combinedLimit;
  const size = packageBudget(report.largestPackages, 'uniqueFileBytes', packageLimit);
  const extra = packageBudget(report.topPackages, 'duplicateBytes', packageDuplicateLimit);
  return {
    duplicate, unique, combined, storeCopies,
    ...(size && { packageSize: size }), ...(extra && { packageDuplicates: extra }),
    over: duplicate || unique || combined || storeCopies || Boolean(size?.over || extra?.over),
  };
}

export function validateFolderRule(rule, filtered) {
  if (rule !== undefined && (!filtered || !['present', 'absent'].includes(rule))) {
    throw new Error('Use --expect-folder present or absent with --package NAME.');
  }
}

// Totals cannot distinguish two matches in one project from one in each.
// Use input order for numbered examples, even when HTML sorts rows by size.
export function checkFolders(report, rule) {
  if (rule === undefined) return;
  validateFolderRule(rule, report.matchedFolders !== undefined);
  if (!report.projects.length) throw new Error('The folder check requires a project.');
  let count = 0;
  const examples = [];
  for (const [i, { matchedFolders }] of report.projects.entries()) {
    if (!Number.isSafeInteger(matchedFolders) || matchedFolders < 0) throw new Error('Missing folder measurement.');
    if ((matchedFolders > 0) !== (rule === 'present')) {
      count++;
      if (count <= 10) examples.push('project-' + (i + 1));
    }
  }
  return { count, examples: examples.join(', ') + (count > examples.length ? ' …' : '') };
}

export const budgetFlags = Object.freeze({
  '--max-duplicate-bytes': 'limit',
  '--max-unique-file-bytes': 'uniqueLimit',
  '--max-combined-bytes': 'combinedLimit',
  '--max-store-copy-bytes': 'storeCopyLimit',
});

export function parseBudget(value) {
  if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,29})$/.test(value)) {
    throw new Error('Pass a nonnegative decimal byte count with up to 30 digits and no leading zeros.');
  }
  return BigInt(value);
}

// A missing measurement is never zero. Both file-ID budgets work without
// reading file contents. Only the combined one counts the whole store.
export function checkBudgets(report, { limit, uniqueLimit, combinedLimit, storeCopyLimit } = {}) {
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
  return { duplicate, unique, combined, storeCopies, over: duplicate || unique || combined || storeCopies };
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

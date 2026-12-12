// Exact npm-style names and scoped names only. No versions, globs or paths.
export function isPackageName(value) {
  return typeof value === 'string' && value.length <= 214 &&
    /^(?:@[a-z0-9~][a-z0-9._~-]*\/)?[a-z0-9~][a-z0-9._~-]*$/i.test(value) &&
    value !== 'node_modules';
}

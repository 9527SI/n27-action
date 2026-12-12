import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';

const stats = { bigint: true };

function checkSnapshot(file, stat) {
  if (!stat.isFile() || stat.dev !== file.dev || stat.ino !== file.ino ||
      stat.size !== file.size || stat.mtimeNs !== file.mtimeNs || stat.ctimeNs !== file.ctimeNs) {
    throw new Error('File changed during audit: ' + file.path + '. Stop installs and rerun.');
  }
}

export function digest(file, buffer, signal, { address, progress } = {}) {
  return hashBytes(file, buffer, file.size, signal, address, progress);
}

// A prefix can rule out equality but cannot establish it. Only digest()
// above may be used for backup verification or counting duplicate bytes.
export function digestPrefix(file, buffer, signal, progress) {
  return hashBytes(file, buffer, 16384n, signal, undefined, progress);
}

async function hashBytes(file, buffer, length, signal, address, progress) {
  signal?.throwIfAborted();
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const handle = await open(file.path, flags);
  try {
    checkSnapshot(file, await handle.stat(stats));
    const hash = createHash('sha256');
    const capacity = BigInt(buffer.length);
    let left = length;
    while (left > 0n) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buffer, 0, left < capacity ? Number(left) : buffer.length, null);
      if (!bytesRead) break;
      const chunk = buffer.subarray(0, bytesRead);
      hash.update(chunk);
      address?.update(chunk);
      left -= BigInt(bytesRead);
      const tick = progress?.read(bytesRead);
      if (tick) await tick;
    }
    checkSnapshot(file, await handle.stat(stats));
    checkSnapshot(file, await lstat(file.path, stats));
    if (left !== 0n) throw new Error('Short or inconsistent read during audit: ' + file.path);
    return hash.digest('hex');
  } finally { await handle.close(); }
}

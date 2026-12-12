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

// A sample can rule out equality but cannot establish it. Only digest()
// above may be used for backup verification or counting duplicate bytes.
export function digestSample(file, buffer, signal, progress) {
  // Keep a sequential prefix for offsets outside JS safe integers.
  const tail = file.size <= BigInt(Number.MAX_SAFE_INTEGER) ? 8192n : 0n;
  return hashBytes(file, buffer, 16384n, signal, undefined, progress, tail);
}

async function hashBytes(file, buffer, length, signal, address, progress, tail = 0n) {
  signal?.throwIfAborted();
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  // Only folder scans may skip an unavailable open. Once the file is
  // open, any snapshot mismatch, read error or cancellation stays fatal.
  const task = open(file.path, flags);
  const handle = await (file.unavailable ? task.catch(file.unavailable) : task);
  if (!handle) return null;
  try {
    checkSnapshot(file, await handle.stat(stats));
    const hash = createHash('sha256');
    const capacity = BigInt(buffer.length);
    let left = length;
    while (left > 0n) {
      signal?.throwIfAborted();
      // Read both ends on one verified handle. A short read must stay
      // in its own region, including when the buffer is unusually small.
      const atEnd = left <= tail;
      const span = atEnd ? left : left - tail;
      const position = atEnd ? Number(file.size - left) : null;
      const { bytesRead } = await handle.read(buffer, 0, span < capacity ? Number(span) : buffer.length, position);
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

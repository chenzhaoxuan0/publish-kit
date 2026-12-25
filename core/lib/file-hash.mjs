import fs from 'node:fs';
import crypto from 'node:crypto';

// Keep memory bounded even when several agents verify the same video.
export function sha256File(absPath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(absPath, 'r');
  try {
    const buf = Buffer.allocUnsafe(Math.min(fs.fstatSync(fd).size, 1024 * 1024) || 1);
    for (;;) {
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      hash.update(buf.subarray(0, n));
    }
    return hash.digest('hex');
  } finally {
    fs.closeSync(fd);
  }
}

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';

const SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function tryReclaimStaleLock(lockDir, staleOrphanMs) {
  const ownerPath = join(lockDir, 'owner.json');
  let stale = false;
  try {
    const owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
    if (Number.isInteger(owner?.pid) && !isPidAlive(owner.pid)) {
      stale = true;
    }
  } catch {
    try {
      const st = statSync(lockDir);
      if (Date.now() - st.mtimeMs > staleOrphanMs) {
        stale = true;
      }
    } catch {
      return false;
    }
  }
  if (!stale) return false;

  const staleDir = `${lockDir}.stale.${process.pid}.${randomBytes(3).toString('hex')}`;
  try {
    renameSync(lockDir, staleDir);
  } catch {
    return false;
  }
  try {
    rmSync(staleDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup of renamed stale dir
  }
  return true;
}

/**
 * 同盘互斥目录锁（`mkdirSync` + 死进程 PID 抢占恢复）。
 * 包裹完整读-改-写事务，防止多进程并发丢更新。
 */
export function withFileLock(targetPath, fn, { timeoutMs = 30_000, staleOrphanMs = 5_000 } = {}) {
  const abs = resolve(targetPath);
  mkdirSync(dirname(abs), { recursive: true });
  const lockDir = `${abs}.lock`;
  const ownerPath = join(lockDir, 'owner.json');
  const nonce = randomBytes(8).toString('hex');
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;

  while (true) {
    try {
      mkdirSync(lockDir);
      try {
        const meta = JSON.stringify({ pid: process.pid, created_at: Date.now(), nonce });
        const fd = openSync(ownerPath, 'wx', 0o600);
        try {
          writeFileSync(fd, meta, 'utf8');
        } finally {
          closeSync(fd);
        }
      } catch (err) {
        rmSync(lockDir, { recursive: true, force: true });
        throw err;
      }
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (tryReclaimStaleLock(lockDir, staleOrphanMs)) continue;
      if (Date.now() >= deadline) {
        throw new Error(`获取文件写锁超时（${timeoutMs}ms）：${lockDir}`);
      }
      const delay = Math.min(25, 4 + attempt * 2) + Math.floor(Math.random() * 6);
      attempt += 1;
      sleepSync(delay);
    }
  }

  const release = () => {
    try {
      const current = JSON.parse(readFileSync(ownerPath, 'utf8'));
      if (current?.nonce === nonce) {
        rmSync(lockDir, { recursive: true, force: true });
      }
    } catch {
      // Lock was already reclaimed/removed or belongs to a newer holder without our nonce
    }
  };

  let result;
  try {
    result = fn();
  } catch (err) {
    release();
    throw err;
  }

  if (result && typeof result.then === 'function') {
    return result.finally(release);
  }
  release();
  return result;
}

/**
 * 原子写盘：同目录临时文件 + `fsyncSync` + `renameSync`，避免并发读者读到半截 JSON。
 */
export function atomicWriteFile(filePath, content, mode = null) {
  const abs = resolve(filePath);
  mkdirSync(dirname(abs), { recursive: true });
  const targetMode = mode ?? (existsSync(abs) ? statSync(abs).mode & 0o777 : 0o644);
  const temp = `${abs}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = openSync(temp, 'wx', targetMode);
  try {
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
  } catch (err) {
    try { closeSync(fd); } catch {}
    try { unlinkSync(temp); } catch {}
    throw err;
  }
  closeSync(fd);
  renameSync(temp, abs);
}

import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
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
const activeAsyncLocks = new Set();

function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_VIEW, 0, 0, ms);
}

function sleepAsync(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, Math.max(1, ms)));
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

function createStagingDir(prefixBase, nonce) {
  const stagingDir = mkdtempSync(`${prefixBase}.stage.`);
  const ownerPath = join(stagingDir, 'owner.json');
  const meta = JSON.stringify({ pid: process.pid, created_at: Date.now(), nonce });
  try {
    const fd = openSync(ownerPath, 'wx', 0o600);
    try {
      writeFileSync(fd, meta, 'utf8');
    } finally {
      closeSync(fd);
    }
  } catch (err) {
    rmSync(stagingDir, { recursive: true, force: true });
    throw err;
  }
  return stagingDir;
}

function inspectLock(lockDir, staleOrphanMs) {
  let st;
  try {
    st = statSync(lockDir);
  } catch {
    return { exists: false, stale: false };
  }
  const ownerPath = join(lockDir, 'owner.json');
  try {
    const owner = JSON.parse(readFileSync(ownerPath, 'utf8'));
    if (Number.isInteger(owner?.pid) && !isPidAlive(owner.pid)) {
      return {
        exists: true,
        stale: true,
        ino: st.ino,
        ownerPid: owner.pid,
        ownerNonce: owner.nonce ?? null,
      };
    }
    return {
      exists: true,
      stale: false,
      ino: st.ino,
      ownerPid: owner?.pid ?? null,
      ownerNonce: owner?.nonce ?? null,
    };
  } catch {
    const ageMs = Date.now() - st.mtimeMs;
    return {
      exists: true,
      stale: ageMs > staleOrphanMs,
      ino: st.ino,
      ownerPid: null,
      ownerNonce: null,
    };
  }
}

function releaseDirIfNonceMatches(dir, nonce) {
  const ownerPath = join(dir, 'owner.json');
  try {
    const current = JSON.parse(readFileSync(ownerPath, 'utf8'));
    if (current?.nonce === nonce) {
      const relDir = `${dir}.rel.${process.pid}.${randomBytes(3).toString('hex')}`;
      renameSync(dir, relDir);
      rmSync(relDir, { recursive: true, force: true });
    }
  } catch {
    // Lock was already reclaimed/removed or belongs to a newer holder without our nonce
  }
}

function tryMoveStagingToLock(stagingDir, lockDir) {
  // Avoid POSIX rename overwriting an empty orphan dir before staleOrphanMs expires
  if (existsSync(lockDir)) return false;
  try {
    renameSync(stagingDir, lockDir);
    return true;
  } catch (err) {
    if (err?.code === 'ENOTEMPTY' || err?.code === 'EEXIST' || err?.code === 'EBUSY' || err?.code === 'EACCES') {
      return false;
    }
    throw err;
  }
}

function tryAcquireReclaimGuard(reclaimDir, staleOrphanMs) {
  const guardNonce = randomBytes(6).toString('hex');
  const guardStage = createStagingDir(reclaimDir, guardNonce);
  let acquired = false;
  try {
    if (tryMoveStagingToLock(guardStage, reclaimDir)) {
      acquired = true;
      return {
        release() {
          releaseDirIfNonceMatches(reclaimDir, guardNonce);
        },
      };
    }
    const guardInfo = inspectLock(reclaimDir, staleOrphanMs);
    if (guardInfo.exists && guardInfo.stale) {
      const staleGuard = `${reclaimDir}.stale.${process.pid}.${randomBytes(3).toString('hex')}`;
      try {
        renameSync(reclaimDir, staleGuard);
        rmSync(staleGuard, { recursive: true, force: true });
      } catch {
        // Another contender already cleaned stale guard
      }
    }
    return null;
  } finally {
    if (!acquired) rmSync(guardStage, { recursive: true, force: true });
  }
}

function tryReclaimAndAcquire(stagingDir, lockDir, staleOrphanMs) {
  const observed = inspectLock(lockDir, staleOrphanMs);
  if (!observed.exists || !observed.stale) return false;

  const reclaimDir = `${lockDir}.reclaim`;
  const guard = tryAcquireReclaimGuard(reclaimDir, staleOrphanMs);
  if (!guard) return false;
  try {
    const current = inspectLock(lockDir, staleOrphanMs);
    if (!current.exists) {
      return tryMoveStagingToLock(stagingDir, lockDir);
    }
    if (
      !current.stale
      || current.ino !== observed.ino
      || current.ownerNonce !== observed.ownerNonce
      || current.ownerPid !== observed.ownerPid
    ) {
      return false;
    }
    const staleArchive = `${lockDir}.stale.${process.pid}.${randomBytes(3).toString('hex')}`;
    try {
      renameSync(lockDir, staleArchive);
    } catch {
      return false;
    }
    try {
      rmSync(staleArchive, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of renamed stale dir
    }
    return tryMoveStagingToLock(stagingDir, lockDir);
  } finally {
    guard.release();
  }
}

/**
 * 异步同盘互斥目录锁（staging 临时目录预写 owner.json + 原子 rename + 受保护的过期锁抢占）。
 * 全程采用非阻塞异步退避（严禁使用 Atomics.wait），彻底消除同进程异步并发死锁与过期锁窃锁竞态。
 */
export async function withFileLock(targetPath, fn, { timeoutMs = 30_000, staleOrphanMs = 5_000 } = {}) {
  const abs = resolve(targetPath);
  mkdirSync(dirname(abs), { recursive: true });
  const lockDir = `${abs}.lock`;
  const nonce = randomBytes(8).toString('hex');
  const stagingDir = createStagingDir(lockDir, nonce);
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  let acquired = false;

  try {
    while (true) {
      if (tryMoveStagingToLock(stagingDir, lockDir) || tryReclaimAndAcquire(stagingDir, lockDir, staleOrphanMs)) {
        acquired = true;
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(`获取文件写锁超时（${timeoutMs}ms）：${lockDir}`);
      }
      const delay = Math.min(25, 4 + attempt * 2) + Math.floor(Math.random() * 6);
      attempt += 1;
      await sleepAsync(delay);
    }
  } finally {
    if (!acquired) rmSync(stagingDir, { recursive: true, force: true });
  }

  activeAsyncLocks.add(abs);
  try {
    return await fn();
  } finally {
    activeAsyncLocks.delete(abs);
    releaseDirIfNonceMatches(lockDir, nonce);
  }
}

/**
 * 同步同盘互斥目录锁：仅限纯同步回调调用；若当前进程已有异步持锁者则立即报错避免事件循环死锁。
 */
export function withFileLockSync(targetPath, fn, { timeoutMs = 30_000, staleOrphanMs = 5_000 } = {}) {
  const abs = resolve(targetPath);
  if (activeAsyncLocks.has(abs)) {
    throw new Error(`同进程异步写锁已占用，禁止同步重入以免阻塞事件循环：${abs}`);
  }
  mkdirSync(dirname(abs), { recursive: true });
  const lockDir = `${abs}.lock`;
  const nonce = randomBytes(8).toString('hex');
  const stagingDir = createStagingDir(lockDir, nonce);
  const deadline = Date.now() + timeoutMs;
  let attempt = 0;
  let acquired = false;

  try {
    while (true) {
      if (tryMoveStagingToLock(stagingDir, lockDir) || tryReclaimAndAcquire(stagingDir, lockDir, staleOrphanMs)) {
        acquired = true;
        break;
      }
      if (Date.now() >= deadline) {
        throw new Error(`获取文件写锁超时（${timeoutMs}ms）：${lockDir}`);
      }
      const delay = Math.min(25, 4 + attempt * 2) + Math.floor(Math.random() * 6);
      attempt += 1;
      sleepSync(delay);
    }
  } finally {
    if (!acquired) rmSync(stagingDir, { recursive: true, force: true });
  }

  try {
    const result = fn();
    if (result && typeof result.then === 'function') {
      throw new Error('withFileLockSync 不支持异步回调，请改用 async withFileLock');
    }
    return result;
  } finally {
    releaseDirIfNonceMatches(lockDir, nonce);
  }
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

import { open, unlink, mkdir, stat } from 'node:fs/promises';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';

/**
 * A simple cross-process file lock using atomic file creation.
 * The lock file is created with the 'wx' flag (exclusive create), which is
 * atomic on POSIX and Windows (Node.js 16+). The lock is automatically
 * released when the returned disposer is called.
 */
export class FileLock {
  private readonly lockPath: string;
  private readonly ownerId: string;
  private acquired = false;

  constructor(targetPath: string) {
    // Lock file lives next to the target file with a `.lock` suffix
    this.lockPath = `${targetPath}.lock`;
    this.ownerId = randomUUID();
  }

  /**
   * Try to acquire the lock. Returns true on success, false if already held.
   * Does not block; callers should retry with backoff if needed.
   */
  async tryAcquire(): Promise<boolean> {
    const parentDir = dirname(this.lockPath);
    try {
      // Ensure parent directory exists before creating the lock file.
      // If the parent path exists as a file, mkdir fails with EEXIST.
      // Check first to distinguish from a genuine lock conflict.
      try {
        const st = await stat(parentDir);
        if (!st.isDirectory()) {
          throw new FileLockError(
            'LOCK_PARENT_NOT_DIR',
            `Cannot create lock: parent of ${this.lockPath} is not a directory.`,
          );
        }
      } catch (error) {
        if (error instanceof FileLockError) throw error;
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') throw error;
        // Parent doesn't exist yet; create it.
        await mkdir(parentDir, { recursive: true, mode: 0o700 });
      }
      // 'wx' flag = exclusive create (fails if file exists), atomic on POSIX/Windows
      const handle = await open(this.lockPath, 'wx');
      await handle.writeFile(this.ownerId);
      await handle.close();
      this.acquired = true;
      return true;
    } catch (error) {
      if (error instanceof FileLockError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST') {
        return false;
      }
      throw error;
    }
  }

  /**
   * Acquire the lock with exponential backoff and a maximum wait time.
   * Throws if the lock cannot be acquired within the timeout.
   */
  async acquire(
    options: { readonly maxWaitMs?: number; readonly initialDelayMs?: number } = {},
  ): Promise<void> {
    const maxWait = options.maxWaitMs ?? 30_000;
    let delay = options.initialDelayMs ?? 50;
    const start = Date.now();

    while (true) {
      try {
        if (await this.tryAcquire()) return;
      } catch (error) {
        if (error instanceof FileLockError && error.code === 'LOCK_PARENT_NOT_DIR') {
          // Fail fast: parent is not a directory, no point in retrying.
          throw error;
        }
        throw error;
      }
      if (Date.now() - start >= maxWait) {
        throw new FileLockError(
          'LOCK_TIMEOUT',
          `Could not acquire lock on ${this.lockPath} within ${maxWait} ms. Another process may be holding it.`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 1000);
    }
  }

  /** Release the lock. Safe to call multiple times. */
  async release(): Promise<void> {
    if (!this.acquired) return;
    try {
      // Verify we own the lock before removing
      const handle = await open(this.lockPath, 'r');
      const content = await handle.readFile({ encoding: 'utf8' });
      await handle.close();
      if (content.trim() === this.ownerId) {
        await unlink(this.lockPath);
      }
    } catch {
      // If verification fails or file already gone, best-effort cleanup
      try {
        await unlink(this.lockPath);
      } catch {
        // Ignore
      }
    } finally {
      this.acquired = false;
    }
  }

  /**
   * Run a callback while holding the lock. Acquires before, releases after.
   * If the lock cannot be acquired because the parent is not a directory,
   * runs the callback without the lock (best-effort; file ops will fail).
   */
  async withLock<T>(
    callback: () => Promise<T>,
    options?: { readonly maxWaitMs?: number },
  ): Promise<T> {
    try {
      await this.acquire(options);
    } catch (error) {
      if (error instanceof FileLockError && error.code === 'LOCK_PARENT_NOT_DIR') {
        // No lock possible; run without it. File operations will fail naturally.
        return callback();
      }
      throw error;
    }
    try {
      return await callback();
    } finally {
      await this.release();
    }
  }
}

export class FileLockError extends Error {
  constructor(
    readonly code: 'LOCK_TIMEOUT' | 'LOCK_RELEASE_FAILED' | 'LOCK_PARENT_NOT_DIR',
    message: string,
  ) {
    super(message);
    this.name = 'FileLockError';
  }
}

/**
 * Create a lock for a file path and run a callback with it held.
 * Convenience wrapper: `await withFileLock(path, async () => { ... })`
 */
export async function withFileLock<T>(
  targetPath: string,
  callback: () => Promise<T>,
  options?: { readonly maxWaitMs?: number },
): Promise<T> {
  const lock = new FileLock(targetPath);
  return lock.withLock(callback, options);
}

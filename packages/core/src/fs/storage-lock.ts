import { LassiError } from '../errors/lassi-error.js';
import { pathApi } from './paths.js';
import type { LassiFs } from './types.js';

export const STORAGE_LOCK = '.lassi-write.lock';

function storageBusy(lock: string): LassiError {
  return new LassiError('conflict', `another lassi operation holds ${lock}`, {
    hint: 'retry after that operation finishes; if it was interrupted, remove this lock only after confirming no process is using this directory',
  });
}

/** Readers must not interpret a writer's intermediate data files as a damaged index. */
export async function assertStorageIdle(fs: LassiFs, dir: string): Promise<void> {
  const lock = pathApi(dir).join(dir, STORAGE_LOCK);
  if (await fs.exists(lock)) throw storageBusy(lock);
}

/** Exclusive file creation works across processes and through directory symlinks. */
export async function withStorageLock<T>(
  deps: { fs: LassiFs; now: () => Date },
  dir: string,
  run: () => Promise<T>,
  opts: { dryRun?: boolean } = {}
): Promise<T> {
  if (opts.dryRun) return run();
  const fs = deps.fs;
  const lock = pathApi(dir).join(dir, STORAGE_LOCK);
  try {
    await fs.writeFileExclusive(
      lock,
      JSON.stringify({ startedAt: deps.now().toISOString() }) + '\n'
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    throw storageBusy(lock);
  }
  try {
    return await run();
  } finally {
    await fs.unlink(lock);
  }
}

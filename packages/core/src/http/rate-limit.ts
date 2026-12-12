import { z } from 'zod';
import { fromNetworkError } from '../errors/classify.js';
import { isLassiError, LassiError, type RequestRef } from '../errors/lassi-error.js';
import { pathApi } from '../fs/paths.js';
import { withStorageLock } from '../fs/storage-lock.js';
import type { LassiFs } from '../fs/types.js';
import { abortableSleep } from './sleep.js';

const stateSchema = z.strictObject({
  version: z.literal(1),
  buckets: z.record(
    z.string(),
    z.strictObject({
      tokens: z.number().nonnegative(),
      updatedMs: z.number().int(),
    })
  ),
});

interface Bucket {
  key: string;
  requestsPerMinute: number;
  burst: number;
}

interface RateLimitOptions {
  dir: string;
  buckets: Bucket[];
  maxWaitMs: number;
  fs: LassiFs;
  now: () => Date;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
}

async function readState(fs: LassiFs, path: string): Promise<z.infer<typeof stateSchema>> {
  let contents: string;
  try {
    contents = await fs.readFile(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, buckets: {} };
    throw err;
  }
  try {
    return stateSchema.parse(JSON.parse(contents));
  } catch (err) {
    throw new LassiError('internal', `invalid local rate-limit state at ${path}`, {
      source: 'local',
      cause: err,
    });
  }
}

// One millisecond adds exactly requestsPerMinute units. Keep the persisted balance in tokens.
const UNITS_PER_TOKEN = 60_000;

/** Refill all applicable buckets under one lock. A refusal spends no tokens in any bucket. */
async function tryAdmit(opts: RateLimitOptions, checkCancelled: () => void): Promise<number> {
  const path = pathApi(opts.dir).join(opts.dir, 'state.json');
  return withStorageLock(opts, opts.dir, async () => {
    const state = await readState(opts.fs, path);
    checkCancelled();
    const now = opts.now().getTime();
    let waitMs = 0;
    for (const { key, requestsPerMinute, burst } of opts.buckets) {
      const previous = state.buckets[key] ?? { tokens: burst, updatedMs: now };
      // If the wall clock moved backwards, resume refilling when it catches up.
      const updatedMs = Math.max(now, previous.updatedMs);
      const refill = (updatedMs - previous.updatedMs) * requestsPerMinute;
      const balance = Math.round(previous.tokens * UNITS_PER_TOKEN);
      const available = Math.min(burst * UNITS_PER_TOKEN, balance + refill);
      if (available < UNITS_PER_TOKEN) {
        const refillMs = Math.ceil((UNITS_PER_TOKEN - available) / requestsPerMinute);
        waitMs = Math.max(waitMs, updatedMs - now + refillMs);
      } else {
        state.buckets[key] = { tokens: (available - UNITS_PER_TOKEN) / UNITS_PER_TOKEN, updatedMs };
      }
    }
    if (waitMs > 0) return now + waitMs;
    // The lock gives this writer exclusive use of the temporary path, including after a crash.
    await opts.fs.writeFile(path + '.tmp', JSON.stringify(state) + '\n');
    await opts.fs.rename(path + '.tmp', path);
    return 0;
  });
}

export function createLocalRateLimiter(opts: RateLimitOptions) {
  return async (request: RequestRef, signal?: AbortSignal): Promise<void> => {
    const checkCancelled = (): void => {
      if (signal?.aborted) throw fromNetworkError(signal.reason, request, { cancelled: true });
    };
    const deadline = opts.now().getTime() + opts.maxWaitMs;
    let lockRetries = 0;
    for (;;) {
      checkCancelled();
      let retryAt: number;
      try {
        retryAt = await tryAdmit(opts, checkCancelled);
      } catch (err) {
        // Even a fail-fast caller needs a chance to read a bucket another process is updating.
        // A persistent lock is a storage conflict and retains the shared lock's recovery hint.
        if (isLassiError(err) && err.code === 'conflict' && lockRetries++ < 10) {
          await abortableSleep(opts.sleep, 10, signal);
          continue;
        }
        if (isLassiError(err)) {
          if (err.code === 'conflict') {
            throw new LassiError('conflict', err.message, {
              source: 'local',
              hint: err.hint,
              cause: err,
            });
          }
          throw err;
        }
        throw new LassiError(
          'internal',
          `could not update local rate-limit state in ${opts.dir}: ${err instanceof Error ? err.message : String(err)}`,
          { source: 'local', cause: err }
        );
      }
      checkCancelled();
      if (retryAt === 0) return;
      const delay = Math.max(0, retryAt - opts.now().getTime());
      if (delay === 0) continue;
      if (retryAt > deadline) {
        throw new LassiError(
          'http',
          `Lassi's local rate limit was reached. Retry in ${delay} ms.`,
          {
            http: 429,
            source: 'local',
            retryAfterMs: delay,
            request,
          }
        );
      }
      await abortableSleep(opts.sleep, delay, signal);
    }
  };
}

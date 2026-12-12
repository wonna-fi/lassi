import { describe, expect, it, vi } from 'vitest';
import { memFs } from '../testing/mem-fs.js';
import { createLocalRateLimiter } from './rate-limit.js';

const request = { method: 'GET', url: '/issues' };
const bucket = { key: 'personal', burst: 2, requestsPerMinute: 60 };
function setup(maxWaitMs = 0) {
  const fs = memFs();
  let time = 10_000;
  const advance = (ms: number) => {
    time += ms;
  };
  const sleep = vi.fn(async (ms: number) => {
    advance(ms);
  });
  const opts = {
    fs,
    sleep,
    now: () => new Date(time),
    maxWaitMs,
    dir: '/state',
    buckets: [bucket],
  };
  return { fs, advance, sleep, opts, admit: createLocalRateLimiter(opts) };
}

describe('local rate limiting', () => {
  it('admits a request exactly at the wait limit after fractional refills', async () => {
    const t = setup(500);
    const admit = createLocalRateLimiter({ ...t.opts, buckets: [{ ...bucket, burst: 3 }] });
    await admit(request);
    t.advance(50);
    await admit(request);
    t.advance(50);
    await admit(request);
    t.advance(400);
    await admit(request);
    expect(t.sleep.mock.calls).toEqual([[500]]);
  });

  it('starts full, refills continuously up to the burst, and refuses without spending a token', async () => {
    const t = setup(250);
    await t.admit(request);
    await t.admit(request);
    t.advance(500);
    await expect(t.admit(request)).rejects.toMatchObject({
      http: 429,
      source: 'local',
      retryAfterMs: 500,
      request,
    });
    expect(t.sleep).not.toHaveBeenCalled();
    t.advance(250);
    await t.admit(request);
    expect(t.sleep.mock.calls).toEqual([[250]]);
    t.advance(60_000);
    await t.admit(request);
    await t.admit(request);
    await expect(t.admit(request)).rejects.toMatchObject({ retryAfterMs: 1000 });
  });

  it('rechecks after sleeping and limits the cumulative wait when another process takes the slot', async () => {
    const t = setup(1500);
    await t.admit(request);
    await t.admit(request);
    t.sleep.mockImplementationOnce(async (ms) => {
      t.advance(ms);
      await t.admit(request);
    });
    await expect(t.admit(request)).rejects.toMatchObject({ retryAfterMs: 1000 });
    expect(t.sleep.mock.calls).toEqual([[1000]]);
  });

  it('cancels a wait even when the injected sleeper ignores the signal', async () => {
    const t = setup(2000);
    await t.admit(request);
    await t.admit(request);
    const controller = new AbortController();
    let startSleeping!: () => void;
    const entered = new Promise<void>((resolve) => {
      startSleeping = resolve;
    });
    t.sleep.mockImplementationOnce(() => {
      startSleeping();
      return new Promise(() => {});
    });
    const waiting = t.admit(request, controller.signal);
    await entered;
    controller.abort();
    await expect(waiting).rejects.toMatchObject({ code: 'timeout', message: 'request cancelled' });
    t.advance(1000);
    await t.admit(request);
  });

  it('preserves the prior allowance on a failed publish and reports corrupt state', async () => {
    const t = setup();
    await t.admit(request);
    vi.spyOn(t.fs, 'rename').mockRejectedValueOnce(new Error('disk full'));
    await expect(t.admit(request)).rejects.toMatchObject({
      code: 'internal',
      message: expect.stringContaining('disk full'),
    });
    await t.admit(request);
    await t.fs.writeFile('/state/state.json', '{"version":1,"buckets":{"personal":{}}}');
    await expect(t.admit(request)).rejects.toMatchObject({ code: 'internal', source: 'local' });
    expect(await t.fs.exists('/state/.lassi-write.lock')).toBe(false);
  });
});

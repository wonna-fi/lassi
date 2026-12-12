import { createHash } from 'node:crypto';
import {
  createLocalRateLimiter,
  pathApi,
  type LoadedConfig,
  type RequestRef,
} from '@wonna/lassi-core';
import type { CliDeps } from './deps.js';

export function jiraRateLimiter(deps: CliDeps, loaded: LoadedConfig, lifetime?: AbortSignal) {
  const { url, rateLimit } = loaded.config.jira;
  const buckets = loaded.jiraRateLimitBuckets;
  if (!url || !rateLimit || !buckets) return undefined;
  const instance = new URL(url);
  const id = createHash('sha256')
    .update(instance.origin + instance.pathname.replace(/\/+$/, ''))
    .digest('hex');
  const admit = createLocalRateLimiter({
    fs: deps.fs,
    now: deps.now,
    sleep: deps.sleep,
    buckets,
    maxWaitMs: rateLimit.maxWaitMs,
    dir: pathApi(deps.homedir).join(deps.homedir, '.lassi', 'rate-limits', id),
  });
  if (!lifetime) return admit;
  return (request: RequestRef, signal?: AbortSignal) =>
    admit(request, signal ? AbortSignal.any([lifetime, signal]) : lifetime);
}

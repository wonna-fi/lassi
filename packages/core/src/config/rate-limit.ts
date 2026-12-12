import { z } from 'zod';
import { LassiError } from '../errors/lassi-error.js';
import { unflatten, type Layer, type SourceInfo } from './layers.js';
import { jiraRateLimitSchema, type JiraRateLimit } from './schema.js';

function personalRateLimit(global?: Layer): JiraRateLimit | undefined {
  if (
    !global ||
    !Object.keys(global.values).some(
      (k) => k === 'jira.rateLimit' || k.startsWith('jira.rateLimit.')
    )
  )
    return undefined;
  const jira = unflatten(global.values).jira as { rateLimit?: unknown } | undefined;
  if (jira?.rateLimit === undefined) return undefined;
  const rate = jiraRateLimitSchema.safeParse(jira.rateLimit);
  if (!rate.success) {
    throw new LassiError(
      'usage',
      `invalid jira.rateLimit in ${global.from}: ${z.prettifyError(rate.error)}`
    );
  }
  return rate.data;
}

/** Preserve the personal budget across workspaces and track identical team policies across checkouts. */
export function resolveJiraRateLimits(
  effective: JiraRateLimit | undefined,
  global: Layer | undefined,
  sources: Record<string, SourceInfo>
) {
  if (!effective) return undefined;
  const personal = personalRateLimit(global);
  const { requestsPerMinute, burst } = effective;
  const hasTeamRate = ['requestsPerMinute', 'burst'].some(
    (key) => sources[`jira.rateLimit.${key}`]?.source === 'workspace'
  );
  const buckets = [];
  if (personal && global) {
    buckets.push({
      // Profiles with different policies must never refill one another's allowance.
      key: `personal:${personal.requestsPerMinute}:${personal.burst}`,
      requestsPerMinute: personal.requestsPerMinute,
      burst: personal.burst,
    });
    for (const key of ['requestsPerMinute', 'burst'] as const) {
      if (personal[key] >= effective[key]) continue;
      effective[key] = personal[key];
      const path = `jira.rateLimit.${key}`;
      sources[path] =
        global.values[path] === undefined
          ? { source: 'default' }
          : { source: 'global', from: global.from };
    }
  }
  if (!personal || hasTeamRate) {
    buckets.push({
      key: `team:${requestsPerMinute}:${burst}`,
      requestsPerMinute,
      burst,
    });
  }
  // When one layer supplies the slower rate and the other the smaller burst, neither
  // shared bucket alone enforces the policy shown by config show.
  if (
    !buckets.some(
      (b) => b.requestsPerMinute === effective.requestsPerMinute && b.burst === effective.burst
    )
  ) {
    buckets.push({
      key: buckets.map((b) => b.key).join('/'),
      requestsPerMinute: effective.requestsPerMinute,
      burst: effective.burst,
    });
  }
  return buckets;
}

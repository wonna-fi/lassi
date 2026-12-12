import { describe, expect, it } from 'vitest';
import { buildContext } from './context.js';
import { BOTH_PRODUCTS_ENV, lastJsonLine, makeTestProgram } from './test/program.js';

const home = '/home/u/.lassi.json';
const workspace = '/home/u/proj/.lassi.json';
const read = ['jira', 'link', 'types'];
const links = { path: '/rest/api/2/issueLinkType', json: { issueLinkTypes: [] } };
const config = (requestsPerMinute: number, burst?: number, maxWaitMs?: number) =>
  JSON.stringify({ jira: { rateLimit: { requestsPerMinute, burst, maxWaitMs } } });
const one = config(60, 1, 0);

describe('Jira request allowance', () => {
  it('keeps a faster profile from replenishing a slower personal allowance', async () => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      routes: [links],
      files: { [home]: config(1, 1, 0), '/fast.json': config(120, 3, 0) },
    });
    expect(await p.run(read)).toBe(0);
    const next = new Date(p.deps.now().getTime() + 1000);
    p.deps.now = () => next;
    expect(await p.run(['--config', '/fast.json', ...read])).toBe(0);
    expect(await p.run(read)).toBe(1);
    expect(lastJsonLine(p.stderr())).toMatchObject({ retryAfterMs: 59000 });
    expect(p.fetch.calls).toHaveLength(2);
  });

  it('charges only one team slot when a personal burst is smaller', async () => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      routes: [links],
      files: { [home]: one, [workspace]: config(60, 3, 0), '/other.json': '{}' },
    });
    expect(await p.run(read)).toBe(0);
    const teamOnly = ['--config', '/other.json', ...read];
    expect(await p.run(teamOnly)).toBe(0);
    expect(await p.run(teamOnly)).toBe(0);
    expect(await p.run(teamOnly)).toBe(1);
    expect(p.fetch.calls).toHaveLength(3);
  });

  it.each([
    [config(60, 3, 0), config(120, 1, 0)],
    [config(120, 1, 0), config(60, 3, 0)],
  ])(
    'enforces the slower rate together with the smaller burst (%s and %s)',
    async (personal, team) => {
      const p = makeTestProgram({
        env: BOTH_PRODUCTS_ENV,
        routes: [links],
        files: { [home]: personal, [workspace]: team },
      });
      let ms = 0;
      p.deps.now = () => new Date(ms);
      expect(await p.run(read)).toBe(0);
      ms = 500;
      expect(await p.run(read)).toBe(1);
      expect(lastJsonLine(p.stderr())).toMatchObject({ http: 429, retryAfterMs: 500 });
      ms = 1000;
      expect(await p.run(read)).toBe(0);
      expect(p.fetch.calls).toHaveLength(2);
    }
  );

  it('cancels a mention fetch already in flight when another lookup is refused', async () => {
    const p = makeTestProgram({ env: BOTH_PRODUCTS_ENV, files: { [home]: one } });
    const signals: AbortSignal[] = [];
    p.deps.fetch = async (_url, init) => {
      const signal = init?.signal;
      if (!signal) throw new Error('missing fetch signal');
      signals.push(signal);
      return new Promise<Response>((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    };
    const args = ['jira', 'issue', 'comment', 'add', 'PROJ-1', '--body', '@user1 @user2'];
    expect(await p.run(args)).toBe(1);
    expect(lastJsonLine(p.stderr())).toMatchObject({ source: 'local', http: 429 });
    expect(signals).toHaveLength(1);
    expect(signals[0]?.aborted).toBe(true);
  });

  it('cancels sibling mention lookups when one worker exhausts the allowance', async () => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      files: { [home]: one },
      routes: [{ path: '/rest/api/2/user', json: { name: 'jsmith' } }],
    });
    const waiting: AbortSignal[] = [];
    p.deps.sleep = async (_ms, signal) => {
      if (signal) waiting.push(signal);
      await new Promise<void>((resolve) =>
        signal?.addEventListener('abort', () => resolve(), { once: true })
      );
    };
    const body = Array.from({ length: 10 }, (_, i) => '@user' + i).join(' ');
    expect(await p.run(['jira', 'issue', 'comment', 'add', 'PROJ-1', '--body', body])).toBe(1);
    expect(lastJsonLine(p.stderr())).toMatchObject({ source: 'local', http: 429 });
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every((s) => s.aborted)).toBe(true);
    expect(p.fetch.calls).toHaveLength(1);
  });

  it('returns live edit metadata with the error when the cache probe is refused', async () => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      files: { [home]: one },
      routes: [
        {
          path: '/rest/api/2/issue/PROJ-1/editmeta',
          json: { fields: { summary: { name: 'Summary', schema: { type: 'string' } } } },
        },
      ],
    });
    expect(await p.run(['jira', 'issue', 'editmeta', 'PROJ-1', '--json'])).toBe(1);
    expect(JSON.parse(p.stdout())).toMatchObject({
      key: 'PROJ-1',
      fields: { summary: { name: 'Summary' } },
    });
    expect(lastJsonLine(p.stderr())).toMatchObject({ source: 'local', http: 429 });
    expect(p.fetch.calls).toHaveLength(1);
  });

  it('rejects a malformed instance URL as a configuration error', async () => {
    const p = makeTestProgram({
      env: { ...BOTH_PRODUCTS_ENV, LASSI_JIRA_URL: 'https://jira.example.internal:wrong' },
      files: { [home]: one },
    });
    expect(await p.run(['config', 'show'])).toBe(2);
    expect(lastJsonLine(p.stderr())).toMatchObject({
      code: 'usage',
      message: expect.stringContaining('jira.url'),
    });
  });

  it('uses the default burst and waits for the fourth request', async () => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      files: { [home]: config(60) },
      routes: [links],
    });
    let ms = 0;
    p.deps.now = () => new Date(ms);
    p.deps.sleep = async (delay) => {
      ms += delay;
    };
    for (let n = 0; n < 3; n++) expect(await p.run(read)).toBe(0);
    expect(ms).toBe(0);
    expect(await p.run(read)).toBe(0);
    expect(ms).toBe(1000);
    expect(p.fetch.calls).toHaveLength(4);
  });

  it('shares and atomically charges personal and team allowances across checkouts', async () => {
    const p = makeTestProgram({
      env: { ...BOTH_PRODUCTS_ENV },
      routes: [links],
      files: {
        [home]: config(60, 2, 0),
        [workspace]: one,
        '/second/.lassi.json': one,
      },
    });
    expect(await p.run(read)).toBe(0);
    p.deps.cwd = '/second';
    expect(await p.run(read)).toBe(1);
    expect(lastJsonLine(p.stderr())).toMatchObject({
      code: 'http',
      http: 429,
      retryAfterMs: 1000,
      source: 'local',
    });
    expect(p.stderr()).not.toContain('Jira rejected');
    p.deps.cwd = '/third';
    expect(await p.run(read)).toBe(0);
    expect(await p.run(read)).toBe(1);
    expect(p.fetch.calls).toHaveLength(2);
    p.deps.env.LASSI_JIRA_URL = 'https://other.example.internal';
    expect(await p.run(read)).toBe(0);
  });

  it('admits only the burst when independent CLI contexts contend for a team-only limit', async () => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      files: { [workspace]: config(60, 2, 0) },
      routes: [links],
    });
    const results = await Promise.all([p.run(read), p.run(read), p.run(read)]);
    expect(results.sort()).toEqual([0, 0, 1]);
    expect(lastJsonLine(p.stderr())).toMatchObject({ http: 429, retryAfterMs: 1000 });
    expect(p.fetch.calls).toHaveLength(2);
  });

  it('shows effective rate and provenance, including personal defaults and workspace patience', async () => {
    const p = makeTestProgram({ files: { [home]: config(30), [workspace]: config(120, 10, 0) } });
    expect(await p.run(['config', 'show', '--json'])).toBe(0);
    const doc = JSON.parse(p.stdout());
    expect(doc.config).toMatchObject({
      'jira.rateLimit.requestsPerMinute': 30,
      'jira.rateLimit.burst': 3,
      'jira.rateLimit.maxWaitMs': 0,
    });
    expect(doc.sources).toMatchObject({
      'jira.rateLimit.requestsPerMinute': { source: 'global' },
      'jira.rateLimit.burst': { source: 'default' },
      'jira.rateLimit.maxWaitMs': { source: 'workspace' },
    });
    expect(await p.fs.exists('/home/u/.lassi/rate-limits')).toBe(false);
  });

  it.each([config(0), config(30, 0), config(30, 3, -1), config(1.5)])(
    'rejects invalid rate settings',
    async (invalid) => {
      const p = makeTestProgram({ files: { [home]: invalid, [workspace]: one } });
      expect(await p.run(read)).toBe(2);
      expect(p.fetch.calls).toHaveLength(0);
    }
  );

  it.each([
    { status: 503, headers: undefined, next: links.path },
    { status: 302, headers: { location: '/next' }, next: '/next' },
  ])('charges the next fetch after HTTP $status', async ({ status, headers, next }) => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      files: { [home]: one },
      routes: [{ path: links.path, status, headers, times: 1 }, links],
    });
    expect(await p.run(read)).toBe(1);
    expect(lastJsonLine(p.stderr())).toMatchObject({
      source: 'local',
      http: 429,
      request: { url: next },
    });
    expect(p.fetch.calls).toHaveLength(1);
  });

  it('charges the unauthenticated doctor probe and reports a refusal on the next Jira check', async () => {
    const p = makeTestProgram({
      env: { LASSI_JIRA_URL: BOTH_PRODUCTS_ENV.LASSI_JIRA_URL, LASSI_JIRA_TOKEN: 'test-token' },
      files: { [home]: one },
      routes: [{ path: '/status', json: {} }],
    });
    expect(await p.run(['doctor'])).toBe(1);
    expect(p.fetch.calls.map((c) => c.url.pathname)).toEqual(['/status']);
    expect(p.fetch.calls[0]?.headers.authorization).toBeUndefined();
    expect(lastJsonLine(p.stderr())).toMatchObject({
      source: 'local',
      http: 429,
      request: { url: '/rest/api/2/myself' },
    });
    expect(await p.run(['doctor'])).toBe(1);
    expect(lastJsonLine(p.stderr())).toMatchObject({
      source: 'local',
      request: { url: '/status' },
    });
    expect(p.fetch.calls).toHaveLength(1);
  });

  it('reports the completed upload and sends no second POST when locally refused', async () => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      routes: [
        {
          method: 'POST',
          path: '/rest/api/2/issue/PROJ-1/attachments',
          json: [{ id: '1', filename: 'a.txt' }],
        },
      ],
      files: { [home]: one, '/home/u/proj/a.txt': 'a', '/home/u/proj/b.txt': 'b' },
    });
    const upload = ['jira', 'issue', 'attach', 'upload', 'PROJ-1', 'a.txt', 'b.txt'];
    expect(await p.run([...upload, '--dry-run'])).toBe(0);
    expect(await p.fs.exists('/home/u/.lassi/rate-limits')).toBe(false);
    expect(await p.run(upload)).toBe(1);
    expect(lastJsonLine(p.stderr())).toMatchObject({
      source: 'local',
      http: 429,
      retryAfterMs: 1000,
      message: expect.stringContaining('uploaded 1 of 2 files, then b.txt failed'),
    });
    expect(p.fetch.calls).toHaveLength(1);
  });

  it('returns the local refusal during a batch download and identifies unattempted files', async () => {
    const attachment = (id: string) => ({
      id,
      filename: id + '.txt',
      content: '/secure/attachment/' + id,
      size: 10,
      mimeType: 'text/plain',
    });
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      files: { [home]: one },
      routes: [
        {
          path: '/rest/api/2/issue/PROJ-1',
          json: { fields: { attachment: [attachment('1'), attachment('2')] } },
        },
      ],
    });
    expect(await p.run(['jira', 'issue', 'attach', 'get', 'PROJ-1', '--json'])).toBe(1);
    expect(lastJsonLine(p.stderr())).toMatchObject({
      http: 429,
      source: 'local',
      retryAfterMs: 1000,
    });
    expect(JSON.parse(p.stdout())).toMatchObject({
      failed: 1,
      saved: 0,
      unattempted: 1,
      complete: false,
    });
    expect(p.fetch.calls).toHaveLength(1);
  });

  it('reports a limiter lock conflict as a failed download', async () => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      files: { [home]: one },
      routes: [
        {
          path: '/rest/api/2/issue/PROJ-1',
          handler: async () => {
            const root = '/home/u/.lassi/rate-limits';
            const [id] = await p.fs.readdir(root);
            await p.fs.writeFile(`${root}/${id}/.lassi-write.lock`, '{}');
            return {
              json: {
                fields: {
                  attachment: [
                    {
                      id: '1',
                      filename: 'a.txt',
                      content: '/secure/attachment/1',
                      size: 10,
                      mimeType: 'text/plain',
                    },
                  ],
                },
              },
            };
          },
        },
      ],
    });
    expect(await p.run(['jira', 'issue', 'attach', 'get', 'PROJ-1', '--json'])).toBe(6);
    expect(JSON.parse(p.stdout()).files[0]).toMatchObject({
      status: 'failed',
      error: { code: 'conflict', source: 'local' },
    });
    expect(p.fetch.calls).toHaveLength(1);
  });

  it('charges each page of a search', async () => {
    const p = makeTestProgram({
      env: BOTH_PRODUCTS_ENV,
      files: { [home]: one },
      routes: [
        {
          method: 'POST',
          path: '/rest/api/2/search',
          json: { startAt: 0, maxResults: 1, total: 2, issues: [{ key: 'PROJ-1', fields: {} }] },
        },
      ],
    });
    expect(await p.run(['jira', 'issue', 'search', 'project = PROJ', '--all'])).toBe(1);
    expect(lastJsonLine(p.stderr())).toMatchObject({
      source: 'local',
      http: 429,
      request: { method: 'POST', url: '/rest/api/2/search' },
    });
    expect(p.fetch.calls).toHaveLength(1);
  });

  it('paces dry-run reads and isolates other products using the same origin', async () => {
    const p = makeTestProgram({
      env: { ...BOTH_PRODUCTS_ENV, LASSI_CONFLUENCE_URL: BOTH_PRODUCTS_ENV.LASSI_JIRA_URL },
      files: { [home]: one },
      routes: [links],
    });
    expect(await p.run([...read, '--dry-run'])).toBe(0);
    expect(await p.run(read)).toBe(1);
    const ctx = await buildContext(p.deps, {});
    await (await ctx.product('confluence')).http.get(links.path);
    expect(p.fetch.calls).toHaveLength(2);
  });
});

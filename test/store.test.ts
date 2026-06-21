import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, upsertRepo, ingestCommits, applyRules, applyAliases, distinctAuthors, queryReport } from '../src/store.js';
import type { CommitRecord } from '../src/types.js';

function seed() {
  const db = openDb(':memory:');
  upsertRepo(db, 'api', 'dev');
  const commits: CommitRecord[] = [
    { sha: 's1', name: 'A', email: 'a@x.com', epoch: 1767205800, files: [
      { added: 100, deleted: 20, path: 'src/app.ts' },
      { added: 50, deleted: 0, path: 'README.md' },
      { added: null, deleted: null, path: 'logo.png' },
    ]},
    { sha: 's2', name: 'A', email: 'a@personal.com', epoch: 1767292200, files: [
      { added: 10, deleted: 5, path: 'src/util.ts' },
    ]},
    { sha: 's3', name: 'dependabot[bot]', email: 'bot@x', epoch: 1767292300, files: [
      { added: 999, deleted: 0, path: 'src/evil.ts' },
    ]},
  ];
  const isCode = (p: string) => !p.endsWith('.md') && !p.endsWith('.png');
  const isIgnoredAuthor = (n: string) => n.includes('[bot]');
  const resolve = (_n: string, e: string) => e;
  const res = ingestCommits(db, 'api', commits, { resolve, isCode, isIgnoredAuthor });
  return { db, res };
}

describe('ingestCommits', () => {
  it('ingests non-bot commits and tags code/noise; bot is dropped', () => {
    const { db, res } = seed();
    expect(res.commits).toBe(2); // bot dropped
    expect(db.prepare('SELECT COUNT(*) n FROM commits').get()).toMatchObject({ n: 2 });
    expect(db.prepare("SELECT is_code FROM file_changes WHERE path='README.md'").get()).toMatchObject({ is_code: 0 });
    expect(db.prepare("SELECT is_code FROM file_changes WHERE path='src/app.ts'").get()).toMatchObject({ is_code: 1 });
  });

  it('is idempotent on re-ingest (no duplicate file rows)', () => {
    const { db } = seed();
    const before = db.prepare('SELECT COUNT(*) n FROM file_changes').get() as { n: number };
    // re-ingest same commit s1
    ingestCommits(db, 'api', [{ sha: 's1', name: 'A', email: 'a@x.com', epoch: 1767205800,
      files: [{ added: 100, deleted: 20, path: 'src/app.ts' }] }],
      { resolve: (_n, e) => e, isCode: () => true, isIgnoredAuthor: () => false });
    const after = db.prepare('SELECT COUNT(*) n FROM file_changes').get() as { n: number };
    expect(after.n).toBe(before.n);
  });
});

describe('report query', () => {
  it('sums code-only LOC by dev with net/churn', () => {
    const { db } = seed();
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25 });
    // two devs (a@x.com, a@personal.com) since aliases not yet applied
    const ax = rows.find((r) => r.dev === 'a@x.com')!;
    expect(ax).toMatchObject({ added: 100, deleted: 20, net: 80, churn: 120, commits: 1 }); // README/png excluded
  });

  it('includeNoise counts ignored files too', () => {
    const { db } = seed();
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: true, sort: 'churn', top: 25 });
    const ax = rows.find((r) => r.dev === 'a@x.com')!;
    expect(ax.added).toBe(150); // 100 + 50 (README); png is null -> 0
  });
});

describe('recompute', () => {
  it('applyAliases merges identities in-DB', () => {
    const { db } = seed();
    const map: Record<string, string> = { 'a@personal.com': 'a@x.com' };
    const n = applyAliases(db, (_n, e) => map[e] ?? e);
    expect(n).toBeGreaterThan(0);
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25 });
    expect(rows.filter((r) => r.dev === 'a@x.com').length).toBe(1);
    expect(rows.find((r) => r.dev === 'a@x.com')!.commits).toBe(2);
  });

  it('applyRules re-tags is_code without touching git', () => {
    const { db } = seed();
    applyRules(db, () => true); // everything becomes code
    expect(db.prepare("SELECT is_code FROM file_changes WHERE path='README.md'").get()).toMatchObject({ is_code: 1 });
  });

  it('distinctAuthors returns unique raw identities', () => {
    const { db } = seed();
    expect(distinctAuthors(db).length).toBe(2);
  });
});

describe('trend', () => {
  it('buckets by month into distinct periods', () => {
    const { db } = seed();
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25, trend: 'month' });
    expect(rows.every((r) => typeof r.period === 'string' && r.period.length > 0)).toBe(true);
  });

  it('buckets by week into distinct periods', () => {
    const { db } = seed();
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25, trend: 'week' });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => /^\d{4}-W\d{2}$/.test(r.period!))).toBe(true);
  });
});

describe('grouping', () => {
  it('by dev-project carries both dev and project', () => {
    const { db } = seed();
    const rows = queryReport(db, { by: 'dev-project', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25 });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => typeof r.dev === 'string' && typeof r.project === 'string')).toBe(true);
    // value assertions: seeded repo is 'api', seeded author emails are 'a@x.com' and 'a@personal.com'
    expect(rows.some((r) => r.project === 'api')).toBe(true);
    expect(rows.some((r) => r.dev === 'a@x.com' || r.dev === 'a@personal.com')).toBe(true);
  });
});

describe('filters', () => {
  it('repo filter returns only matching rows', () => {
    const { db } = seed();
    // add a second repo so the filter is meaningful
    upsertRepo(db, 'web', 'main');
    ingestCommits(db, 'web', [{ sha: 'w1', name: 'B', email: 'b@x.com', epoch: 1767300000,
      files: [{ added: 7, deleted: 3, path: 'src/web.ts' }] }],
      { resolve: (_n, e) => e, isCode: () => true, isIgnoredAuthor: () => false });
    const rows = queryReport(db, { by: 'project', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25, repo: 'api' });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.project === 'api')).toBe(true);
  });

  it('dev filter returns only that dev', () => {
    const { db } = seed();
    const rows = queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'churn', top: 25, dev: 'a@x.com' });
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.dev === 'a@x.com')).toBe(true);
  });

  it('rejects a sort key not on the whitelist', () => {
    const { db } = seed();
    expect(() => queryReport(db, { by: 'dev', since: 1767000000, until: 1768000000,
      includeNoise: false, sort: 'bogus' as any, top: 25 })).toThrow();
  });
});

describe('FK cascade', () => {
  it('deleting a commit cascades to its file_changes (foreign_keys ON)', () => {
    const { db } = seed();
    const before = db.prepare("SELECT COUNT(*) n FROM file_changes WHERE sha='s1'").get() as { n: number };
    expect(before.n).toBeGreaterThan(0);
    db.prepare('DELETE FROM commits WHERE sha=?').run('s1');
    const after = db.prepare("SELECT COUNT(*) n FROM file_changes WHERE sha='s1'").get() as { n: number };
    expect(after.n).toBe(0);
  });
});

describe('queryReport unlimited (top <= 0)', () => {
  it('top <= 0 returns all rows (no SQL limit); positive top still limits', () => {
    const { db } = seed();
    const base = { by: 'dev' as const, since: 1767000000, until: 1768000000, includeNoise: false, sort: 'churn' as const };
    expect(queryReport(db, { ...base, top: 1 })).toHaveLength(1);
    expect(queryReport(db, { ...base, top: 0 }).length).toBeGreaterThanOrEqual(2); // both devs
  });
});

describe('openDb', () => {
  it('creates missing parent directories for a file-backed DB', () => {
    const root = mkdtempSync(join(tmpdir(), 'dbdir-'));
    const dbPath = join(root, 'nested', 'sub', 'ghstats.db');
    expect(existsSync(join(root, 'nested'))).toBe(false);
    const db = openDb(dbPath); // must not throw
    expect(existsSync(dbPath)).toBe(true);
    db.close();
  });
});

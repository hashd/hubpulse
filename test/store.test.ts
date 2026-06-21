import { describe, it, expect } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, upsertRepo, ingestCommits, applyRules, applyAliases, distinctAuthors, queryReport } from '../src/store.js';
import type { CommitRecord } from '../src/types.js';
import { buildExtToLang } from '../src/filetypes.js';
import Database from 'better-sqlite3';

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
    const dbPath = join(root, 'nested', 'sub', 'hubpulse.db');
    expect(existsSync(join(root, 'nested'))).toBe(false);
    const db = openDb(dbPath); // must not throw
    expect(existsSync(dbPath)).toBe(true);
    db.close();
  });
});

describe('queryReport by filetype', () => {
  function seedLang() {
    const db = openDb(':memory:');
    upsertRepo(db, 'api', 'main');
    ingestCommits(db, 'api', [
      { sha: 'c1', name: 'A', email: 'a@x', epoch: 1767205800, files: [
        { added: 100, deleted: 10, path: 'src/a.ts' },
        { added: 20, deleted: 5, path: 'src/b.tsx' },   // folds with .ts -> TypeScript
        { added: 7, deleted: 1, path: 'q.sql' },
        { added: 9, deleted: 0, path: 'main.go' },       // unmapped -> Other
        { added: 4, deleted: 0, path: 'Makefile' },      // ext '' -> Other
      ]},
    ], { resolve: (_n, e) => e, isCode: () => true, isIgnoredAuthor: () => false });
    return db;
  }
  const LANG = buildExtToLang({ TypeScript: ['ts', 'tsx'], SQL: ['sql'] });
  const base = { since: 1767000000, until: 1768000000, includeNoise: false, sort: 'churn' as const, top: 25 };

  it('folds extensions into languages and sums LOC exactly', () => {
    const db = seedLang();
    const rows = queryReport(db, { by: 'filetype', langMap: LANG, ...base });
    const ts = rows.find((r) => r.filetype === 'TypeScript')!;
    expect(ts).toMatchObject({ added: 120, deleted: 15, net: 105, churn: 135 });
    expect(rows.find((r) => r.filetype === 'SQL')!).toMatchObject({ added: 7, deleted: 1 });
  });

  it('buckets unmapped extensions and extensionless files into Other', () => {
    const db = seedLang();
    const rows = queryReport(db, { by: 'filetype', langMap: LANG, ...base });
    const other = rows.find((r) => r.filetype === 'Other')!;
    expect(other).toMatchObject({ added: 13, deleted: 0 }); // main.go (9) + Makefile (4)
  });

  it('returns (dev, filetype) rows when both dims are requested', () => {
    const db = seedLang();
    const rows = queryReport(db, { by: 'dev', dims: ['dev', 'filetype'], langMap: LANG, ...base });
    expect(rows.every((r) => typeof r.dev === 'string' && typeof r.filetype === 'string')).toBe(true);
    expect(rows.some((r) => r.dev === 'a@x' && r.filetype === 'TypeScript')).toBe(true);
  });

  it('throws when a filetype dim is requested without a langMap', () => {
    const db = seedLang();
    expect(() => queryReport(db, { by: 'filetype', ...base })).toThrow(/langMap/);
  });
});

describe('ext column', () => {
  it('fresh DB has the ext column and idx_fc_ext index', () => {
    const db = openDb(':memory:');
    const cols = db.prepare('PRAGMA table_info(file_changes)').all() as { name: string }[];
    expect(cols.some((c) => c.name === 'ext')).toBe(true);
    const idx = db.prepare('PRAGMA index_list(file_changes)').all() as { name: string }[];
    expect(idx.some((i) => i.name === 'idx_fc_ext')).toBe(true);
  });

  it('ingestCommits stores the raw extension per file row', () => {
    const { db } = seed();
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='src/app.ts'").get()).toMatchObject({ ext: 'ts' });
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='README.md'").get()).toMatchObject({ ext: 'md' });
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='logo.png'").get()).toMatchObject({ ext: 'png' });
  });

  it('backfills ext on a pre-migration DB that lacks the column (no re-sync)', () => {
    const root = mkdtempSync(join(tmpdir(), 'extmig-'));
    const dbPath = join(root, 'old.db');
    // seed an OLD-schema DB: file_changes WITHOUT the ext column
    const raw = new Database(dbPath);
    raw.exec(`
      CREATE TABLE repos (name TEXT PRIMARY KEY, default_branch TEXT NOT NULL, last_synced_sha TEXT, last_synced_at TEXT);
      CREATE TABLE commits (sha TEXT PRIMARY KEY, repo TEXT NOT NULL, author_name TEXT NOT NULL, author_email TEXT NOT NULL, canonical_dev TEXT NOT NULL, authored_at INTEGER NOT NULL);
      CREATE TABLE file_changes (sha TEXT NOT NULL, path TEXT NOT NULL, added INTEGER, deleted INTEGER, is_code INTEGER NOT NULL DEFAULT 1);
    `);
    raw.prepare("INSERT INTO repos VALUES ('api','main',NULL,NULL)").run();
    raw.prepare("INSERT INTO commits VALUES ('s1','api','A','a@x','a@x',1767205800)").run();
    const insF = raw.prepare('INSERT INTO file_changes (sha,path,added,deleted,is_code) VALUES (?,?,?,?,?)');
    insF.run('s1', 'src/app.ts', 10, 2, 1);
    insF.run('s1', 'Dockerfile', 3, 0, 1);
    raw.close();

    const db = openDb(dbPath); // runs migrate -> ensureExtColumn -> backfill
    const cols = db.prepare('PRAGMA table_info(file_changes)').all() as { name: string }[];
    expect(cols.some((c) => c.name === 'ext')).toBe(true);
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='src/app.ts'").get()).toMatchObject({ ext: 'ts' });
    expect(db.prepare("SELECT ext FROM file_changes WHERE path='Dockerfile'").get()).toMatchObject({ ext: '' });
    db.close();

    // idempotent: opening again does not throw
    const db2 = openDb(dbPath);
    expect(() => db2.prepare('SELECT ext FROM file_changes').all()).not.toThrow();
    db2.close();
  });
});

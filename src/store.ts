import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CommitRecord, Dimension, GroupBy, ReportQuery, ReportRow } from './types.js';
import { fileExt, langCaseSql } from './filetypes.js';

export function openDb(path: string): Database.Database {
  // better-sqlite3 does NOT create parent dirs; .cache/ won't exist on first run.
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  migrate(db);
  return db;
}

function migrate(db: Database.Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS repos (
      name TEXT PRIMARY KEY,
      default_branch TEXT NOT NULL,
      last_synced_sha TEXT,
      last_synced_at TEXT
    );
    CREATE TABLE IF NOT EXISTS commits (
      sha TEXT PRIMARY KEY,
      repo TEXT NOT NULL REFERENCES repos(name) ON DELETE CASCADE,
      author_name TEXT NOT NULL,
      author_email TEXT NOT NULL,
      canonical_dev TEXT NOT NULL,
      authored_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_commits_authored_at ON commits(authored_at);
    CREATE INDEX IF NOT EXISTS idx_commits_canonical   ON commits(canonical_dev);
    CREATE INDEX IF NOT EXISTS idx_commits_repo        ON commits(repo);
    CREATE TABLE IF NOT EXISTS file_changes (
      sha TEXT NOT NULL REFERENCES commits(sha) ON DELETE CASCADE,
      path TEXT NOT NULL,
      added INTEGER,
      deleted INTEGER,
      is_code INTEGER NOT NULL DEFAULT 1,
      ext TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_fc_sha_is_code ON file_changes(sha, is_code);
    CREATE INDEX IF NOT EXISTS idx_fc_path        ON file_changes(path);
  `);
  ensureExtColumn(db);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_fc_ext ON file_changes(ext);`);
}

/**
 * Add `ext` to an existing DB that predates it, and backfill from path. Fresh DBs
 * already have the column (in CREATE TABLE) so this is a no-op for them. Idempotent.
 */
function ensureExtColumn(db: Database.Database): void {
  const cols = db.prepare('PRAGMA table_info(file_changes)').all() as { name: string }[];
  if (cols.some((c) => c.name === 'ext')) return;
  db.exec("ALTER TABLE file_changes ADD COLUMN ext TEXT NOT NULL DEFAULT ''");
  const paths = db.prepare('SELECT DISTINCT path FROM file_changes').all() as { path: string }[];
  if (paths.length > 0) {
    // one-time backfill can take a moment on a large cache; tell the user, on stderr
    // (stdout carries report tables / CSV and must stay clean)
    console.error('hubpulse: migrating cache (one-time filetype backfill)…');
  }
  const upd = db.prepare('UPDATE file_changes SET ext = ? WHERE path = ?');
  db.transaction(() => {
    for (const { path } of paths) upd.run(fileExt(path), path);
  })();
}

export function upsertRepo(db: Database.Database, name: string, defaultBranch: string): void {
  db.prepare(`INSERT INTO repos (name, default_branch) VALUES (?, ?)
              ON CONFLICT(name) DO UPDATE SET default_branch = excluded.default_branch`).run(name, defaultBranch);
}

export function setSynced(db: Database.Database, name: string, sha: string | null): void {
  db.prepare(`UPDATE repos SET last_synced_sha = ?, last_synced_at = datetime('now') WHERE name = ?`).run(sha, name);
}

export function lastSyncedAt(db: Database.Database, name: string): string | null {
  const r = db.prepare('SELECT last_synced_at FROM repos WHERE name = ?').get(name) as { last_synced_at: string | null } | undefined;
  return r?.last_synced_at ?? null;
}

export function ingestCommits(
  db: Database.Database,
  repo: string,
  commits: CommitRecord[],
  opts: { resolve: (n: string, e: string) => string; isCode: (p: string) => boolean; isIgnoredAuthor: (n: string, e: string) => boolean },
): { commits: number; files: number } {
  const insC = db.prepare(`INSERT OR IGNORE INTO commits
    (sha, repo, author_name, author_email, canonical_dev, authored_at)
    VALUES (@sha, @repo, @name, @email, @dev, @at)`);
  const insF = db.prepare(`INSERT INTO file_changes (sha, path, added, deleted, is_code, ext)
    VALUES (?, ?, ?, ?, ?, ?)`);
  const tx = db.transaction(() => {
    let nc = 0, nf = 0;
    for (const c of commits) {
      if (opts.isIgnoredAuthor(c.name, c.email)) continue;
      const dev = opts.resolve(c.name, c.email);
      const info = insC.run({ sha: c.sha, repo, name: c.name, email: c.email, dev, at: c.epoch });
      if (info.changes === 1) {
        nc++;
        for (const f of c.files) {
          insF.run(c.sha, f.path, f.added, f.deleted, opts.isCode(f.path) ? 1 : 0, fileExt(f.path));
          nf++;
        }
      }
    }
    return { commits: nc, files: nf };
  });
  return tx();
}

export function applyRules(db: Database.Database, isCode: (p: string) => boolean): number {
  const paths = db.prepare('SELECT DISTINCT path FROM file_changes').all() as { path: string }[];
  const upd = db.prepare('UPDATE file_changes SET is_code = ? WHERE path = ?');
  let n = 0;
  db.transaction(() => {
    for (const { path } of paths) n += upd.run(isCode(path) ? 1 : 0, path).changes;
  })();
  return n;
}

export function distinctAuthors(db: Database.Database): { author_name: string; author_email: string }[] {
  return db.prepare('SELECT DISTINCT author_name, author_email FROM commits').all() as { author_name: string; author_email: string }[];
}

export function applyAliases(db: Database.Database, resolve: (n: string, e: string) => string): number {
  const authors = distinctAuthors(db);
  const upd = db.prepare('UPDATE commits SET canonical_dev = ? WHERE author_name = ? AND author_email = ?');
  let n = 0;
  db.transaction(() => {
    for (const a of authors) n += upd.run(resolve(a.author_name, a.author_email), a.author_name, a.author_email).changes;
  })();
  return n;
}

const SORT_COLS: Record<string, string> = { churn: 'churn', net: 'net', added: 'added', deleted: 'deleted', commits: 'commits' };

function byToDims(by: GroupBy): Dimension[] {
  if (by === 'dev-project') return ['dev', 'project'];
  return [by as Dimension]; // 'dev' | 'project' | 'filetype'
}

export function queryReport(db: Database.Database, q: ReportQuery): ReportRow[] {
  const dims = q.dims ?? byToDims(q.by);
  const selectCols: string[] = [];
  const groupCols: string[] = [];
  const params: Record<string, unknown> = { since: q.since, until: q.until };

  for (const d of dims) {
    if (d === 'dev') { selectCols.push('c.canonical_dev AS dev'); groupCols.push('c.canonical_dev'); }
    else if (d === 'project') { selectCols.push('c.repo AS project'); groupCols.push('c.repo'); }
    else { // filetype
      if (!q.langMap) throw new Error('filetype grouping requires a langMap');
      const { sql: caseSql, params: caseParams } = langCaseSql(q.langMap);
      selectCols.push(`${caseSql} AS filetype`);
      groupCols.push('filetype'); // group by the output alias (SQLite allows it; also used for `period`)
      Object.assign(params, caseParams);
    }
  }

  if (q.trend) {
    const fmt = q.trend === 'month' ? '%Y-%m' : '%Y-W%W';
    selectCols.push(`strftime('${fmt}', c.authored_at, 'unixepoch', 'localtime') AS period`);
    groupCols.push('period');
  }

  const where = ['c.authored_at BETWEEN @since AND @until'];
  if (!q.includeNoise) where.push('f.is_code = 1');
  if (q.repo) { where.push('c.repo = @repo'); params.repo = q.repo; }
  if (q.dev) { where.push('c.canonical_dev = @dev'); params.dev = q.dev; }

  const sortCol = SORT_COLS[q.sort];
  if (!sortCol) throw new Error(`invalid sort: ${q.sort}`);

  // trend orders by the primary dimension's alias (dev/project/filetype) + period;
  // otherwise by the chosen metric descending.
  const orderBy = q.trend ? `${dims[0]}, period` : `${sortCol} DESC`;
  // top <= 0 means "no limit" (used per level by the drill-down hierarchy path).
  const limit = q.trend || q.top <= 0 ? -1 : Math.max(1, Math.trunc(q.top));

  const sql = `
    SELECT ${selectCols.join(', ')},
      COUNT(DISTINCT c.sha) AS commits,
      COALESCE(SUM(f.added), 0) AS added,
      COALESCE(SUM(f.deleted), 0) AS deleted,
      COALESCE(SUM(f.added), 0) - COALESCE(SUM(f.deleted), 0) AS net,
      COALESCE(SUM(f.added), 0) + COALESCE(SUM(f.deleted), 0) AS churn
    FROM commits c JOIN file_changes f ON f.sha = c.sha
    WHERE ${where.join(' AND ')}
    GROUP BY ${groupCols.join(', ')}
    ORDER BY ${orderBy}
    LIMIT ${limit}`;
  return db.prepare(sql).all(params) as ReportRow[];
}

import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, ingestCommits } from '../src/store.js';
import { ingestOne, runReport, runHierarchy } from '../src/pipeline.js';
import type { Config, RepoTarget } from '../src/types.js';
import { buildExtToLang } from '../src/filetypes.js';

function makeRemote(): { url: string; branch: string } {
  const dir = mkdtempSync(join(tmpdir(), 'premote-'));
  const sh = (c: string, env?: NodeJS.ProcessEnv) => execSync(c, { cwd: dir, env: { ...process.env, ...env }, stdio: 'pipe' });
  sh('git init -q'); sh('git config user.email kiran.d@bluecopa.com'); sh('git config user.name "Kiran Danduprolu"');
  writeFileSync(join(dir, 'src.ts'), 'a\nb\nc\n');
  writeFileSync(join(dir, 'README.md'), '# docs\nmore\n');
  sh('git add -A'); sh('git commit -q -m c1', { GIT_AUTHOR_DATE: '2026-03-01T00:00:00', GIT_COMMITTER_DATE: '2026-03-01T00:00:00' });
  const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir }).toString().trim();
  return { url: dir, branch };
}

const baseCfg = (cacheRoot: string): Config => ({
  org: 'bluecopa', cacheDir: cacheRoot, db: ':memory:', historyMonths: 6,
  includeArchived: false, includeForks: false, cloneUrlTemplate: '{name}',
  ignoreRepos: [], ignoreAuthors: ['[bot]'], ignoreFiles: ['*.md'], filetypes: {},
});

describe('ingestOne + runReport', () => {
  it('syncs, ingests, and reports code-only LOC', async () => {
    const remote = makeRemote();
    const cfg = baseCfg(mkdtempSync(join(tmpdir(), 'pcache-')));
    const db = openDb(':memory:');
    const target: RepoTarget = { name: 'api', defaultBranch: remote.branch, cloneUrl: remote.url };
    const n = await ingestOne(db, target, cfg, 0);
    expect(n).toBe(1); // one commit ingested

    const { rows } = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000,
      includeNoise: false, sort: 'churn', top: 25 });
    expect(rows).toHaveLength(1);
    // src.ts = +3 ; README.md excluded
    // NOTE (KNOWN PLAN BUG correction): there is no aliases.yaml and kiran.d@bluecopa.com is
    // not a noreply address, so makeResolver's raw-email fallback (Task 3, locked) yields the
    // raw email as the canonical dev — not the display name. Original brief asserted
    // 'Kiran Danduprolu'; corrected to the raw email.
    expect(rows[0]).toMatchObject({ dev: 'kiran.d@bluecopa.com', added: 3, deleted: 0, net: 3, churn: 3, commits: 1 });
  });
});

describe('ingestOne --force purges newly-ignored authors', () => {
  it('removes bot commits on a forced re-ingest', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'fremote-'));
    const sh = (c: string) => execSync(c, { cwd: dir, stdio: 'pipe' });
    sh('git init -q');
    sh('git config user.email a@x.com'); sh('git config user.name "Human"');
    writeFileSync(join(dir, 'a.ts'), 'x\n'); sh('git add -A'); sh('git commit -q -m human');
    sh('git config user.email bot@x'); sh('git config user.name "dependabot[bot]"');
    writeFileSync(join(dir, 'b.ts'), 'y\n'); sh('git add -A'); sh('git commit -q -m bot');
    const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir }).toString().trim();

    const cfg = baseCfg(mkdtempSync(join(tmpdir(), 'fcache-')));
    cfg.ignoreAuthors = []; // first pass: keep bots
    const db = openDb(':memory:');
    const target: RepoTarget = { name: 'r', defaultBranch: branch, cloneUrl: dir };

    await ingestOne(db, target, cfg, 0);
    expect((db.prepare('SELECT COUNT(*) n FROM commits').get() as { n: number }).n).toBe(2);

    cfg.ignoreAuthors = ['[bot]']; // now ignore bots; force purges + re-ingests
    await ingestOne(db, target, cfg, 0, { force: true });
    expect((db.prepare('SELECT COUNT(*) n FROM commits').get() as { n: number }).n).toBe(1);
  });
});

describe('runHierarchy', () => {
  it('returns one row-set per prefix level, finest carrying all dims', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO repos (name, default_branch) VALUES ('api','main')").run();
    ingestCommits(db, 'api', [
      { sha: 'c1', name: 'A', email: 'a@x', epoch: 1767205800, files: [
        { added: 100, deleted: 10, path: 'src/a.ts' },
        { added: 7, deleted: 1, path: 'q.sql' },
      ]},
    ], { resolve: (_n, e) => e, isCode: () => true, isIgnoredAuthor: () => false });

    const langMap = buildExtToLang({ TypeScript: ['ts'], SQL: ['sql'] });
    const dims = ['dev', 'project', 'filetype'] as const;
    const rowsPerLevel = runHierarchy(db,
      { since: 1767000000, until: 1768000000, includeNoise: false, sort: 'churn' },
      [...dims], langMap);

    expect(rowsPerLevel).toHaveLength(3);
    expect(rowsPerLevel[0][0]).toMatchObject({ dev: 'a@x' });          // level 1: dev only
    expect(rowsPerLevel[1][0]).toMatchObject({ dev: 'a@x', project: 'api' }); // level 2: dev+project
    const finest = rowsPerLevel[2];
    expect(finest.some((r) => r.filetype === 'TypeScript')).toBe(true); // level 3 has filetype
    expect(finest.some((r) => r.filetype === 'SQL')).toBe(true);
  });
});

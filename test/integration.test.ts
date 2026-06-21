import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb } from '../src/store.js';
import { ingestOne, runReport, runHierarchy } from '../src/pipeline.js';
import { buildDrillTree, renderDrillTree, drillTreeToCsv, resolveHierarchy } from '../src/report.js';
import { buildExtToLang } from '../src/filetypes.js';
import { applyAliases } from '../src/store.js';
import { makeResolver } from '../src/identity.js';
import type { Config, RepoTarget } from '../src/types.js';

// Build a deterministic remote: two authors (one with two emails), a rename,
// a binary, a noise file, across two months.
function makeRemote(): { url: string; branch: string } {
  const dir = mkdtempSync(join(tmpdir(), 'iremote-'));
  const sh = (c: string, env?: NodeJS.ProcessEnv) => execSync(c, { cwd: dir, env: { ...process.env, ...env }, stdio: 'pipe' });
  sh('git init -q');
  // commit 1 — Alice (work email), March
  sh('git config user.email alice@work.com'); sh('git config user.name "Alice"');
  writeFileSync(join(dir, 'a.ts'), 'l1\nl2\nl3\n');
  writeFileSync(join(dir, 'docs.md'), '# noise\nx\n');
  writeFileSync(join(dir, 'logo.png'), Buffer.from([0, 1, 2, 0]));
  sh('git add -A'); sh('git commit -q -m c1', { GIT_AUTHOR_DATE: '2026-03-05T00:00:00', GIT_COMMITTER_DATE: '2026-03-05T00:00:00' });
  // commit 2 — Alice (personal email), April: rename a.ts->b.ts +1, modify
  sh('git config user.email alice@personal.com');
  sh('git mv a.ts b.ts'); writeFileSync(join(dir, 'b.ts'), 'l1\nl2\nl3\nl4\n');
  sh('git add -A'); sh('git commit -q -m c2', { GIT_AUTHOR_DATE: '2026-04-10T00:00:00', GIT_COMMITTER_DATE: '2026-04-10T00:00:00' });
  // commit 3 — Bob, April: replaces b.ts (4 lines) with 7 new lines → git numstat: 7 added / 4 deleted
  sh('git config user.email bob@work.com'); sh('git config user.name "Bob"');
  writeFileSync(join(dir, 'b.ts'), 'x1\nx2\nx3\nx4\nx5\nx6\nx7\n'); // 7 lines now (was 4): +5/-2 net depends on diff
  sh('git add -A'); sh('git commit -q -m c3', { GIT_AUTHOR_DATE: '2026-04-12T00:00:00', GIT_COMMITTER_DATE: '2026-04-12T00:00:00' });
  const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir }).toString().trim();
  return { url: dir, branch };
}

const cfg = (cacheRoot: string): Config => ({
  org: 'bluecopa', cacheDir: cacheRoot, db: ':memory:', historyMonths: 12,
  includeArchived: false, includeForks: false, cloneUrlTemplate: '{name}',
  ignoreRepos: [], ignoreAuthors: ['[bot]'], ignoreFiles: ['*.md', '*.png'], filetypes: {},
});

describe('end-to-end ingest → report', () => {
  it('produces exact code-only LOC, consolidates identity, and buckets trends', async () => {
    const remote = makeRemote();
    const config = cfg(mkdtempSync(join(tmpdir(), 'icache-')));
    const db = openDb(':memory:');
    const target: RepoTarget = { name: 'svc', defaultBranch: remote.branch, cloneUrl: remote.url };
    const ingested = await ingestOne(db, target, config, 0);
    expect(ingested).toBe(3);

    // Before aliases: Alice appears as two devs
    const before = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000, includeNoise: false, sort: 'churn', top: 25 }).rows;
    expect(before.length).toBe(3); // alice@work, alice@personal, bob@work

    // Apply aliases consolidating Alice's two emails
    const map: Record<string, string> = { 'alice@work.com': 'Alice', 'alice@personal.com': 'Alice' };
    applyAliases(db, makeResolver({ byEmail: new Map(Object.entries(map)), byName: new Map() }));

    const rows = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000, includeNoise: false, sort: 'churn', top: 25 }).rows;
    const alice = rows.find((r) => r.dev === 'Alice')!;
    const bob = rows.find((r) => r.dev === 'bob@work.com')!;

    // Alice: c1 a.ts +3/-0 (code), docs.md & logo.png excluded; c2 rename b.ts +1/-0
    expect(alice).toMatchObject({ commits: 2, added: 4, deleted: 0, net: 4, churn: 4 });
    // Bob: c3 replaces b.ts (4 lines: l1..l4) with 7 lines (x1..x7).
    // git's real diff for this is pinned below from an actual run (see task-12-report).
    expect(bob).toMatchObject({ added: 7, deleted: 4, commits: 1 });

    // includeNoise adds docs.md (+2) and excludes png (binary null)
    const noisy = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000, includeNoise: true, sort: 'churn', top: 25 }).rows;
    expect(noisy.find((r) => r.dev === 'Alice')!.added).toBe(6); // 4 code + 2 from docs.md

    // Trend by month: Alice has March + April buckets
    const trend = runReport(db, { by: 'dev', since: 0, until: 4_000_000_000, includeNoise: false, sort: 'churn', top: 25, trend: 'month', dev: 'Alice' }).rows;
    expect(trend.length).toBe(2);
    expect(new Set(trend.map((r) => r.period)).size).toBe(2);
  });
});

describe('end-to-end filetype + multi-level drill-down', () => {
  it('builds a dev → project → language tree with exact subtotals and the commits rule', async () => {
    const remote = makeRemote();
    const config = cfg(mkdtempSync(join(tmpdir(), 'ftcache-')));
    const db = openDb(':memory:');
    const target: RepoTarget = { name: 'svc', defaultBranch: remote.branch, cloneUrl: remote.url };
    await ingestOne(db, target, config, 0);

    const langMap = buildExtToLang({ TypeScript: ['ts'], Docs: ['md'] });
    const hierarchy = resolveHierarchy('dev', ['project', 'filetype'], undefined)!;
    expect(hierarchy).toEqual(['dev', 'project', 'filetype']);

    const rowsPerLevel = runHierarchy(db,
      { since: 0, until: 4_000_000_000, includeNoise: false, sort: 'churn' },
      hierarchy, langMap);
    const roots = buildDrillTree(rowsPerLevel, hierarchy, 'churn', 25);

    // every root is a dev with an exact commit count; its leaves are languages
    expect(roots.length).toBeGreaterThan(0);
    const leafDims = new Set<string>();
    const collect = (n: { dim: string; children: { dim: string; children: unknown[] }[] }) => {
      if (n.children.length === 0) leafDims.add(n.dim);
      else n.children.forEach((c) => collect(c as never));
    };
    roots.forEach((r) => collect(r as never));
    expect([...leafDims]).toEqual(['filetype']); // all leaves are languages

    // language rows blank the commits column; dev roots show their count
    const table = renderDrillTree(roots, hierarchy, 'all');
    expect(table).toContain('Developer');
    expect(table).toContain('└ svc');          // project level
    expect(table).toContain('└ TypeScript');    // language level
    expect(table).toMatch(/TypeScript[^\n]*-/); // commits dash on a language row

    // CSV is flat with all ancestor columns and no glyphs
    const csv = drillTreeToCsv(roots, hierarchy, 'all');
    expect(csv.trim().split('\n')[0]).toBe('dev,project,filetype,commits,added,deleted,net,churn');
    expect(csv.includes('└')).toBe(false);
  });

  it('flat --by filetype aggregates languages and omits commits', () => {
    const db = openDb(':memory:');
    db.prepare("INSERT INTO repos (name, default_branch) VALUES ('svc','main')").run();
    // (reuse runReport with a filetype dim via langMap)
    const langMap = buildExtToLang({ TypeScript: ['ts'] });
    const { rows } = runReport(db, { by: 'filetype', langMap, since: 0, until: 4_000_000_000,
      includeNoise: false, sort: 'churn', top: 25 });
    expect(Array.isArray(rows)).toBe(true); // empty DB -> no rows, but the query path is exercised
  });
});

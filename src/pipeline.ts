import type Database from 'better-sqlite3';
import { join } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import type { Config, RepoTarget, ReportQuery, ReportRow } from './types.js';
import { discover } from './discovery.js';
import { syncRepo, repoCacheDir, remoteRef } from './sync.js';
import { runGitLog } from './gitLog.js';
import { makeIsCode, makeIsIgnoredAuthor } from './filters.js';
import { loadAliasMap, makeResolver, bootstrapAliasesYaml } from './identity.js';
import {
  openDb, upsertRepo, setSynced, ingestCommits, applyRules, applyAliases,
  distinctAuthors, queryReport,
} from './store.js';

function monthsAgoEpoch(months: number, nowEpoch: number): number {
  return nowEpoch - Math.round(months * 30.44 * 86400);
}

export async function ingestOne(
  db: Database.Database,
  target: RepoTarget,
  config: Config,
  sinceEpoch: number,
  opts: { force?: boolean } = {},
): Promise<number> {
  const status = await syncRepo(target, config, sinceEpoch);
  if (status === 'failed') throw new Error(`sync failed for ${target.name}`);
  upsertRepo(db, target.name, target.defaultBranch);
  if (opts.force) {
    // purge in-window commits so newly-ignored authors/files are re-evaluated from scratch
    // (FK ON DELETE CASCADE removes their file_changes rows too)
    db.prepare('DELETE FROM commits WHERE repo = ? AND authored_at >= ?').run(target.name, sinceEpoch);
  }
  const commits = await runGitLog(repoCacheDir(config, target.name), remoteRef(target), sinceEpoch);
  const aliasPath = join(process.cwd(), 'aliases.yaml');
  const resolve = makeResolver(loadAliasMap(aliasPath));
  const res = ingestCommits(db, target.name, commits, {
    resolve,
    isCode: makeIsCode(config.ignoreFiles),
    isIgnoredAuthor: makeIsIgnoredAuthor(config.ignoreAuthors),
  });
  setSynced(db, target.name, commits[0]?.sha ?? null);
  return res.commits;
}

export async function refresh(
  config: Config,
  nowEpoch: number,
  opts: { repos?: string[]; sinceEpoch?: number; force?: boolean } = {},
): Promise<{ repos: number; commits: number; failures: string[] }> {
  const sinceEpoch = opts.sinceEpoch ?? monthsAgoEpoch(config.historyMonths, nowEpoch);
  mkdirSync(config.cacheDir, { recursive: true }); // clones live here
  let targets = await discover(config);
  if (opts.repos?.length) targets = targets.filter((t) => opts.repos!.includes(t.name));
  const db = openDb(config.db);
  let commits = 0;
  const failures: string[] = [];
  for (const t of targets) {
    try {
      commits += await ingestOne(db, t, config, sinceEpoch, { force: opts.force });
    } catch (err) {
      failures.push(`${t.name}: ${(err as Error).message}`);
    }
  }
  return { repos: targets.length, commits, failures };
}

export function runReport(db: Database.Database, q: ReportQuery): { rows: ReportRow[] } {
  return { rows: queryReport(db, q) };
}

export function bootstrapAliasesFile(db: Database.Database, cwd: string): string {
  const path = join(cwd, 'aliases.yaml');
  const yaml = bootstrapAliasesYaml(distinctAuthors(db), path);
  writeFileSync(path, yaml, 'utf8');
  return path;
}

export function applyAliasesFromFile(db: Database.Database, cwd: string): number {
  const resolve = makeResolver(loadAliasMap(join(cwd, 'aliases.yaml')));
  return applyAliases(db, resolve);
}

export function applyRulesFromConfig(db: Database.Database, config: Config): number {
  return applyRules(db, makeIsCode(config.ignoreFiles));
}

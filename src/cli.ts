#!/usr/bin/env node
import { Command, Option } from 'commander';
import pc from 'picocolors';
import { writeFileSync } from 'node:fs';
import { loadConfig } from './config.js';
import { resolveOwner } from './org.js';
import { openDb, lastSyncedAt } from './store.js';
import { resolveRange, dayStartEpoch } from './periods.js';
import { discover } from './discovery.js';
import {
  refresh, runReport, runHierarchy, bootstrapAliasesFile, applyAliasesFromFile, applyRulesFromConfig,
} from './pipeline.js';
import {
  renderTable, toCsv, resolveHierarchy, buildDrillTree, renderDrillTree, drillTreeToCsv,
} from './report.js';
import { buildExtToLang } from './filetypes.js';
import type { GroupBy, Metric, SortKey, Bucket, Dimension } from './types.js';

const nowEpoch = () => Math.floor(Date.now() / 1000);
const program = new Command();
program.name('hubpulse').description('Developer LOC throughput across any GitHub org or user');

program.command('refresh')
  .description('discover → sync → ingest (incremental)')
  .option('--org <name>', 'GitHub org or user (overrides config.org)')
  .option('--repos <names>', 'comma-separated repo names to limit to')
  .option('--since <date>', 'YYYY-MM-DD; override config historyMonths window')
  .option('--force', 'purge & re-ingest in-window commits (apply newly-ignored authors/repos)', false)
  .action(async (opts) => {
    const config = loadConfig(process.cwd());
    const owner = await resolveOwner(config, opts.org);
    const cfg = { ...config, org: owner };
    const repos = opts.repos ? String(opts.repos).split(',').map((s: string) => s.trim()) : undefined;
    const sinceEpoch = opts.since ? dayStartEpoch(opts.since) : undefined;
    const res = await refresh(cfg, nowEpoch(), { repos, sinceEpoch, force: !!opts.force });
    console.log(pc.green(`Refreshed ${res.repos} repos, ingested ${res.commits} new commits.`));
    if (res.failures.length) {
      console.log(pc.yellow(`${res.failures.length} repo(s) had issues:`));
      for (const f of res.failures) console.log(pc.dim('  - ' + f));
    }
  });

program.command('report')
  .description('LOC throughput report')
  .addOption(new Option('--period <p>', 'time range preset').choices(['last-week', 'last-month', 'last-3-months']))
  .option('--since <date>', 'YYYY-MM-DD')
  .option('--until <date>', 'YYYY-MM-DD')
  .addOption(new Option('--by <dim>', 'grouping dimension').choices(['dev', 'project', 'filetype', 'dev-project']).default('dev'))
  .option('--drilldown <chain>', 'comma-separated dims to nest under --by (e.g. project,filetype)')
  .addOption(new Option('--metric <m>', 'throughput metric').choices(['all', 'net', 'churn', 'added', 'deleted']).default('all'))
  .addOption(new Option('--sort <s>', 'sort column').choices(['churn', 'net', 'added', 'deleted', 'commits']).default('churn'))
  .option('--top <n>', 'limit rows', '25')
  .option('--repo <name>', 'filter to one repo')
  .option('--dev <name>', 'filter to one developer')
  .addOption(new Option('--trend <bucket>', 'bucket the range over time').choices(['week', 'month']))
  .option('--include-noise', 'include ignored files', false)
  .option('--csv <path>', 'also write CSV to this path')
  .action((opts) => {
    const config = loadConfig(process.cwd());
    const range = resolveRange({ period: opts.period, since: opts.since, until: opts.until }, nowEpoch());
    const db = openDb(config.db);
    const by = opts.by as GroupBy;
    const metric = opts.metric as Metric;
    const trend = opts.trend as Bucket | undefined;
    const sort = opts.sort as SortKey;
    const top = parseInt(opts.top, 10);
    const noData = () => console.log(pc.dim('No data for that range. Run `hubpulse refresh` first.'));
    const noiseNote = () => { if (!opts.includeNoise) console.log(pc.dim('(noise files excluded)')); };

    // Drill-down: validate the chain, build the tree from one query per level.
    const drilldownChain = opts.drilldown
      ? (String(opts.drilldown).split(',').map((s) => s.trim()).filter(Boolean) as Dimension[])
      : undefined;
    const hierarchy = resolveHierarchy(by, drilldownChain, trend);
    if (hierarchy) {
      const langMap = hierarchy.includes('filetype')
        ? buildExtToLang(config.filetypes)
        : new Map<string, string>();
      const rowsPerLevel = runHierarchy(db, {
        since: range.since, until: range.until, includeNoise: !!opts.includeNoise,
        repo: opts.repo, dev: opts.dev, sort,
      }, hierarchy, langMap);
      if (rowsPerLevel[0].length === 0) { noData(); return; }
      const roots = buildDrillTree(rowsPerLevel, hierarchy, sort, top);
      console.log(renderDrillTree(roots, hierarchy, metric));
      noiseNote();
      if (opts.csv) {
        writeFileSync(opts.csv, drillTreeToCsv(roots, hierarchy, metric), 'utf8');
        console.log(pc.dim(`CSV written to ${opts.csv}`));
      }
      return;
    }

    const flatLangMap = by === 'filetype' ? buildExtToLang(config.filetypes) : undefined;
    const { rows } = runReport(db, {
      by, since: range.since, until: range.until,
      includeNoise: !!opts.includeNoise, repo: opts.repo, dev: opts.dev,
      sort, top, trend, langMap: flatLangMap,
    });
    if (rows.length === 0) { noData(); return; }
    console.log(renderTable(rows, by, metric, trend));
    noiseNote();
    if (opts.csv) { writeFileSync(opts.csv, toCsv(rows, by, metric, trend), 'utf8'); console.log(pc.dim(`CSV written to ${opts.csv}`)); }
  });

const aliases = program.command('aliases').description('manage developer identity aliases');
aliases.command('bootstrap')
  .description('generate/update aliases.yaml from observed authors')
  .action(() => {
    const config = loadConfig(process.cwd());
    const db = openDb(config.db);
    const path = bootstrapAliasesFile(db, process.cwd());
    console.log(pc.green(`Wrote ${path}. Edit it, then run \`hubpulse aliases apply\`.`));
  });
aliases.command('apply')
  .description('re-resolve canonical developer in-DB after editing aliases.yaml')
  .action(() => {
    const config = loadConfig(process.cwd());
    const db = openDb(config.db);
    const n = applyAliasesFromFile(db, process.cwd());
    console.log(pc.green(`Re-resolved identities for ${n} distinct author record(s).`));
  });

const rules = program.command('rules').description('manage file ignore rules');
rules.command('apply')
  .description('re-tag is_code in-DB after editing ignoreFiles')
  .action(() => {
    const config = loadConfig(process.cwd());
    const db = openDb(config.db);
    const n = applyRulesFromConfig(db, config);
    console.log(pc.green(`Re-tagged ${n} distinct path(s).`));
  });

program.command('repos')
  .description('list discovered repos (included) and last-synced status')
  .option('--org <name>', 'GitHub org or user (overrides config.org)')
  .action(async (opts) => {
    const config = loadConfig(process.cwd());
    const owner = await resolveOwner(config, opts.org);
    const targets = await discover({ ...config, org: owner });
    const db = openDb(config.db);
    for (const t of targets) {
      const synced = lastSyncedAt(db, t.name);
      console.log(`${pc.cyan(t.name.padEnd(28))} ${t.defaultBranch.padEnd(10)} ${synced ? pc.dim('synced ' + synced) : pc.yellow('not synced')}`);
    }
    console.log(pc.dim(`\n${targets.length} repos included (forks/archived/ignored excluded per config).`));
  });

program.parseAsync(process.argv).catch((err) => {
  console.error(pc.red((err as Error).message));
  process.exit(1);
});

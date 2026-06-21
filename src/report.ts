import Table from 'cli-table3';
import pc from 'picocolors';
import type { ReportRow, GroupBy, Metric, Bucket, SortKey } from './types.js';

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

export function formatNet(n: number): string {
  return (n >= 0 ? '+' : '') + n.toLocaleString('en-US');
}

interface Col { key: string; header: string }

const LOC_COLS: Record<string, Col> = {
  added: { key: 'added', header: 'Added' },
  deleted: { key: 'deleted', header: 'Deleted' },
  net: { key: 'net', header: 'Net' },
  churn: { key: 'churn', header: 'Churn' },
};

export function columnsFor(by: GroupBy, metric: Metric, trend?: Bucket): Col[] {
  const cols: Col[] = [];
  if (by === 'dev' || by === 'dev-project') cols.push({ key: 'dev', header: 'Developer' });
  if (by === 'project' || by === 'dev-project') cols.push({ key: 'project', header: 'Project' });
  if (trend) cols.push({ key: 'period', header: 'Period' });
  cols.push({ key: 'commits', header: 'Commits' });
  if (metric === 'all') cols.push(LOC_COLS.added, LOC_COLS.deleted, LOC_COLS.net, LOC_COLS.churn);
  else cols.push(LOC_COLS[metric]);
  return cols;
}

function cellValue(row: ReportRow, key: string): string {
  if (key === 'net') return formatNet(row.net);
  if (key === 'added' || key === 'deleted' || key === 'churn' || key === 'commits') {
    return formatNumber(row[key]);
  }
  return String(row[key as keyof ReportRow] ?? '');
}

export function renderTable(rows: ReportRow[], by: GroupBy, metric: Metric, trend?: Bucket): string {
  const cols = columnsFor(by, metric, trend);
  const numeric = new Set(['commits', 'added', 'deleted', 'net', 'churn']);
  const table = new Table({
    head: cols.map((c) => pc.bold(c.header)),
    colAligns: cols.map((c) => (numeric.has(c.key) ? 'right' : 'left')),
    style: { head: [], border: [] },
  });
  for (const row of rows) table.push(cols.map((c) => cellValue(row, c.key)));
  return table.toString();
}

function csvField(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

export function toCsv(rows: ReportRow[], by: GroupBy, metric: Metric, trend?: Bucket): string {
  const cols = columnsFor(by, metric, trend);
  const header = cols.map((c) => c.key).join(',');
  const lines = rows.map((row) =>
    cols.map((c) => csvField(String(row[c.key as keyof ReportRow] ?? ''))).join(','),
  );
  return [header, ...lines].join('\n') + '\n';
}

// ── Drill-down: primary dimension grouped, secondary nested beneath ──────────

export type DrilldownDim = 'dev' | 'project';

export interface DrilldownGroup {
  subtotal: ReportRow; // the primary's aggregated totals
  children: ReportRow[]; // its secondary rows, ordered by sort
}

/**
 * Validate `--drilldown` against `--by`/`--trend`. Returns the primary dimension
 * to group by, or null when no drill-down was requested. Throws on invalid combos.
 */
export function resolveDrilldownPrimary(
  by: GroupBy,
  drilldown: DrilldownDim | undefined,
  trend: Bucket | undefined,
): DrilldownDim | null {
  if (!drilldown) return null;
  if (trend) throw new Error('--drilldown cannot be combined with --trend');
  if (by === 'dev-project') throw new Error('--drilldown requires --by dev or --by project (not dev-project)');
  if (by === drilldown) throw new Error(`--drilldown must differ from --by (got --by ${by} --drilldown ${drilldown})`);
  return by; // by is 'dev' or 'project' and differs from drilldown
}

function sumBy(rows: ReportRow[], key: 'commits' | 'added' | 'deleted'): number {
  let s = 0;
  for (const r of rows) s += r[key];
  return s;
}

/**
 * Group flat (dev×project) rows by the primary dimension. Each group carries a
 * subtotal (sum of its children — exact, since every commit maps to one repo) and
 * its children ordered by `sort` desc. Groups are ordered by subtotal[sort] desc,
 * then limited to `top` primary groups (top <= 0 = all). Children are never limited.
 */
export function groupDrilldown(
  rows: ReportRow[],
  primary: DrilldownDim,
  sort: SortKey,
  top: number,
): DrilldownGroup[] {
  const byKey = new Map<string, ReportRow[]>();
  for (const r of rows) {
    const key = String(r[primary] ?? '');
    const arr = byKey.get(key);
    if (arr) arr.push(r);
    else byKey.set(key, [r]);
  }
  const groups: DrilldownGroup[] = [];
  for (const [key, children] of byKey) {
    const added = sumBy(children, 'added');
    const deleted = sumBy(children, 'deleted');
    const subtotal: ReportRow = {
      commits: sumBy(children, 'commits'),
      added,
      deleted,
      net: added - deleted,
      churn: added + deleted,
    };
    subtotal[primary] = key;
    children.sort((a, b) => b[sort] - a[sort]);
    groups.push({ subtotal, children });
  }
  groups.sort((a, b) => b.subtotal[sort] - a.subtotal[sort]);
  return top > 0 ? groups.slice(0, Math.trunc(top)) : groups;
}

/** Render drill-down groups as one table: a subtotal row per primary, secondary children indented. */
export function renderDrilldownTable(groups: DrilldownGroup[], primary: DrilldownDim, metric: Metric): string {
  const cols = columnsFor(primary, metric);
  const numeric = new Set(['commits', 'added', 'deleted', 'net', 'churn']);
  const secondary: DrilldownDim = primary === 'dev' ? 'project' : 'dev';
  const table = new Table({
    head: cols.map((c) => pc.bold(c.header)),
    colAligns: cols.map((c) => (numeric.has(c.key) ? 'right' : 'left')),
    style: { head: [], border: [] },
  });
  for (const g of groups) {
    table.push(cols.map((c) => (c.key === primary ? String(g.subtotal[primary] ?? '') : cellValue(g.subtotal, c.key))));
    for (const child of g.children) {
      table.push(cols.map((c) => (c.key === primary ? '  └ ' + String(child[secondary] ?? '') : cellValue(child, c.key))));
    }
  }
  return table.toString();
}

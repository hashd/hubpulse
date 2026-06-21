import Table from 'cli-table3';
import pc from 'picocolors';
import type { ReportRow, GroupBy, Dimension, Metric, Bucket, SortKey } from './types.js';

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
  if (by === 'filetype') cols.push({ key: 'filetype', header: 'Language' });
  if (trend) cols.push({ key: 'period', header: 'Period' });
  if (by !== 'filetype') cols.push({ key: 'commits', header: 'Commits' }); // omit for all-language flat report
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

// ── General N-level drill-down: ordered hierarchy → tree → table/CSV ─────────

const DIM_HEADER: Record<Dimension, string> = { dev: 'Developer', project: 'Project', filetype: 'Language' };
const ALL_DIMS: Dimension[] = ['dev', 'project', 'filetype'];

/**
 * Validate `--by` + the `--drilldown` chain (+ `--trend`). Returns the ordered
 * hierarchy [by, ...chain], or null when no chain was given. Throws on invalid combos.
 */
export function resolveHierarchy(
  by: GroupBy,
  drilldownChain: Dimension[] | undefined,
  trend: Bucket | undefined,
): Dimension[] | null {
  if (!drilldownChain || drilldownChain.length === 0) return null;
  if (trend) throw new Error('--drilldown cannot be combined with --trend');
  if (by === 'dev-project') throw new Error('--drilldown requires --by dev, project, or filetype (not dev-project)');
  for (const d of drilldownChain) {
    if (!ALL_DIMS.includes(d)) throw new Error(`--drilldown dims must be one of: dev, project, filetype (got "${d}")`);
  }
  const all: Dimension[] = [by as Dimension, ...drilldownChain];
  const seen = new Set<string>();
  for (const d of all) {
    if (seen.has(d)) throw new Error('--drilldown dims must be distinct from --by and each other');
    seen.add(d);
  }
  return all;
}

export interface DrillNode {
  dim: Dimension;
  key: string;
  row: ReportRow;
  children: DrillNode[];
}

/**
 * Assemble per-level query results (coarsest..finest) into a tree. Each node's
 * metrics come straight from its level's row — nothing is summed — so subtotals
 * are exact at every level. `top` caps level-1 nodes only; deeper levels keep all.
 */
export function buildDrillTree(
  rowsPerLevel: ReportRow[][],
  dims: Dimension[],
  sort: SortKey,
  top: number,
): DrillNode[] {
  type BuildNode = DrillNode & { index: Map<string, BuildNode> };
  const cmp = (a: DrillNode, b: DrillNode): number => b.row[sort] - a.row[sort] || a.key.localeCompare(b.key);
  const make = (dim: Dimension, row: ReportRow): BuildNode =>
    ({ dim, key: String(row[dim] ?? ''), row, children: [], index: new Map() });

  let roots = (rowsPerLevel[0] ?? []).map((row) => make(dims[0], row));
  roots.sort(cmp);
  if (top > 0) roots = roots.slice(0, Math.trunc(top));
  const rootIndex = new Map<string, BuildNode>();
  for (const r of roots) rootIndex.set(r.key, r);

  for (let k = 1; k < dims.length; k++) {
    for (const row of rowsPerLevel[k] ?? []) {
      // walk down from the matching root through each prefix dim value, via child-index Maps
      // (NOT a string-joined key path: a canonical_dev may be a name containing spaces)
      let node: BuildNode | undefined = rootIndex.get(String(row[dims[0]] ?? ''));
      for (let j = 1; j < k && node; j++) node = node.index.get(String(row[dims[j]] ?? ''));
      if (!node) continue; // ancestor pruned by top-N
      const child = make(dims[k], row);
      node.children.push(child);
      node.index.set(child.key, child);
    }
  }

  const sortChildren = (nodes: BuildNode[]): void => {
    for (const n of nodes) {
      n.children.sort(cmp);
      sortChildren(n.children as BuildNode[]);
    }
  };
  sortChildren(roots);
  return roots;
}

/** Render the tree as one nested cli-table3 table. */
export function renderDrillTree(roots: DrillNode[], dims: Dimension[], metric: Metric): string {
  const hasCommits = dims.includes('dev') || dims.includes('project');
  const metricCols: Col[] = metric === 'all'
    ? [LOC_COLS.added, LOC_COLS.deleted, LOC_COLS.net, LOC_COLS.churn]
    : [LOC_COLS[metric]];
  const cols: Col[] = [{ key: '__label__', header: DIM_HEADER[dims[0]] }];
  if (hasCommits) cols.push({ key: 'commits', header: 'Commits' });
  cols.push(...metricCols);

  const numeric = new Set(['commits', 'added', 'deleted', 'net', 'churn']);
  const table = new Table({
    head: cols.map((c) => pc.bold(c.header)),
    colAligns: cols.map((c) => (numeric.has(c.key) ? 'right' : 'left')),
    style: { head: [], border: [] },
  });

  const walk = (node: DrillNode, depth: number): void => {
    const cells = cols.map((c) => {
      if (c.key === '__label__') return depth === 0 ? node.key : '  '.repeat(depth) + '└ ' + node.key;
      if (c.key === 'commits') return node.dim === 'filetype' ? '-' : formatNumber(node.row.commits);
      return cellValue(node.row, c.key);
    });
    table.push(cells);
    for (const child of node.children) walk(child, depth + 1);
  };
  for (const root of roots) walk(root, 0);
  return table.toString();
}

/** Flatten the tree to leaf rows for CSV: every ancestor key column + metrics. */
export function drillTreeToCsv(roots: DrillNode[], dims: Dimension[], metric: Metric): string {
  const hasCommits = dims.includes('dev') || dims.includes('project');
  const metricKeys: string[] = metric === 'all' ? ['added', 'deleted', 'net', 'churn'] : [metric];
  const headerCols = [...dims, ...(hasCommits ? ['commits'] : []), ...metricKeys];
  const lines: string[] = [headerCols.join(',')];

  const walk = (node: DrillNode, ancestors: Record<string, string>): void => {
    const acc = { ...ancestors, [node.dim]: node.key };
    if (node.children.length === 0) {
      const cells: string[] = dims.map((d) => csvField(acc[d] ?? ''));
      if (hasCommits) cells.push(node.dim === 'filetype' ? '' : String(node.row.commits));
      for (const k of metricKeys) cells.push(String(node.row[k as keyof ReportRow] ?? ''));
      lines.push(cells.join(','));
    } else {
      for (const child of node.children) walk(child, acc);
    }
  };
  for (const root of roots) walk(root, {});
  return lines.join('\n') + '\n';
}

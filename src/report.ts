import Table from 'cli-table3';
import pc from 'picocolors';
import type { ReportRow, GroupBy, Metric, Bucket } from './types.js';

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

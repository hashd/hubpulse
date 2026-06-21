import { describe, it, expect } from 'vitest';
import { formatNumber, formatNet, columnsFor, renderTable, toCsv } from '../src/report.js';
import type { ReportRow } from '../src/types.js';

const ROWS: ReportRow[] = [
  { dev: 'Alice', commits: 42, added: 3120, deleted: 1840, net: 1280, churn: 4960 },
  { dev: 'Bob', commits: 31, added: 2005, deleted: 420, net: 1585, churn: 2425 },
];

describe('formatting', () => {
  it('adds thousands separators', () => expect(formatNumber(3120)).toBe('3,120'));
  it('signs net values', () => {
    expect(formatNet(1280)).toBe('+1,280');
    expect(formatNet(-40)).toBe('-40');
  });
  it('signs zero as +0', () => expect(formatNet(0)).toBe('+0'));
});

describe('columnsFor', () => {
  it('all-metric by dev shows the four LOC columns + commits', () => {
    const cols = columnsFor('dev', 'all').map((c) => c.key);
    expect(cols).toEqual(['dev', 'commits', 'added', 'deleted', 'net', 'churn']);
  });
  it('single-metric shows only that column', () => {
    expect(columnsFor('dev', 'churn').map((c) => c.key)).toEqual(['dev', 'commits', 'churn']);
  });
  it('dev-project trend adds project and period columns', () => {
    expect(columnsFor('dev-project', 'all', 'month').map((c) => c.key))
      .toEqual(['dev', 'project', 'period', 'commits', 'added', 'deleted', 'net', 'churn']);
  });
});

describe('renderTable', () => {
  it('renders headers and values', () => {
    const out = renderTable(ROWS, 'dev', 'all');
    expect(out).toContain('Developer');
    expect(out).toContain('Alice');
    expect(out).toContain('3,120');
    expect(out).toContain('+1,280');
  });

  it('renders a second row with its formatted churn', () => {
    const out = renderTable(ROWS, 'dev', 'churn');
    expect(out).toContain('Bob');
    expect(out).toContain('2,425'); // Bob's churn, thousands-separated
  });
});

describe('toCsv', () => {
  it('emits a header and raw numeric rows', () => {
    const csv = toCsv(ROWS, 'dev', 'all');
    const lines = csv.trim().split('\n');
    expect(lines[0]).toBe('dev,commits,added,deleted,net,churn');
    expect(lines[1]).toBe('Alice,42,3120,1840,1280,4960');
  });
  it('quotes fields containing commas', () => {
    const csv = toCsv([{ dev: 'Last, First', commits: 1, added: 1, deleted: 0, net: 1, churn: 1 }], 'dev', 'all');
    expect(csv).toContain('"Last, First"');
  });
});

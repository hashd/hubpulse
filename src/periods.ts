const DAY = 86400;

export function presetRange(
  preset: 'last-week' | 'last-month' | 'last-3-months',
  nowEpoch: number,
): { since: number; until: number } {
  const map: Record<string, number> = { 'last-week': 7, 'last-month': 30, 'last-3-months': 90 };
  const days = map[preset];
  if (days === undefined) throw new Error(`unknown period: ${preset}`);
  return { since: nowEpoch - days * DAY, until: nowEpoch };
}

export function dayStartEpoch(dateStr: string): number {
  const d = new Date(`${dateStr}T00:00:00`); // local time
  if (Number.isNaN(d.getTime())) throw new Error(`invalid date: ${dateStr}`);
  return Math.floor(d.getTime() / 1000);
}

export function dayEndEpoch(dateStr: string): number {
  return dayStartEpoch(dateStr) + DAY - 1;
}

export function resolveRange(
  opts: { period?: string; since?: string; until?: string },
  nowEpoch: number,
): { since: number; until: number } {
  if (opts.period) return presetRange(opts.period as 'last-week' | 'last-month' | 'last-3-months', nowEpoch);
  if (opts.since) {
    return { since: dayStartEpoch(opts.since), until: opts.until ? dayEndEpoch(opts.until) : nowEpoch };
  }
  throw new Error('must supply --period or --since');
}

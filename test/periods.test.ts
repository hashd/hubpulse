import { describe, it, expect } from 'vitest';
import { presetRange, dayStartEpoch, dayEndEpoch, resolveRange } from '../src/periods.js';

const NOW = 1_780_000_000; // fixed reference epoch

describe('presetRange', () => {
  it('last-week is 7 days back', () => {
    expect(presetRange('last-week', NOW)).toEqual({ since: NOW - 7 * 86400, until: NOW });
  });
  it('last-month is 30 days, last-3-months is 90 days', () => {
    expect(presetRange('last-month', NOW).since).toBe(NOW - 30 * 86400);
    expect(presetRange('last-3-months', NOW).since).toBe(NOW - 90 * 86400);
  });
  it('throws on unknown preset', () => {
    expect(() => presetRange('last-year' as any, NOW)).toThrow();
  });
});

describe('day boundaries', () => {
  it('dayEnd is dayStart + 86399', () => {
    expect(dayEndEpoch('2026-01-15') - dayStartEpoch('2026-01-15')).toBe(86399);
  });
});

describe('resolveRange', () => {
  it('uses preset when given', () => {
    expect(resolveRange({ period: 'last-week' }, NOW)).toEqual({ since: NOW - 7 * 86400, until: NOW });
  });
  it('uses custom since/until when given', () => {
    const r = resolveRange({ since: '2026-01-01', until: '2026-01-31' }, NOW);
    expect(r.since).toBe(dayStartEpoch('2026-01-01'));
    expect(r.until).toBe(dayEndEpoch('2026-01-31'));
  });
  it('throws when neither period nor since is given', () => {
    expect(() => resolveRange({}, NOW)).toThrow();
  });
});

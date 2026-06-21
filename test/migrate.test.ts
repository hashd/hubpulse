import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { migrateLegacyArtifacts } from '../src/migrate.js';

const tmp = () => mkdtempSync(join(tmpdir(), 'migrate-'));

describe('migrateLegacyArtifacts', () => {
  it('renames legacy config and rewrites the default db path', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'ghstats.config.yaml'), 'org: acme\ndb: .cache/ghstats.db\nhistoryMonths: 6\n');
    migrateLegacyArtifacts(dir);
    expect(existsSync(join(dir, 'ghstats.config.yaml'))).toBe(false);
    expect(existsSync(join(dir, 'hubpulse.config.yaml'))).toBe(true);
    const obj = parse(readFileSync(join(dir, 'hubpulse.config.yaml'), 'utf8'));
    expect(obj.org).toBe('acme');
    expect(obj.db).toBe('.cache/hubpulse.db');
  });

  it('preserves a custom db path during config migration', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'ghstats.config.yaml'), 'org: acme\ndb: /custom/place.db\n');
    migrateLegacyArtifacts(dir);
    const obj = parse(readFileSync(join(dir, 'hubpulse.config.yaml'), 'utf8'));
    expect(obj.db).toBe('/custom/place.db');
  });

  it('moves the cache db and its WAL sidecars', () => {
    const dir = tmp();
    mkdirSync(join(dir, '.cache'), { recursive: true });
    writeFileSync(join(dir, '.cache/ghstats.db'), 'DB');
    writeFileSync(join(dir, '.cache/ghstats.db-wal'), 'WAL');
    writeFileSync(join(dir, '.cache/ghstats.db-shm'), 'SHM');
    migrateLegacyArtifacts(dir);
    expect(existsSync(join(dir, '.cache/ghstats.db'))).toBe(false);
    expect(readFileSync(join(dir, '.cache/hubpulse.db'), 'utf8')).toBe('DB');
    expect(readFileSync(join(dir, '.cache/hubpulse.db-wal'), 'utf8')).toBe('WAL');
    expect(readFileSync(join(dir, '.cache/hubpulse.db-shm'), 'utf8')).toBe('SHM');
  });

  it('moves the cache db when no sidecars exist', () => {
    const dir = tmp();
    mkdirSync(join(dir, '.cache'), { recursive: true });
    writeFileSync(join(dir, '.cache/ghstats.db'), 'DB');
    migrateLegacyArtifacts(dir);
    expect(readFileSync(join(dir, '.cache/hubpulse.db'), 'utf8')).toBe('DB');
  });

  it('is a no-op when no legacy artifacts exist', () => {
    const dir = tmp();
    migrateLegacyArtifacts(dir);
    expect(existsSync(join(dir, 'hubpulse.config.yaml'))).toBe(false);
    expect(existsSync(join(dir, '.cache/hubpulse.db'))).toBe(false);
  });

  it('leaves legacy files untouched when new ones already exist', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'ghstats.config.yaml'), 'org: old\n');
    writeFileSync(join(dir, 'hubpulse.config.yaml'), 'org: new\n');
    mkdirSync(join(dir, '.cache'), { recursive: true });
    writeFileSync(join(dir, '.cache/ghstats.db'), 'OLD');
    writeFileSync(join(dir, '.cache/hubpulse.db'), 'NEW');
    migrateLegacyArtifacts(dir);
    expect(existsSync(join(dir, 'ghstats.config.yaml'))).toBe(true);
    expect(parse(readFileSync(join(dir, 'hubpulse.config.yaml'), 'utf8')).org).toBe('new');
    expect(readFileSync(join(dir, '.cache/hubpulse.db'), 'utf8')).toBe('NEW');
  });
});

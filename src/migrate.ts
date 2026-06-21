import { existsSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';

// Self-contained so config.ts can call this without a circular import.
const LEGACY_CONFIG = 'ghstats.config.yaml';
const NEW_CONFIG = 'hubpulse.config.yaml';
const LEGACY_DB = '.cache/ghstats.db';
const NEW_DB = '.cache/hubpulse.db';

/** One-time, idempotent rename of pre-hubpulse artifacts. No-op when there is nothing to migrate. */
export function migrateLegacyArtifacts(cwd: string): void {
  migrateConfig(cwd);
  migrateDb(cwd);
}

function migrateConfig(cwd: string): void {
  const dst = join(cwd, NEW_CONFIG);
  const src = join(cwd, LEGACY_CONFIG);
  if (existsSync(dst) || !existsSync(src)) return; // already migrated, or nothing to do
  const obj = (parse(readFileSync(src, 'utf8')) ?? {}) as Record<string, unknown>;
  if (obj.db === LEGACY_DB) obj.db = NEW_DB; // rewrite only the old default; keep custom paths
  writeFileSync(dst, stringify(obj), 'utf8');
  rmSync(src);
  console.error(`hubpulse: migrated ${LEGACY_CONFIG} -> ${NEW_CONFIG}`);
}

function migrateDb(cwd: string): void {
  const dstBase = join(cwd, NEW_DB);
  const srcBase = join(cwd, LEGACY_DB);
  if (existsSync(dstBase) || !existsSync(srcBase)) return;
  for (const suffix of ['', '-wal', '-shm']) { // WAL sidecars hold uncheckpointed commits
    if (existsSync(srcBase + suffix)) renameSync(srcBase + suffix, dstBase + suffix);
  }
  console.error(`hubpulse: migrated cache db -> ${NEW_DB}`);
}

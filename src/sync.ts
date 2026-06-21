import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { execFileCapture } from './exec.js';
import type { Config, RepoTarget } from './types.js';

export function repoCacheDir(config: Config, name: string): string {
  return join(config.cacheDir, name);
}

export function remoteRef(target: RepoTarget): string {
  return `origin/${target.defaultBranch}`;
}

export async function isValidRepo(dir: string): Promise<boolean> {
  if (!existsSync(join(dir, '.git'))) return false;
  const { code } = await execFileCapture('git', ['-C', dir, 'rev-parse', '--git-dir']);
  return code === 0;
}

function sinceDate(sinceEpoch: number): string {
  // git accepts an ISO-ish date; use UTC date string
  return new Date(sinceEpoch * 1000).toISOString();
}

async function cloneFresh(target: RepoTarget, config: Config, sinceEpoch: number): Promise<boolean> {
  const dir = repoCacheDir(config, target.name);
  rmSync(dir, { recursive: true, force: true });
  const { code } = await execFileCapture('git', [
    'clone', '--no-checkout', '--single-branch', '--branch', target.defaultBranch,
    `--shallow-since=${sinceDate(sinceEpoch)}`, target.cloneUrl, dir,
  ]);
  return code === 0;
}

export async function syncRepo(
  target: RepoTarget,
  config: Config,
  sinceEpoch: number,
): Promise<'cloned' | 'updated' | 'recloned' | 'failed'> {
  const dir = repoCacheDir(config, target.name);

  if (!(await isValidRepo(dir))) {
    // A present-but-unusable cache dir (e.g. corrupted/removed .git) self-heals
    // to 'recloned'; a truly absent cache is a first-time 'cloned'.
    const status: 'cloned' | 'recloned' = existsSync(dir) ? 'recloned' : 'cloned';
    return (await cloneFresh(target, config, sinceEpoch)) ? status : 'failed';
  }

  const fetch = await execFileCapture('git', [
    '-C', dir, 'fetch', `--shallow-since=${sinceDate(sinceEpoch)}`, 'origin', target.defaultBranch,
  ]);
  if (fetch.code === 0) return 'updated';

  // self-heal: fetch failed (force-push / diverged / shallow conflict) -> reclone fresh
  return (await cloneFresh(target, config, sinceEpoch)) ? 'recloned' : 'failed';
}

import { execFileCapture } from './exec.js';
import { cloneUrlFor } from './config.js';
import type { Config, RawRepo, RepoTarget } from './types.js';

export function parseRepoList(json: string): RawRepo[] {
  return JSON.parse(json) as RawRepo[];
}

export function selectTargets(repos: RawRepo[], config: Config): RepoTarget[] {
  const ignored = new Set(config.ignoreRepos);
  const targets: RepoTarget[] = [];
  for (const r of repos) {
    if (!r.defaultBranchRef) continue;           // empty repo
    if (!config.includeArchived && r.isArchived) continue;
    if (!config.includeForks && r.isFork) continue;
    if (ignored.has(r.name)) continue;
    targets.push({ name: r.name, defaultBranch: r.defaultBranchRef.name, cloneUrl: cloneUrlFor(config, r.name) });
  }
  return targets;
}

export async function discover(config: Config): Promise<RepoTarget[]> {
  const { code, stdout, stderr } = await execFileCapture('gh', [
    'repo', 'list', config.org,
    '--json', 'name,defaultBranchRef,isArchived,isFork,pushedAt',
    '--limit', '300',
  ]);
  if (code !== 0) throw new Error(`gh repo list failed (exit ${code}): ${stderr.trim()}`);
  return selectTargets(parseRepoList(stdout), config);
}

import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncRepo, repoCacheDir, remoteRef, isValidRepo } from '../src/sync.js';
import type { Config, RepoTarget } from '../src/types.js';

function makeRemote(): { url: string; branch: string; sh: (c: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'remote-'));
  const sh = (c: string) => execSync(c, { cwd: dir, stdio: 'pipe' });
  sh('git init -q'); sh('git config user.email a@x.com'); sh('git config user.name A');
  writeFileSync(join(dir, 'f.ts'), 'a\n'); sh('git add -A'); sh('git commit -q -m c1');
  const branch = execSync('git rev-parse --abbrev-ref HEAD', { cwd: dir }).toString().trim();
  return { url: dir, branch, sh };
}

function cfg(cacheRoot: string): Config {
  return { org: 'bluecopa', cacheDir: cacheRoot, db: ':memory:', historyMonths: 6,
    includeArchived: false, includeForks: false, cloneUrlTemplate: '{name}',
    ignoreRepos: [], ignoreAuthors: [], ignoreFiles: [], filetypes: {} };
}

describe('syncRepo', () => {
  it('clones fresh, fetches incrementally, and self-heals a corrupted cache', async () => {
    const remote = makeRemote();
    const cacheRoot = mkdtempSync(join(tmpdir(), 'cache-'));
    const target: RepoTarget = { name: 'r', defaultBranch: remote.branch, cloneUrl: remote.url };
    const c = cfg(cacheRoot);

    expect(await syncRepo(target, c, 0)).toBe('cloned');
    const dir = repoCacheDir(c, 'r');
    expect(await isValidRepo(dir)).toBe(true);
    // origin ref is loggable
    expect(execSync(`git -C "${dir}" log ${remoteRef(target)} --oneline`).toString()).toContain('c1');

    // add a commit to the remote, sync again -> updated, new commit visible
    writeFileSync(join(remote.url, 'g.ts'), 'b\n'); remote.sh('git add -A'); remote.sh('git commit -q -m c2');
    expect(await syncRepo(target, c, 0)).toBe('updated');
    expect(execSync(`git -C "${dir}" log ${remoteRef(target)} --oneline`).toString()).toContain('c2');

    // corrupt the cache, sync again -> recloned
    rmSync(join(dir, '.git'), { recursive: true, force: true });
    expect(await isValidRepo(dir)).toBe(false);
    expect(await syncRepo(target, c, 0)).toBe('recloned');
    expect(await isValidRepo(dir)).toBe(true);
  });
});

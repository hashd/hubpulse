import { describe, it, expect } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitLogParser, runGitLog } from '../src/gitLog.js';

function makeFixtureRepo(): { dir: string; branch: string } {
  const dir = mkdtempSync(join(tmpdir(), 'glog-'));
  const sh = (c: string, env?: NodeJS.ProcessEnv) => execSync(c, { cwd: dir, env: { ...process.env, ...env }, stdio: 'pipe' });
  sh('git init -q');
  sh('git config user.email a@example.com'); sh('git config user.name "Author A"');
  writeFileSync(join(dir, 'a.txt'), 'l1\nl2\nl3\n');
  writeFileSync(join(dir, 'pic.bin'), Buffer.from([0, 1, 2, 0]));
  sh('git add -A');
  sh('git commit -q -m c1', { GIT_AUTHOR_DATE: '2026-01-01T00:00:00', GIT_COMMITTER_DATE: '2026-01-01T00:00:00' });
  sh('git mv a.txt b.txt');
  writeFileSync(join(dir, 'b.txt'), 'l1\nl2\nl3\nl4\n');
  writeFileSync(join(dir, 'spaced name.txt'), 'new\nfile\n');
  sh('git add -A');
  sh('git commit -q -m c2', { GIT_AUTHOR_DATE: '2026-01-02T00:00:00', GIT_COMMITTER_DATE: '2026-01-02T00:00:00' });
  const branch = sh('git rev-parse --abbrev-ref HEAD').toString().trim();
  return { dir, branch };
}

describe('GitLogParser via runGitLog', () => {
  it('parses normal, binary, rename, and spaced paths with correct counts', async () => {
    const { dir, branch } = makeFixtureRepo();
    const commits = await runGitLog(dir, branch, 0);
    expect(commits.length).toBe(2);

    const c1 = commits.find((c) => c.files.some((f) => f.path === 'a.txt' && !f.oldPath))!;
    const aTxt = c1.files.find((f) => f.path === 'a.txt')!;
    const binF = c1.files.find((f) => f.path === 'pic.bin')!;
    expect(aTxt).toMatchObject({ added: 3, deleted: 0 });
    expect(binF).toMatchObject({ added: null, deleted: null });

    const c2 = commits.find((c) => c.files.some((f) => f.path === 'b.txt'))!;
    const ren = c2.files.find((f) => f.path === 'b.txt')!;
    const spaced = c2.files.find((f) => f.path === 'spaced name.txt')!;
    expect(ren).toMatchObject({ added: 1, deleted: 0, oldPath: 'a.txt' });
    expect(spaced).toMatchObject({ added: 2, deleted: 0 });

    expect(commits.every((c) => Number.isInteger(c.epoch) && c.epoch > 1.7e9)).toBe(true);
    expect(commits.every((c) => c.email === 'a@example.com' && c.name === 'Author A')).toBe(true);
  });
});

describe('GitLogParser chunk-boundary robustness', () => {
  it('produces identical output when fed byte-by-byte vs whole', async () => {
    const { dir, branch } = makeFixtureRepo();
    const whole = await runGitLog(dir, branch, 0);
    // Re-run capturing raw bytes, then feed 1 byte at a time
    const { execFileSync } = await import('node:child_process');
    const raw = execFileSync('git',
      ['log', branch, '--no-merges', '--numstat', '-z', '--format=COMMIT%x00%H%x00%an%x00%ae%x00%at%x00'],
      { cwd: dir, maxBuffer: 1 << 26 }) as Buffer;
    const p = new GitLogParser();
    for (let i = 0; i < raw.length; i++) p.feed(raw.subarray(i, i + 1));
    const byByte = p.end();
    expect(byByte).toEqual(whole);
  });
});

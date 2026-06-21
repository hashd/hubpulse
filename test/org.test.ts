import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../src/exec.js', () => ({ execFileCapture: vi.fn() }));

import { execFileCapture } from '../src/exec.js';
import { detectOwners, resolveOwner, OrgNotConfiguredError } from '../src/org.js';
import type { Config } from '../src/types.js';

const mockExec = execFileCapture as unknown as ReturnType<typeof vi.fn>;
const ok = (stdout: string) => ({ code: 0, stdout, stderr: '' });
const fail = () => ({ code: 1, stdout: '', stderr: 'boom' });

const base: Config = {
  org: '', cacheDir: '.cache/repos', db: '.cache/hubpulse.db', historyMonths: 6,
  includeArchived: false, includeForks: false, cloneUrlTemplate: 'git@github.com:{org}/{name}.git',
  ignoreRepos: [], ignoreAuthors: [], ignoreFiles: [], filetypes: {},
};

beforeEach(() => mockExec.mockReset());

describe('resolveOwner', () => {
  it('prefers the --org flag over config.org', async () => {
    expect(await resolveOwner({ ...base, org: 'from-config' }, 'from-flag')).toBe('from-flag');
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('falls back to config.org when no flag is given', async () => {
    expect(await resolveOwner({ ...base, org: 'acme' })).toBe('acme');
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('throws OrgNotConfiguredError listing detected candidates when nothing is set', async () => {
    mockExec.mockImplementation((_cmd: string, args: string[]) =>
      Promise.resolve(args?.[1] === 'user/orgs' ? ok('acme\nwidgets\n') : ok('alice\n')));
    await expect(resolveOwner(base)).rejects.toBeInstanceOf(OrgNotConfiguredError);
    await expect(resolveOwner(base)).rejects.toThrow(/acme/);
  });

  it('guides the user to gh auth when no candidates are found', async () => {
    mockExec.mockResolvedValue(fail());
    await expect(resolveOwner(base)).rejects.toThrow(/gh auth status/);
  });
});

describe('detectOwners', () => {
  it('merges the login with orgs and dedupes', async () => {
    mockExec.mockImplementation((_cmd: string, args: string[]) =>
      Promise.resolve(args?.[1] === 'user/orgs' ? ok('alice\nacme\n') : ok('alice\n')));
    expect(await detectOwners()).toEqual(['alice', 'acme']);
  });

  it('returns [] when gh calls fail (missing or unauthenticated)', async () => {
    mockExec.mockResolvedValue(fail());
    expect(await detectOwners()).toEqual([]);
  });
});

import { execFileCapture } from './exec.js';
import type { Config } from './types.js';

/** Owners that `gh repo list` can target: the caller's own login + their orgs. Deduped. */
export async function detectOwners(): Promise<string[]> {
  const owners: string[] = [];
  const me = await execFileCapture('gh', ['api', 'user', '--jq', '.login']);
  if (me.code === 0 && me.stdout.trim()) owners.push(me.stdout.trim());
  const orgs = await execFileCapture('gh', ['api', 'user/orgs', '--jq', '.[].login']);
  if (orgs.code === 0) {
    for (const line of orgs.stdout.split('\n').map((s) => s.trim()).filter(Boolean)) {
      if (!owners.includes(line)) owners.push(line);
    }
  }
  return owners; // empty on auth/availability failure — never throws
}

export class OrgNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrgNotConfiguredError';
  }
}

/** Precedence: explicit flag > config.org > detect candidates and throw with guidance. */
export async function resolveOwner(config: Config, flagOrg?: string): Promise<string> {
  const explicit = (flagOrg ?? '').trim() || (config.org ?? '').trim(); // ?? guards hand-built Configs
  if (explicit) return explicit;

  const owners = await detectOwners();
  const candidates = owners.length
    ? owners.map((o, i) => `  ${i + 1}) ${o}`).join('\n')
    : '  (none found — is gh authenticated? run `gh auth status`)';
  throw new OrgNotConfiguredError(
    `No GitHub org or user configured.\n` +
    `Candidates found via gh:\n${candidates}\n\n` +
    `Set \`org:\` in hubpulse.config.yaml to one of these, or pass --org <name>, then re-run.`,
  );
}

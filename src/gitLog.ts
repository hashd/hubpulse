import { spawnLines } from './exec.js';
import type { CommitRecord, FileChange } from './types.js';

const num = (s: string): number | null => (s === '-' ? null : parseInt(s, 10));

export class GitLogParser {
  private leftover: Buffer = Buffer.alloc(0);
  private tokens: string[] = [];
  private mode: 'seek' | 'meta' | 'files' = 'seek';
  private cur: CommitRecord | null = null;
  private commits: CommitRecord[] = [];

  feed(chunk: Buffer): void {
    const buf = Buffer.concat([this.leftover, chunk]);
    let start = 0;
    let idx: number;
    while ((idx = buf.indexOf(0x00, start)) !== -1) {
      this.tokens.push(buf.toString('utf8', start, idx));
      start = idx + 1;
    }
    this.leftover = buf.subarray(start);
    this.drain(false);
  }

  end(): CommitRecord[] {
    if (this.leftover.length) {
      this.tokens.push(this.leftover.toString('utf8'));
      this.leftover = Buffer.alloc(0);
    }
    this.drain(true);
    if (this.cur) {
      this.commits.push(this.cur);
      this.cur = null;
    }
    return this.commits;
  }

  private drain(atEnd: boolean): void {
    while (this.tokens.length) {
      if (this.mode === 'seek') {
        if (this.tokens.shift() === 'COMMIT') this.mode = 'meta';
      } else if (this.mode === 'meta') {
        if (this.tokens.length < 4) return; // need all 4 metadata tokens
        const [sha, name, email, epoch] = this.tokens.splice(0, 4);
        if (this.cur) this.commits.push(this.cur);
        this.cur = { sha, name, email, epoch: Number(epoch), files: [] };
        this.mode = 'files';
      } else {
        const t = this.tokens[0];
        if (t === 'COMMIT') { this.tokens.shift(); this.mode = 'meta'; continue; }
        if (t === '') { this.tokens.shift(); continue; } // separator / trailing empties
        const line = t.replace(/^\n/, '');
        if (line.endsWith('\t')) {
          // RENAME: needs the line token + 2 path tokens
          if (this.tokens.length < 3 && !atEnd) return; // wait for lookahead
          this.tokens.shift();
          const oldPath = this.tokens.shift()!;
          const newPath = this.tokens.shift()!;
          const [a, d] = line.split('\t');
          const fc: FileChange = { added: num(a), deleted: num(d), path: newPath, oldPath };
          this.cur!.files.push(fc);
        } else {
          this.tokens.shift();
          const parts = line.split('\t');
          const fc: FileChange = { added: num(parts[0]), deleted: num(parts[1]), path: parts.slice(2).join('\t') };
          this.cur!.files.push(fc);
        }
      }
    }
  }
}

export function GIT_LOG_ARGS(branch: string, sinceEpoch: number): string[] {
  // git interprets `--since=0` (and `--since=@0`) as "exclude everything" rather
  // than "since the epoch", so a non-positive sinceEpoch means "all history": omit
  // the filter entirely. Positive epochs are passed through with the `@` prefix so
  // git treats the value as Unix seconds rather than a relative/approxidate string.
  const sinceArgs = sinceEpoch > 0 ? [`--since=@${sinceEpoch}`] : [];
  return [
    'log', branch,
    '--no-merges', '--numstat', '-z',
    ...sinceArgs,
    '--format=COMMIT%x00%H%x00%an%x00%ae%x00%at%x00',
  ];
}

export async function runGitLog(repoDir: string, branch: string, sinceEpoch: number): Promise<CommitRecord[]> {
  const parser = new GitLogParser();
  const code = await spawnLines('git', GIT_LOG_ARGS(branch, sinceEpoch), { cwd: repoDir }, (b) => parser.feed(b));
  if (code !== 0) throw new Error(`git log exited ${code} in ${repoDir}`);
  return parser.end();
}

import { execFile, spawn } from 'node:child_process';

export function execFileCapture(
  cmd: string,
  args: string[],
  opts: { cwd?: string } = {},
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: opts.cwd, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      const errCode = (err as (Error & { code?: unknown }) | null)?.code;
      const code = typeof errCode === 'number' ? errCode : err ? 1 : 0;
      resolve({ code, stdout: stdout ?? '', stderr: stderr ?? '' });
    });
  });
}

export function spawnLines(
  cmd: string,
  args: string[],
  opts: { cwd?: string },
  onChunk: (buf: Buffer) => void,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd: opts.cwd });
    child.stdout.on('data', (b: Buffer) => onChunk(b));
    child.stderr?.resume();
    child.on('error', reject);
    child.on('close', (code) => resolve(code ?? 0));
  });
}

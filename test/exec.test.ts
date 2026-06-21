import { describe, it, expect } from 'vitest';
import { execFileCapture, spawnLines } from '../src/exec.js';

describe('execFileCapture', () => {
  it('captures stdout and exit code 0', async () => {
    const r = await execFileCapture('node', ['-e', 'process.stdout.write("hello")']);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe('hello');
  });

  it('does not throw on non-zero exit; returns the code', async () => {
    const r = await execFileCapture('node', ['-e', 'process.exit(3)']);
    expect(r.code).toBe(3);
  });
});

describe('spawnLines', () => {
  it('streams stdout chunks and resolves with exit code', async () => {
    const chunks: Buffer[] = [];
    const code = await spawnLines('node', ['-e', 'process.stdout.write("ab\\0cd")'], {}, (b) => chunks.push(b));
    expect(code).toBe(0);
    expect(Buffer.concat(chunks).toString()).toBe('ab\0cd');
  });

  it('drains stderr so large stderr output does not deadlock', async () => {
    const chunks: Buffer[] = [];
    const code = await spawnLines(
      'node',
      ['-e', 'process.stderr.write("E".repeat(200000)); process.stdout.write("ok")'],
      {},
      (b) => chunks.push(b),
    );
    expect(code).toBe(0);
    expect(Buffer.concat(chunks).toString()).toBe('ok');
  });

  it('resolves with non-zero exit code', async () => {
    const code = await spawnLines('node', ['-e', 'process.exit(2)'], {}, () => {});
    expect(code).toBe(2);
  });
});

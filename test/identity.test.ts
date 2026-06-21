import { describe, it, expect } from 'vitest';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'yaml';
import { parseNoreply, loadAliasMap, makeResolver, bootstrapAliasesYaml } from '../src/identity.js';

describe('parseNoreply', () => {
  it('parses numeric-prefixed noreply', () => {
    expect(parseNoreply('12345+alice@users.noreply.github.com')).toBe('alice');
  });
  it('parses bare noreply', () => {
    expect(parseNoreply('alice@users.noreply.github.com')).toBe('alice');
  });
  it('returns null for normal email', () => {
    expect(parseNoreply('alice@bluecopa.com')).toBeNull();
  });
});

describe('makeResolver precedence', () => {
  it('alias email wins, then name, then noreply, then raw email', () => {
    const dir = mkdtempSync(join(tmpdir(), 'id-'));
    const p = join(dir, 'aliases.yaml');
    writeFileSync(p, 'Alice:\n  - alice@work.com\n  - alice@personal.com\nBobByName:\n  - "Bob B"\n');
    const resolve = makeResolver(loadAliasMap(p));
    expect(resolve('whoever', 'alice@personal.com')).toBe('Alice');     // by email
    expect(resolve('Bob B', 'unknown@x.com')).toBe('BobByName');        // by name
    expect(resolve('x', '99+carol@users.noreply.github.com')).toBe('carol'); // noreply
    expect(resolve('x', 'dave@bluecopa.com')).toBe('dave@bluecopa.com'); // raw email
  });
});

describe('loadAliasMap', () => {
  it('returns empty maps when the file does not exist', () => {
    const map = loadAliasMap('/nonexistent/path/aliases.yaml');
    expect(map.byEmail.size).toBe(0);
    expect(map.byName.size).toBe(0);
  });
});

describe('bootstrapAliasesYaml', () => {
  it('groups an author on first run when no file exists', () => {
    const yaml = bootstrapAliasesYaml(
      [{ author_name: 'X', author_email: 'x@y.com' }],
      join(mkdtempSync(join(tmpdir(), 'id-')), 'new-aliases.yaml'),
    );
    const doc = parse(yaml);
    expect(doc['x@y.com']).toEqual(['x@y.com']);
  });

  it('groups new authors and preserves existing entries', () => {
    const dir = mkdtempSync(join(tmpdir(), 'id-'));
    const p = join(dir, 'aliases.yaml');
    writeFileSync(p, 'Alice:\n  - alice@work.com\n');
    const yaml = bootstrapAliasesYaml([
      { author_name: 'Alice', author_email: 'alice@work.com' },      // already known -> skip
      { author_name: 'Carol', author_email: '99+carol@users.noreply.github.com' }, // noreply -> carol
      { author_name: 'Dave', author_email: 'dave@bluecopa.com' },    // raw email
    ], p);
    const doc = parse(yaml);
    expect(doc.Alice).toEqual(['alice@work.com']);
    expect(doc.carol).toEqual(['99+carol@users.noreply.github.com']);
    expect(doc['dave@bluecopa.com']).toEqual(['dave@bluecopa.com']);
  });
});

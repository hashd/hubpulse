import { describe, it, expect } from 'vitest';
import { fileExt, buildExtToLang, langCaseSql } from '../src/filetypes.js';

describe('fileExt', () => {
  const cases: [string, string][] = [
    ['src/app.ts', 'ts'],
    ['foo.test.ts', 'ts'],
    ['README.MD', 'md'],
    ['archive.tar.gz', 'gz'],
    ['.eslintrc.json', 'json'],
    ['Dockerfile', ''],
    ['Makefile', ''],
    ['.gitignore', ''],
    ['src/v1.2/app', ''],
    ['foo.', ''],
  ];
  it.each(cases)('fileExt(%s) === %s', (path, ext) => expect(fileExt(path)).toBe(ext));
});

describe('buildExtToLang', () => {
  it('reverses language->exts into ext->language (lowercased)', () => {
    const m = buildExtToLang({ TypeScript: ['ts', 'tsx'], SQL: ['sql'] });
    expect(m.get('ts')).toBe('TypeScript');
    expect(m.get('tsx')).toBe('TypeScript');
    expect(m.get('sql')).toBe('SQL');
    expect(m.get('go')).toBeUndefined();
  });
  it('first declaration wins on a duplicate extension', () => {
    const m = buildExtToLang({ TypeScript: ['ts'], Other: ['ts'] });
    expect(m.get('ts')).toBe('TypeScript');
  });
});

describe('langCaseSql', () => {
  it('builds a named-parameter CASE with an ELSE Other and disjoint WHENs', () => {
    const { sql, params } = langCaseSql(buildExtToLang({ TypeScript: ['ts', 'tsx'], SQL: ['sql'] }));
    // structure
    expect(sql.startsWith('CASE ')).toBe(true);
    expect(sql.endsWith(' END')).toBe(true);
    expect(sql).toContain('ELSE @langOther');
    expect(sql).toContain('f.ext IN (@ft0, @ft1)'); // TypeScript: ts,tsx
    expect(sql).toContain('THEN @lang0');
    // params: every placeholder in the sql is present in params (no leading @ in keys)
    expect(params).toMatchObject({ ft0: 'ts', ft1: 'tsx', lang0: 'TypeScript', lang1: 'SQL', langOther: 'Other' });
    for (const name of sql.match(/@\w+/g) ?? []) {
      expect(params).toHaveProperty(name.slice(1));
    }
  });
  it('empty map yields CASE ELSE Other only', () => {
    const { sql, params } = langCaseSql(new Map());
    expect(sql).toBe('CASE  ELSE @langOther END');
    expect(params).toEqual({ langOther: 'Other' });
  });
});

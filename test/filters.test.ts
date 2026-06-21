import { describe, it, expect } from 'vitest';
import { makeIsCode, makeIsIgnoredAuthor } from '../src/filters.js';

const IGNORE = ['*.md', '*.lock', 'package-lock.json', 'requirements*.txt',
  'dist/**', '.svelte-kit/**', '**/__snapshots__/**', '.gitkeep', 'vendor/**'];

describe('makeIsCode', () => {
  const isCode = makeIsCode(IGNORE);
  const codeCases = ['src/app.ts', 'pnpm-lock.yaml', 'config.json', 'my-vendor-notes.ts', 'src/App.TS'];
  const noiseCases = ['README.md', 'docs/deep/guide.md', 'yarn.lock', 'package-lock.json',
    'services/api/requirements.txt', 'services/api/requirements-dev.txt',
    'dist/bundle.js', 'web/dist/bundle.js', 'app/.svelte-kit/generated/x.js',
    'pkg/__snapshots__/Comp.test.ts.snap', '.gitkeep', 'nested/dir/.gitkeep', 'vendor/lib/x.go',
    'README.MD', 'docs/GUIDE.MD', 'Yarn.Lock']; // case-insensitive matching

  it.each(codeCases)('treats %s as code', (p) => expect(isCode(p)).toBe(true));
  it.each(noiseCases)('treats %s as noise', (p) => expect(isCode(p)).toBe(false));
});

describe('makeIsIgnoredAuthor', () => {
  const ignored = makeIsIgnoredAuthor(['[bot]', 'dependabot', 'renovate', 'github-actions']);
  it('drops bot authors by name', () => {
    expect(ignored('dependabot[bot]', '49699333+dependabot[bot]@users.noreply.github.com')).toBe(true);
    expect(ignored('github-actions[bot]', 'gh@x')).toBe(true);
  });
  it('keeps human authors', () => {
    expect(ignored('Kiran Danduprolu', 'kiran.d@bluecopa.com')).toBe(false);
  });
  it('is case-insensitive', () => {
    expect(ignored('Renovate Bot', 'RENOVATE@whatever')).toBe(true);
  });
});

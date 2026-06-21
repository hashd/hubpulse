import picomatch from 'picomatch';

function compileIgnore(pattern: string): (path: string) => boolean {
  const opts = { dot: true, nocase: true }; // nocase: .PNG/.MD/.Lock must not slip through as code
  if (pattern.includes('/')) {
    let p = pattern.startsWith('/') ? pattern.slice(1) : pattern;
    if (!p.startsWith('**/')) p = '**/' + p; // match at any depth
    return picomatch(p, opts);
  }
  // no slash: match against the basename at any depth (gitignore-like)
  return picomatch(pattern, { ...opts, basename: true });
}

export function makeIsCode(ignoreFiles: string[]): (path: string) => boolean {
  const matchers = ignoreFiles.map(compileIgnore);
  return (path: string) => !matchers.some((m) => m(path));
}

export function makeIsIgnoredAuthor(ignoreAuthors: string[]): (name: string, email: string) => boolean {
  const needles = ignoreAuthors.map((s) => s.toLowerCase());
  return (name: string, email: string) => {
    const hay = `${name} ${email}`.toLowerCase();
    return needles.some((n) => hay.includes(n));
  };
}

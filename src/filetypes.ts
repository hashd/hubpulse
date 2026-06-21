// Filetype extraction and ext -> language mapping. Pure functions; no I/O, no DB.

/** Raw file extension: lowercase, no leading dot, '' when there is none. */
export function fileExt(path: string): string {
  const slash = path.lastIndexOf('/');
  const base = slash === -1 ? path : path.slice(slash + 1);
  const dot = base.lastIndexOf('.');
  if (dot <= 0) return ''; // no dot, or a leading-dot dotfile (e.g. .gitignore)
  return base.slice(dot + 1).toLowerCase();
}

/** Reverse a language->exts map into ext->language. First declaration wins on conflict. */
export function buildExtToLang(filetypes: Record<string, string[]>): Map<string, string> {
  const m = new Map<string, string>();
  for (const [lang, exts] of Object.entries(filetypes)) {
    for (const ext of exts) {
      const key = ext.toLowerCase();
      if (!m.has(key)) m.set(key, lang);
    }
  }
  return m;
}

/**
 * Build a parameterized CASE that folds `col` (a file extension) into a language
 * bucket. NAMED placeholders only (@ftN/@langN/@langOther) so they merge into
 * queryReport's named params object — better-sqlite3 forbids mixing anonymous `?`
 * with named params. Returns the SQL fragment and a {bareName: value} params object.
 */
export function langCaseSql(
  extToLang: ReadonlyMap<string, string>,
  col = 'f.ext',
): { sql: string; params: Record<string, string> } {
  // regroup ext->lang back into lang->exts, preserving first-seen language order
  const byLang = new Map<string, string[]>();
  for (const [ext, lang] of extToLang) {
    const arr = byLang.get(lang);
    if (arr) arr.push(ext);
    else byLang.set(lang, [ext]);
  }
  const params: Record<string, string> = {};
  const whens: string[] = [];
  let ei = 0;
  let li = 0;
  for (const [lang, exts] of byLang) {
    const placeholders = exts.map((ext) => {
      const k = `ft${ei++}`;
      params[k] = ext;
      return `@${k}`;
    });
    const lk = `lang${li++}`;
    params[lk] = lang;
    whens.push(`WHEN ${col} IN (${placeholders.join(', ')}) THEN @${lk}`);
  }
  params.langOther = 'Other';
  return { sql: `CASE ${whens.join(' ')} ELSE @langOther END`, params };
}

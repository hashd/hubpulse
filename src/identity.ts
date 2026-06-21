import { existsSync, readFileSync } from 'node:fs';
import { parse, stringify } from 'yaml';

const NOREPLY = /^(?:\d+\+)?([^@]+)@users\.noreply\.github\.com$/i;

export function parseNoreply(email: string): string | null {
  const m = NOREPLY.exec(email.trim());
  return m ? m[1] : null;
}

export interface AliasMap {
  byEmail: Map<string, string>;
  byName: Map<string, string>;
}

export function loadAliasMap(path: string): AliasMap {
  const byEmail = new Map<string, string>();
  const byName = new Map<string, string>();
  if (existsSync(path)) {
    const doc = (parse(readFileSync(path, 'utf8')) ?? {}) as Record<string, string[]>;
    for (const [canonical, entries] of Object.entries(doc)) {
      for (const e of entries ?? []) {
        const v = String(e);
        if (v.includes('@')) byEmail.set(v.toLowerCase(), canonical);
        else byName.set(v, canonical);
      }
    }
  }
  return { byEmail, byName };
}

export function makeResolver(aliases: AliasMap): (name: string, email: string) => string {
  return (name: string, email: string) => {
    const e = email.toLowerCase();
    if (aliases.byEmail.has(e)) return aliases.byEmail.get(e)!;
    if (aliases.byName.has(name)) return aliases.byName.get(name)!;
    return parseNoreply(email) ?? email;
  };
}

export function bootstrapAliasesYaml(
  authors: { author_name: string; author_email: string }[],
  existingPath: string,
): string {
  const doc: Record<string, string[]> = existsSync(existingPath)
    ? ((parse(readFileSync(existingPath, 'utf8')) ?? {}) as Record<string, string[]>)
    : {};
  const known = new Set(Object.values(doc).flat().map((s) => String(s).toLowerCase()));
  for (const a of authors) {
    if (known.has(a.author_email.toLowerCase())) continue;
    const canonical = parseNoreply(a.author_email) ?? a.author_email;
    (doc[canonical] ??= []).push(a.author_email);
    known.add(a.author_email.toLowerCase());
  }
  return stringify(doc);
}

export type SearchQueryPlan =
  | { mode: 'empty' }
  | { mode: 'fts_trigram'; raw: string; ftsPhrase: string; normalizedAscii: string; codepoints: number }
  | { mode: 'instr_fallback'; raw: string; needleLower: string; codepoints: number };

/**
 * Routes literal search queries according to SQLite FTS5 trigram constraints:
 * - Empty/whitespace: skip full scan
 * - >= 3 Unicode codepoints (when FTS5 trigram is enabled): quoted literal phrase MATCH
 * - < 3 Unicode codepoints (e.g. "栈", "矩阵") or when FTS is unavailable: bound instr() scan
 */
export function classifySearchQuery(rawQuery: string, ftsAvailable: boolean): SearchQueryPlan {
  const trimmed = rawQuery.trim();
  if (trimmed.length === 0) {
    return { mode: 'empty' };
  }
  const codepoints = Array.from(trimmed).length;
  const normalizedAscii = trimmed.toLowerCase();
  if (ftsAvailable && codepoints >= 3) {
    const escaped = trimmed.replaceAll('"', '""');
    return {
      mode: 'fts_trigram',
      raw: trimmed,
      ftsPhrase: `"${escaped}"`,
      normalizedAscii,
      codepoints,
    };
  }
  return {
    mode: 'instr_fallback',
    raw: trimmed,
    needleLower: normalizedAscii,
    codepoints,
  };
}

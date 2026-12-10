import type { SynonymGroup } from './types';

/**
 * Normalizes a string for case-insensitive and Cyrillic ё/е-agnostic matching,
 * collapsing repeated whitespace while preserving technical punctuation (+, #, ., /, -).
 */
export function normalizeText(input: string): string {
  return input
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[\u00A0\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Builds a Unicode-aware token-boundary regular expression for a term so that:
 * - "Java" does NOT match "JavaScript" or "JavaEE"
 * - "C" does NOT match "C++", "C#", "CSS", or "React"
 * - "Go" does NOT match "MongoDB", "Django", or "Google"
 * - "Git" does NOT match "GitHub" or "GitLab"
 * - "SQL" does NOT match "PostgreSQL", "MySQL", or "NoSQL"
 * - "C++", "C#", ".NET", "Node.js", "CI/CD" match accurately even before commas/periods/parens
 * - Multi-word phrases match flexible whitespace or hyphens between words
 */
export function buildTermBoundaryRegex(rawTerm: string): RegExp | null {
  const normalized = normalizeText(rawTerm);
  if (!normalized) {
    return null;
  }

  // Allow flexible whitespace between words in multi-word phrases
  const escaped = escapeRegExp(normalized).replace(/\\ /g, '[\\s\\u00A0]+');

  // Characters that belong to the same identifier token and MUST NOT directly touch the term.
  // Letters, digits, underscore, +, #, and dot (unless the dot is a trailing sentence period).
  const leftBoundary = '(?<![\\p{L}\\p{N}_+#.])';

  // Right boundary: must not be followed by a letter, digit, underscore, +, #
  // Also must not be followed by a dot that continues an identifier like ".js" or ".net"
  // (e.g. "Node" should not match "Node.js" unless configured as a synonym, while "Java." at sentence end MUST match).
  const rightBoundary = '(?![\\p{L}\\p{N}_+#]|\\.[\\p{L}\\p{N}])';

  return new RegExp(`${leftBoundary}${escaped}${rightBoundary}`, 'iu');
}

export interface ResumeMatchResult {
  matched: boolean;
  matchedForm?: string;
  snippet?: string;
}

/**
 * Checks whether a single literal term (without synonym expansion) appears in resumeText
 * using strict token boundaries.
 */
export function matchSingleTermInText(term: string, normalizedResume: string): { matched: boolean; index: number; length: number } {
  if (!normalizedResume || !term.trim()) {
    return { matched: false, index: -1, length: 0 };
  }
  const regex = buildTermBoundaryRegex(term);
  if (!regex) {
    return { matched: false, index: -1, length: 0 };
  }
  const m = regex.exec(normalizedResume);
  if (!m) {
    return { matched: false, index: -1, length: 0 };
  }
  return { matched: true, index: m.index, length: m[0].length };
}

/**
 * Collects all candidate forms for a term from configured synonym groups.
 */
export function expandTermWithSynonyms(term: string, synonymGroups: SynonymGroup[]): string[] {
  const normTerm = normalizeText(term);
  const forms = new Map<string, string>();
  forms.set(normTerm, term.trim());

  for (const group of synonymGroups) {
    const normCanonical = normalizeText(group.canonical);
    const normAliases = group.aliases.map((a) => normalizeText(a));
    if (normTerm === normCanonical || normAliases.includes(normTerm)) {
      forms.set(normCanonical, group.canonical.trim());
      for (const alias of group.aliases) {
        const na = normalizeText(alias);
        if (na) {
          forms.set(na, alias.trim());
        }
      }
    }
  }

  return Array.from(forms.values());
}

/**
 * Matches a term (plus its configured synonym aliases) against a resume text
 * without false substring matches.
 */
export function matchTermInResume(
  term: string,
  resumeText: string,
  synonymGroups: SynonymGroup[] = [],
): ResumeMatchResult {
  const normalizedResume = normalizeText(resumeText);
  if (!normalizedResume) {
    return { matched: false };
  }

  const candidates = expandTermWithSynonyms(term, synonymGroups);
  for (const candidate of candidates) {
    const res = matchSingleTermInText(candidate, normalizedResume);
    if (res.matched) {
      const start = Math.max(0, res.index - 28);
      const end = Math.min(normalizedResume.length, res.index + res.length + 28);
      const prefix = start > 0 ? '…' : '';
      const suffix = end < normalizedResume.length ? '…' : '';
      return {
        matched: true,
        matchedForm: candidate,
        snippet: `${prefix}${normalizedResume.slice(start, end)}${suffix}`,
      };
    }
  }

  return { matched: false };
}

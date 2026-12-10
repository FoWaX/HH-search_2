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
 * - "Python" matches "Python3" / "Python 3.11" (optional version digits on >=2-char Latin terms)
 * - ".NET" matches both ".NET 8" and "ASP.NET" without matching ".network"
 * - "C++", "C#", "Node.js", "CI/CD" match accurately even before commas/periods/parens
 * - Multi-word phrases match flexible whitespace between words
 */
export function buildTermBoundaryRegex(rawTerm: string): RegExp | null {
  const normalized = normalizeText(rawTerm);
  if (!normalized) {
    return null;
  }

  // Allow flexible whitespace between words in multi-word phrases
  let pattern = escapeRegExp(normalized).replace(/\\ /g, '[\\s\\u00A0]+');

  // Allow attached version digits (e.g. "Python" -> "Python3", "Vue" -> "Vue3", "HTTP" -> "HTTP2")
  // for single Latin tokens of length >= 2 ending in a letter, without allowing letter suffixes ("Java" != "JavaScript").
  if (/^[a-z][a-z0-9._-]*[a-z]$/.test(normalized) && normalized.length >= 2) {
    pattern = `${pattern}(?:\\d+(?:\\.\\d+)*)?`;
  }

  // For dot-prefixed terms like ".NET", allow an identifier prefix such as "ASP.NET" or "VB.NET"
  const leftBoundary = normalized.startsWith('.')
    ? '(?<![.])'
    : '(?<![\\p{L}\\p{N}_+#.])';

  // Right boundary: must not be followed by a letter, digit, underscore, +, #
  // Also must not be followed by a dot that continues an identifier like ".js" or ".net"
  // (e.g. "Node" should not match "Node.js" unless configured as a synonym, while "Java." at sentence end MUST match).
  const rightBoundary = '(?![\\p{L}\\p{N}_+#]|\\.[\\p{L}\\p{N}])';

  return new RegExp(`${leftBoundary}${pattern}${rightBoundary}`, 'iu');
}

const RUSSIAN_STOP_WORDS = new Set([
  'и', 'в', 'на', 'с', 'по', 'для', 'к', 'о', 'об', 'от', 'до', 'из', 'за', 'при', 'без', 'или',
]);

// Ordered longest-first so derivational/verb/noun endings collapse consistently
// (e.g., "управление"/"управлял" -> "управл", "командой"/"команды" -> "команд", "оптимизация"/"оптимизировал" -> "оптимиз").
const RUSSIAN_SUFFIXES = [
  'ирование', 'ирования', 'ированию', 'ированием', 'ировании',
  'ировать', 'ировал', 'ировала', 'ировали', 'ирую', 'ирует', 'ируем', 'ируют',
  'ование', 'ования', 'ованию', 'ованием', 'овании',
  'евание', 'евания', 'евать', 'евал', 'евала', 'евали',
  'ация', 'ации', 'ацию', 'ацией', 'яция', 'яции', 'яцию', 'яцией',
  'ение', 'ения', 'ению', 'ением', 'ении', 'ений', 'ениях', 'ениями',
  'ание', 'ания', 'анию', 'анием', 'ании', 'аний',
  'ость', 'ости', 'остью', 'остей',
  'ывать', 'ивать', 'ывал', 'ивал', 'ывала', 'ивала', 'ывали', 'ивали', 'ывает', 'ивает', 'ываю', 'иваю',
  'аться', 'яться', 'иться', 'ется', 'ются', 'ится', 'ятся', 'ался', 'ялся', 'ился',
  'ами', 'ями', 'ами', 'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ую', 'юю',
  'ять', 'ать', 'ить', 'еть', 'оть', 'уть',
  'яет', 'ает', 'ует', 'юет', 'яют', 'ают', 'уют',
  'ял', 'яла', 'яли', 'ал', 'ала', 'али', 'ил', 'ила', 'или', 'ел', 'ела', 'ели',
  'ах', 'ях', 'ом', 'ем', 'ой', 'ей', 'ов', 'ев', 'ых', 'их', 'ый', 'ий', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',
  'ка', 'ки', 'ку', 'ке', 'кой', 'ок', 'ек',
  'ю', 'у', 'а', 'я', 'ы', 'и', 'е', 'о', 'ь',
];

function isCyrillicWord(word: string): boolean {
  return /^[а-я]+$/.test(word);
}

/**
 * Lightweight deterministic Russian stemmer for word-form comparison inside resume matching.
 */
export function stemRussianWord(word: string): string {
  const norm = normalizeText(word);
  if (!isCyrillicWord(norm) || norm.length < 5) return norm;

  // Handle common Russian verb/noun stem vowel alternation (e.g. "разрабатывал" vs "разработка")
  let base = norm.replace(/рабат(?=ыв|ал|ае|аю)/, 'работ');

  for (const suffix of RUSSIAN_SUFFIXES) {
    if (base.endsWith(suffix) && base.length - suffix.length >= 4) {
      base = base.slice(0, base.length - suffix.length);
      break;
    }
  }
  return base;
}

interface TokenSpan {
  raw: string;
  stem: string;
  isCyrillic: boolean;
  index: number;
  length: number;
}

function tokenizeClauseWords(text: string): TokenSpan[] {
  const tokens: TokenSpan[] = [];
  const re = /[a-zа-я0-9+#._/-]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0].replace(/^[.,;:!?()[\]«»"']+|[.,;:!?()[\]«»"']+$/g, '');
    if (!raw) continue;
    const isCyr = isCyrillicWord(raw);
    tokens.push({
      raw,
      stem: isCyr ? stemRussianWord(raw) : raw,
      isCyrillic: isCyr,
      index: m.index,
      length: m[0].length,
    });
  }
  return tokens;
}

function matchRussianWordForms(
  normalizedTerm: string,
  normalizedResume: string,
): { matched: boolean; index: number; length: number } {
  const termTokens = tokenizeClauseWords(normalizedTerm).filter(
    (t) => !(t.isCyrillic && RUSSIAN_STOP_WORDS.has(t.raw)),
  );
  if (termTokens.length === 0) return { matched: false, index: -1, length: 0 };

  const cyrTokens = termTokens.filter((t) => t.isCyrillic);
  if (cyrTokens.length === 0) return { matched: false, index: -1, length: 0 };
  // For single-word Russian terms require >= 5 chars so short words like "тест" never over-match
  if (termTokens.length === 1 && termTokens[0].raw.length < 5) {
    return { matched: false, index: -1, length: 0 };
  }
  if (!cyrTokens.some((t) => t.raw.length >= 5)) {
    return { matched: false, index: -1, length: 0 };
  }

  const resumeTokens = tokenizeClauseWords(normalizedResume);
  if (resumeTokens.length < termTokens.length) {
    return { matched: false, index: -1, length: 0 };
  }

  const tokenMatches = (termTok: TokenSpan, resTok: TokenSpan): boolean => {
    if (termTok.isCyrillic && resTok.isCyrillic) {
      if (termTok.raw === resTok.raw) return true;
      if (termTok.raw.length >= 5 && resTok.raw.length >= 5) {
        return termTok.stem === resTok.stem && termTok.stem.length >= 4;
      }
      return false;
    }
    // Non-Cyrillic tokens inside mixed Russian+tech phrases must still match strictly
    return termTok.raw === resTok.raw;
  };

  for (let i = 0; i < resumeTokens.length; i += 1) {
    if (!tokenMatches(termTokens[0], resumeTokens[i])) continue;

    let lastIdx = i;
    let matchedAll = true;
    for (let k = 1; k < termTokens.length; k += 1) {
      let foundNext = -1;
      const maxLookahead = Math.min(resumeTokens.length - 1, lastIdx + 3);
      for (let j = lastIdx + 1; j <= maxLookahead; j += 1) {
        // Do not cross sentence boundaries (., !, ?, ;, newline)
        const between = normalizedResume.slice(
          resumeTokens[lastIdx].index + resumeTokens[lastIdx].length,
          resumeTokens[j].index,
        );
        if (/[.!?;]/.test(between)) break;
        if (tokenMatches(termTokens[k], resumeTokens[j])) {
          foundNext = j;
          break;
        }
      }
      if (foundNext === -1) {
        matchedAll = false;
        break;
      }
      lastIdx = foundNext;
    }

    if (matchedAll) {
      const start = resumeTokens[i].index;
      const end = resumeTokens[lastIdx].index + resumeTokens[lastIdx].length;
      return { matched: true, index: start, length: end - start };
    }
  }

  return { matched: false, index: -1, length: 0 };
}

export interface ResumeMatchResult {
  matched: boolean;
  matchedForm?: string;
  snippet?: string;
}

/**
 * Checks whether a single literal term (without synonym expansion) appears in resumeText
 * using strict token boundaries, with Cyrillic word-form matching fallback.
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
  if (m) {
    return { matched: true, index: m.index, length: m[0].length };
  }

  return matchRussianWordForms(normalizeText(term), normalizedResume);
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

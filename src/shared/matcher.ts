import type { ResumeMatchOverrideEntry, ResumeMatchStatus, SynonymGroup } from './types';

const UNICODE_DASH_REGEX = /[\u2010-\u2015\u2212\uFE58\uFE63\uFF0D]/g;

/**
 * Normalizes Unicode hyphens/dashes (‑, –, —, −) to ASCII "-".
 */
export function normalizeDashes(input: string): string {
  return input.replace(UNICODE_DASH_REGEX, '-');
}

/**
 * Normalizes a string for case-insensitive and Cyrillic ё/е-agnostic matching,
 * collapsing repeated whitespace while preserving technical punctuation (+, #, ., /, -).
 */
export function normalizeText(input: string): string {
  return normalizeDashes(input)
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[\u00A0\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const EMAIL_REGEX = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const PROTOCOL_URL_REGEX = /(?:https?|ftp):\/\/[^\s<>()[\]"']+/gi;
const WWW_URL_REGEX = /(?<![\p{L}\p{N}_])www\.[^\s<>()[\]"']+/giu;
const DOMAIN_WITH_PATH_REGEX =
  /(?<![\p{L}\p{N}_@.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:ru|com|org|net|io|dev|me|pro|app|ai|gg|by|kz|ua|info|co|tv|su|be|рф)\/[^\s<>()[\]"']*/giu;
const BARE_DOMAIN_REGEX =
  /(?<![\p{L}\p{N}_@.-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:ru|com|org|net|io|dev|me|pro|app|ai|by|kz|ua|su|info|рф)(?![\p{L}\p{N}_./-])/giu;

const PRESERVED_TECH_DOT_NAMES = new Set([
  'asp.net',
  'vb.net',
  'ado.net',
  'paint.net',
  'socket.io',
  'draw.io',
  'ethers.js',
  'three.js',
]);

/**
 * Strips email addresses and URLs from resume text while preserving technical names
 * such as ".NET", "ASP.NET", "Node.js", "Vue.js", "Socket.IO".
 */
export function stripEmailsAndUrls(input: string): string {
  return input
    .replace(EMAIL_REGEX, (m) => ' '.repeat(m.length))
    .replace(PROTOCOL_URL_REGEX, (m) => ' '.repeat(m.length))
    .replace(WWW_URL_REGEX, (m) => ' '.repeat(m.length))
    .replace(DOMAIN_WITH_PATH_REGEX, (m) => ' '.repeat(m.length))
    .replace(BARE_DOMAIN_REGEX, (m) =>
      PRESERVED_TECH_DOT_NAMES.has(m.toLowerCase()) ? m : ' '.repeat(m.length),
    );
}

function prepareResumeForSearch(resumeText: string): { display: string; normalized: string } {
  const sanitized = stripEmailsAndUrls(normalizeDashes(resumeText));
  const display = sanitized
    .replace(/[\u00A0\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const normalized = display.toLowerCase().replace(/ё/g, 'е');
  return { display, normalized };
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

  const rightBoundary = '(?![\\p{L}\\p{N}_+#]|\\.[\\p{L}\\p{N}])';

  return new RegExp(`${leftBoundary}${pattern}${rightBoundary}`, 'iu');
}

const RUSSIAN_STOP_WORDS = new Set([
  'и', 'в', 'на', 'с', 'по', 'для', 'к', 'о', 'об', 'от', 'до', 'из', 'за', 'при', 'без', 'или',
]);

function isCyrillicWord(word: string): boolean {
  return /^[а-я]+$/.test(word);
}

// Inflectional-only endings (case / number / gender), preserving derivational suffixes
// so "администрирование" <-> "администрирования" is 'present', while
// "администрирование" <-> "администрировал" or "проектирование" <-> "проекте" is 'similar'.
const INFLECTION_VERB_GUARD =
  /(?:ировать|овать|евать|ывать|ивать|аться|яться|иться|еться|ться|ировал|ировала|ировали|овал|овала|овали|евал|евала|евали|ывал|ывала|ывали|ивал|ивала|ивали|ает|яет|ует|юет|ают|яют|уют|ют|ирую|ирует|ируем|ируют|ать|ять|ить|еть|уть|оть|ал|ала|али|ял|яла|яли|ил|ила|или|ел|ела|ели|ул|ула|ули)$/;

const ADJECTIVE_CASE_ENDINGS = [
  'ыми', 'ими', 'ого', 'его', 'ому', 'ему', 'ых', 'их', 'ым', 'им',
  'ую', 'юю', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ый', 'ий',
];

const NOUN_CASE_ENDINGS = [
  'ами', 'ями', 'ах', 'ях', 'ам', 'ям', 'ов', 'ев', 'ей', 'ом', 'ем', 'ой', 'ою', 'ею',
  'а', 'я', 'у', 'ю', 'ы', 'и', 'е', 'о', 'ь',
];

/**
 * Strips ONLY Russian case/number/gender inflection while preserving derivational suffixes.
 * Used to recognize "Есть" (same word in a different case or number).
 */
export function getRussianInflectionBase(word: string): string {
  const norm = normalizeText(word);
  if (!isCyrillicWord(norm) || norm.length < 4) return norm;

  // Verbal / abstract -ие nouns (администрирование, проектирование, управление, тестирование, знание)
  const ieMatch = norm.match(/^([а-я]{2,}(?:ирован|ован|еван|ен|ан))и(?:е|я|ю|ем|и|й|ям|ями|ях)$/);
  if (ieMatch && ieMatch[1].length >= 4) {
    return `${ieMatch[1]}и`;
  }

  // Abstract -ция nouns (оптимизация, интеграция, документация, автоматизация)
  const ciaMatch = norm.match(/^([а-я]{3,}ц)и(?:я|и|ю|ей|ею|й|ям|ями|ях)$/);
  if (ciaMatch) {
    return `${ciaMatch[1]}и`;
  }

  // Abstract -ость/-есть nouns (производительность, отказоустойчивость)
  const ostMatch = norm.match(/^([а-я]{3,}[ое]ст)(?:ь|и|ью|ей|ям|ями|ях)$/);
  if (ostMatch) {
    return ostMatch[1];
  }

  // Do not inflect-fold finite/past/infinitive verb forms into nouns
  if (INFLECTION_VERB_GUARD.test(norm)) {
    return norm;
  }

  // Adjectives & participles (высоконагруженный / высоконагруженных, микросервисной / микросервисная)
  for (const suffix of ADJECTIVE_CASE_ENDINGS) {
    if (norm.endsWith(suffix) && norm.length - suffix.length >= 4) {
      return norm.slice(0, norm.length - suffix.length);
    }
  }

  // Regular noun declension (команда / командой / командам, проект / проекте / проектов, база / базы / баз)
  for (const suffix of NOUN_CASE_ENDINGS) {
    if (norm.endsWith(suffix) && norm.length - suffix.length >= 3) {
      return norm.slice(0, norm.length - suffix.length);
    }
  }

  return norm;
}

// Ordered longest-first for derivational root extraction ("Похоже, проверь")
const RUSSIAN_ROOT_SUFFIXES = [
  'ирование', 'ирования', 'ированию', 'ированием', 'ировании', 'ирований',
  'ировать', 'ировал', 'ировала', 'ировали', 'ирую', 'ирует', 'ируем', 'ируют',
  'ование', 'ования', 'ованию', 'ованием', 'овании', 'ований',
  'евание', 'евания', 'евать', 'евал', 'евала', 'евали',
  'атор', 'атора', 'атору', 'атором', 'аторе', 'аторы', 'аторов', 'аторами',
  'ация', 'ации', 'ацию', 'ацией', 'аций', 'ациям', 'ациями', 'ациях',
  'яция', 'яции', 'яцию', 'яцией', 'яций',
  'ение', 'ения', 'ению', 'ением', 'ении', 'ений', 'ениям', 'ениями', 'ениях',
  'ание', 'ания', 'анию', 'анием', 'ании', 'аний', 'аниям', 'аниями', 'аниях',
  'ость', 'ости', 'остью', 'остей',
  'есть', 'ести', 'естью',
  'ывать', 'ивать', 'ывал', 'ивал', 'ывала', 'ивала', 'ывали', 'ивали', 'ывает', 'ивает', 'ываю', 'иваю',
  'аться', 'яться', 'иться', 'еться', 'ется', 'ются', 'ится', 'ятся', 'ался', 'ялся', 'ился',
  'чик', 'чика', 'чику', 'чиком', 'чики', 'чиков',
  'щик', 'щика', 'щику', 'щиком', 'щики', 'щиков',
  'тель', 'теля', 'телю', 'телем', 'тели', 'телей',
  'инг', 'инга', 'ингу', 'ингом', 'инге',
  'ский', 'ская', 'ское', 'ские', 'ских', 'ским', 'скими', 'ской',
  'ный', 'ная', 'ное', 'ные', 'ных', 'ным', 'ными', 'ной', 'ного', 'ному',
  'ами', 'ями', 'ого', 'его', 'ому', 'ему', 'ыми', 'ими', 'ую', 'юю',
  'ять', 'ать', 'ить', 'еть', 'оть', 'уть',
  'яет', 'ает', 'ует', 'юет', 'яют', 'ают', 'уют',
  'ял', 'яла', 'яли', 'ал', 'ала', 'али', 'ил', 'ила', 'или', 'ел', 'ела', 'ели', 'ул', 'ула', 'ули',
  'ах', 'ях', 'ам', 'ям', 'ом', 'ем', 'ой', 'ей', 'ов', 'ев', 'ых', 'их', 'ым', 'им',
  'ый', 'ий', 'ая', 'яя', 'ое', 'ее', 'ые', 'ие',
  'ка', 'ки', 'ку', 'ке', 'кой', 'ок', 'ек',
  'ю', 'у', 'а', 'я', 'ы', 'и', 'е', 'о', 'ь',
];

/**
 * Extracts a lightweight shared lexical root for Russian words so related derivations
 * (e.g. "администрирование" vs "администрировал", "проектирование" vs "проекте")
 * can be surfaced as "Похоже, проверь".
 */
export function stemRussianWord(word: string): string {
  const norm = normalizeText(word);
  if (!isCyrillicWord(norm) || norm.length < 4) return norm;

  // Common Russian stem vowel alternations (e.g. "разрабатывал" vs "разработка", "настраивал" vs "настройка")
  let base = norm
    .replace(/рабат(?=ыв|ал|ае|аю)/, 'работ')
    .replace(/страив/, 'стро')
    .replace(/стройк/, 'стро');

  for (const suffix of RUSSIAN_ROOT_SUFFIXES) {
    if (base.endsWith(suffix) && base.length - suffix.length >= 4) {
      base = base.slice(0, base.length - suffix.length);
      break;
    }
  }
  return base;
}

interface TokenSpan {
  raw: string;
  inflection: string;
  root: string;
  isCyrillic: boolean;
  index: number;
  length: number;
}

function tokenizeClauseWords(text: string): TokenSpan[] {
  const tokens: TokenSpan[] = [];
  const re = /[a-zа-я0-9+#._/-]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const leadingTrim = m[0].length - m[0].replace(/^[.,;:!?()[\]«»"']+/, '').length;
    const raw = m[0].replace(/^[.,;:!?()[\]«»"']+|[.,;:!?()[\]«»"']+$/g, '');
    if (!raw) continue;
    const baseIndex = m.index + leadingTrim;

    // Split compound hyphenated words where every segment is >= 2 letters (e.g. "sql-запросов", "код-ревью")
    // so "Оптимизация SQL-запросов" matches "оптимизировал SQL запросы" in both directions.
    if (raw.includes('-') && /^[a-zа-я]{2,}(?:-[a-zа-я]{2,})+$/i.test(raw)) {
      let offset = 0;
      const parts = raw.split('-');
      for (const part of parts) {
        if (part) {
          const isCyr = isCyrillicWord(part);
          tokens.push({
            raw: part,
            inflection: isCyr ? getRussianInflectionBase(part) : part,
            root: isCyr ? stemRussianWord(part) : part,
            isCyrillic: isCyr,
            index: baseIndex + offset,
            length: part.length,
          });
        }
        offset += part.length + 1;
      }
      continue;
    }

    const isCyr = isCyrillicWord(raw);
    tokens.push({
      raw,
      inflection: isCyr ? getRussianInflectionBase(raw) : raw,
      root: isCyr ? stemRussianWord(raw) : raw,
      isCyrillic: isCyr,
      index: baseIndex,
      length: raw.length,
    });
  }
  return tokens;
}

function matchStrictLatinToken(termRaw: string, resumeRaw: string): boolean {
  if (termRaw === resumeRaw) return true;
  // Allow attached version digits ("python" -> "python3" / "python3.11")
  if (/^[a-z][a-z0-9._-]*[a-z]$/.test(termRaw) && termRaw.length >= 2) {
    const re = new RegExp(`^${escapeRegExp(termRaw)}\\d+(?:\\.\\d+)*$`, 'i');
    if (re.test(resumeRaw)) return true;
  }
  // Allow dot-prefixed tech (".net" -> "asp.net")
  if (termRaw.startsWith('.')) {
    const re = new RegExp(`(^|[^.])${escapeRegExp(termRaw)}$`, 'i');
    if (re.test(resumeRaw)) return true;
  }
  return false;
}

type ClauseMatchTier = 'none' | 'present' | 'similar';

function matchRussianTokens(
  normalizedTerm: string,
  normalizedResume: string,
  mode: 'inflection' | 'root',
): { matched: boolean; index: number; length: number } {
  const termTokens = tokenizeClauseWords(normalizedTerm).filter(
    (t) => !(t.isCyrillic && RUSSIAN_STOP_WORDS.has(t.raw)),
  );
  if (termTokens.length === 0) return { matched: false, index: -1, length: 0 };

  const cyrTokens = termTokens.filter((t) => t.isCyrillic);
  // Latin / technology-only terms MUST NEVER use Russian inflection/root matching
  if (cyrTokens.length === 0) return { matched: false, index: -1, length: 0 };

  // Avoid over-matching very short single Cyrillic tokens
  if (termTokens.length === 1 && termTokens[0].raw.length < 4) {
    return { matched: false, index: -1, length: 0 };
  }
  if (mode === 'root' && termTokens.length === 1 && termTokens[0].raw.length < 5) {
    return { matched: false, index: -1, length: 0 };
  }

  const resumeTokens = tokenizeClauseWords(normalizedResume);
  if (resumeTokens.length < termTokens.length) {
    return { matched: false, index: -1, length: 0 };
  }

  const tokenMatches = (termTok: TokenSpan, resTok: TokenSpan): boolean => {
    if (termTok.isCyrillic && resTok.isCyrillic) {
      if (termTok.raw === resTok.raw) return true;
      if (termTok.inflection === resTok.inflection && termTok.inflection.length >= 3) {
        return true;
      }
      if (mode === 'root') {
        return termTok.root === resTok.root && termTok.root.length >= 4;
      }
      return false;
    }
    if (!termTok.isCyrillic && !resTok.isCyrillic) {
      return matchStrictLatinToken(termTok.raw, resTok.raw);
    }
    return false;
  };

  for (let i = 0; i < resumeTokens.length; i += 1) {
    if (!tokenMatches(termTokens[0], resumeTokens[i])) continue;

    let lastIdx = i;
    let matchedAll = true;
    for (let k = 1; k < termTokens.length; k += 1) {
      let foundNext = -1;
      const maxLookahead = Math.min(resumeTokens.length - 1, lastIdx + 3);
      for (let j = lastIdx + 1; j <= maxLookahead; j += 1) {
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
  /** True ONLY when status === 'present' ("Есть"). 'similar' ("Похоже, проверь") has matched === false. */
  matched: boolean;
  status: ResumeMatchStatus;
  matchedForm?: string;
  matchedText?: string;
  snippet?: string;
}

function buildSnippet(displayText: string, index: number, length: number): { matchedText: string; snippet: string } {
  const matchedText = displayText.slice(index, index + length).trim();
  let start = Math.max(0, index - 38);
  let end = Math.min(displayText.length, index + length + 38);

  // Expand cleanly to word boundaries for readable resume phrases
  while (start > 0 && !/\s/.test(displayText[start - 1])) {
    start -= 1;
  }
  while (end < displayText.length && !/\s/.test(displayText[end])) {
    end += 1;
  }

  const prefix = start > 0 ? '…' : '';
  const suffix = end < displayText.length ? '…' : '';
  return {
    matchedText,
    snippet: `${prefix}${displayText.slice(start, end).trim()}${suffix}`,
  };
}

/**
 * Checks a single literal term (without synonym expansion) against a prepared normalized resume.
 * Returns tier 'present' (exact, tech version, or Russian case/number inflection),
 * 'similar' (shared Russian root, different word), or 'none'.
 */
export function matchSingleTermInText(
  term: string,
  normalizedResume: string,
): { matched: boolean; tier: ClauseMatchTier; index: number; length: number } {
  if (!normalizedResume || !term.trim()) {
    return { matched: false, tier: 'none', index: -1, length: 0 };
  }
  const regex = buildTermBoundaryRegex(term);
  if (!regex) {
    return { matched: false, tier: 'none', index: -1, length: 0 };
  }
  const m = regex.exec(normalizedResume);
  if (m) {
    return { matched: true, tier: 'present', index: m.index, length: m[0].length };
  }

  const normTerm = normalizeText(term);
  const inflected = matchRussianTokens(normTerm, normalizedResume, 'inflection');
  if (inflected.matched) {
    return { matched: true, tier: 'present', index: inflected.index, length: inflected.length };
  }

  const rooted = matchRussianTokens(normTerm, normalizedResume, 'root');
  if (rooted.matched) {
    return { matched: false, tier: 'similar', index: rooted.index, length: rooted.length };
  }

  return { matched: false, tier: 'none', index: -1, length: 0 };
}

const BUILTIN_RESUME_SYNONYM_SETS: ReadonlyArray<ReadonlyArray<string>> = [
  ['Код-ревью', 'код ревью', 'ревью', 'ревью кода', 'проведение код-ревью', 'Code Review', 'Code-Review'],
  ['Nuxt.js', 'Nuxt', 'NuxtJS'],
  ['метрики', 'metrics', 'metric', 'метрика'],
];

/**
 * Collects all candidate forms for a term from configured synonym groups,
 * plus automatic spelling variants (.js <-> JS, hyphen <-> space, built-in code review forms).
 */
export function expandTermWithSynonyms(term: string, synonymGroups: SynonymGroup[]): string[] {
  const normTerm = normalizeText(term);
  const forms = new Map<string, string>();
  const addForm = (value: string) => {
    const trimmed = value.trim();
    const nv = normalizeText(trimmed);
    if (nv && !forms.has(nv)) {
      forms.set(nv, trimmed);
    }
  };

  addForm(term);

  // Built-in synonym clusters (works even if saved workspace has older synonymGroups)
  for (const cluster of BUILTIN_RESUME_SYNONYM_SETS) {
    const normCluster = cluster.map((item) => normalizeText(item));
    if (normCluster.includes(normTerm)) {
      for (const item of cluster) addForm(item);
    }
  }

  // Configured synonym groups (match exact or .js/JS spelling equivalent)
  const jsDotKey = (s: string) =>
    s.replace(/(?<![a-z0-9])([a-z][a-z0-9]{1,})[.\-\s]js(?![a-z0-9])/gi, '$1js');
  const normTermJsKey = jsDotKey(normTerm);

  for (const group of synonymGroups) {
    const normCanonical = normalizeText(group.canonical);
    const normAliases = group.aliases.map((a) => normalizeText(a));
    const matchedGroup =
      normTerm === normCanonical ||
      normAliases.includes(normTerm) ||
      normTermJsKey === jsDotKey(normCanonical) ||
      normAliases.some((a) => jsDotKey(a) === normTermJsKey);
    if (matchedGroup) {
      addForm(group.canonical);
      for (const alias of group.aliases) {
        addForm(alias);
      }
    }
  }

  // Expand spelling variants (.js <-> JS, hyphen <-> space between letters) for every collected form
  for (const existing of Array.from(forms.values())) {
    const dotJsMatch = existing.match(/^([a-z][a-z0-9]{1,})\.js$/i);
    if (dotJsMatch) {
      addForm(`${dotJsMatch[1]}JS`);
    } else {
      const compactJsMatch = existing.match(/^([a-z][a-z0-9]{1,})js$/i);
      if (compactJsMatch && compactJsMatch[1].toLowerCase() !== 'java') {
        addForm(`${compactJsMatch[1]}.js`);
      }
    }

    if (/[\p{L}]-[\p{L}]/u.test(existing)) {
      addForm(existing.replace(/(?<=[\p{L}])-(?=[\p{L}])/gu, ' '));
    }
  }

  return Array.from(forms.values());
}

/**
 * Matches a term (plus its configured synonym aliases) against a resume text
 * with three statuses:
 * - 'present' ("Есть"): exact match, Russian case/number form, synonym, or tech version (Python -> Python3, .NET -> ASP.NET)
 * - 'similar' ("Похоже, проверь"): shared Russian root, different word (e.g. "администрирование" vs "администрировал")
 * - 'absent' ("Нет"): everything else
 * Emails and URLs are ignored before matching; Latin/tech tokens are compared strictly.
 */
export function matchTermInResume(
  term: string,
  resumeText: string,
  synonymGroups: SynonymGroup[] = [],
): ResumeMatchResult {
  const { display, normalized } = prepareResumeForSearch(resumeText);
  if (!normalized) {
    return { matched: false, status: 'absent' };
  }

  const candidates = expandTermWithSynonyms(term, synonymGroups);
  let bestSimilar: ResumeMatchResult | null = null;

  for (const candidate of candidates) {
    const res = matchSingleTermInText(candidate, normalized);
    if (res.tier === 'present') {
      const { matchedText, snippet } = buildSnippet(display, res.index, res.length);
      return {
        matched: true,
        status: 'present',
        matchedForm: candidate,
        matchedText,
        snippet,
      };
    }
    if (res.tier === 'similar' && !bestSimilar) {
      const { matchedText, snippet } = buildSnippet(display, res.index, res.length);
      bestSimilar = {
        matched: false,
        status: 'similar',
        matchedForm: candidate,
        matchedText,
        snippet,
      };
    }
  }

  if (bestSimilar) {
    return bestSimilar;
  }

  return { matched: false, status: 'absent' };
}

/**
 * Strips leading/trailing snippet ellipses and normalizes whitespace in a saved resume phrase.
 */
export function cleanResumePhrase(phrase: string): string {
  return phrase
    .replace(/^[….\s]+/, '')
    .replace(/[…\s]+$/, '')
    .replace(/[\u00A0\t\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Checks whether a previously matched resume phrase still exists in the current resume text
 * (case-insensitive, ё/е-agnostic, whitespace-normalized, ignoring emails and URLs).
 */
export function isPhrasePresentInResume(phrase: string, resumeText: string): boolean {
  const cleanedPhrase = cleanResumePhrase(phrase);
  if (!cleanedPhrase || !resumeText.trim()) {
    return false;
  }
  const normalizedPhrase = prepareResumeForSearch(cleanedPhrase).normalized;
  if (!normalizedPhrase) {
    return false;
  }
  const normalizedResume = prepareResumeForSearch(resumeText).normalized;
  if (!normalizedResume) {
    return false;
  }
  return normalizedResume.includes(normalizedPhrase);
}

/**
 * Keeps only manual overrides whose saved resume phrase is still present in the current resume text.
 */
export function pruneStaleResumeOverrides(
  overrides: Record<string, ResumeMatchOverrideEntry> | undefined,
  resumeText: string,
): Record<string, ResumeMatchOverrideEntry> {
  const result: Record<string, ResumeMatchOverrideEntry> = {};
  if (!overrides || !resumeText.trim()) {
    return result;
  }
  for (const [key, entry] of Object.entries(overrides)) {
    const cleanKey = key.trim();
    if (!cleanKey || !entry || (entry.decision !== 'present' && entry.decision !== 'absent')) {
      continue;
    }
    const cleanedPhrase = cleanResumePhrase(entry.phrase || '');
    if (!cleanedPhrase) continue;
    if (isPhrasePresentInResume(cleanedPhrase, resumeText)) {
      result[cleanKey] = {
        decision: entry.decision,
        phrase: cleanedPhrase,
      };
    }
  }
  return result;
}


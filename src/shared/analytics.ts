import { extractConversationalAtsKeywords } from './atsKeywords';
import {
  consolidateVacancyKeywords,
  isShortAmbiguousTermAllowed,
  resolveCanonicalKeywordGroup,
} from './grounding';
import { getRussianInflectionBase, isPhrasePresentInResume, matchTermInResume, normalizeDashes, normalizeText } from './matcher';
import type {
  AggregatedKeyword,
  AggregatedTag,
  AnalyticsSummary,
  ExtractedKeyword,
  GradeStatRow,
  KeywordGroup,
  KeywordOrigin,
  ResumeMatchOverride,
  ResumeMatchOverrideEntry,
  ResumeMatchStatus,
  SynonymGroup,
  TitlePatternRow,
  TitleStatRow,
  TitleStatistics,
  Vacancy,
} from './types';

const ATOMIC_SLASH_TERMS = new Set([
  'ci/cd',
  'ui/ux',
  'ux/ui',
  'tcp/ip',
  'http/https',
  'b2b/b2c',
  'a/b-тестирование',
  'a/b тестирование',
  'a/b',
  'pl/sql',
  't/sql',
  'c/c++',
  'i/o',
  'r&d',
  '24/7',
  '24/7/365',
  'async/await',
]);

const ATOMIC_SLASH_TERMS_LIST = Array.from(ATOMIC_SLASH_TERMS).sort((a, b) => b.length - a.length);

function stripLeadingListMarker(value: string): string {
  let out = value.trim();
  let prev = '';
  while (out !== prev) {
    prev = out;
    // Strip only explicit list markers: "1. ", "2) ", "• ", "· ", "- ", "– ", "— ", "* "
    out = out
      .replace(/^\d+[.)]\s+/, '')
      .replace(/^[•·]\s*/, '')
      .replace(/^[-–—*]\s+/, '')
      .trim();
  }
  return out;
}

function splitPreservingAtomicSlashTerms(term: string): string[] {
  if (!term.includes('/')) return [term];
  const norm = normalizeText(term);
  if (ATOMIC_SLASH_TERMS.has(norm)) return [term];

  // Temporarily mask known atomic slash terms (e.g. "TCP/IP" inside "TCP/IP стек")
  const tokens: string[] = [];
  let masked = term;
  for (const atomic of ATOMIC_SLASH_TERMS_LIST) {
    if (!atomic.includes('/')) continue;
    const escaped = atomic.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![\\p{L}\\p{N}_])${escaped}(?![\\p{L}\\p{N}_])`, 'giu');
    masked = masked.replace(re, (match) => {
      const idx = tokens.length;
      tokens.push(match);
      return `__ATOMIC_SLASH_${idx}__`;
    });
  }

  // If no non-atomic slashes remain, keep the full phrase intact (e.g. "TCP/IP стек")
  if (!masked.includes('/')) {
    return [term];
  }

  const slashParts = masked
    .split(/\s*\/\s*/)
    .map((part) =>
      part
        .replace(/__ATOMIC_SLASH_(\d+)__/g, (_, i: string) => tokens[Number(i)] ?? '')
        .trim(),
    )
    .filter(Boolean);

  if (slashParts.length > 1 && slashParts.every((s) => s.length >= 2 && s.length <= 40)) {
    return slashParts;
  }
  return [term];
}

/**
 * Ensures strictly one keyword/phrase per cell.
 * Splits accidental comma/semicolon/bullet lists emitted by AI or manual paste,
 * strips only list markers ("• ", "- ", "1. ", "2) "), and preserves terms like
 * "1С", ".NET", "44-ФЗ", "3D", and atomic slash terms like "CI/CD", "TCP/IP стек".
 */
export function splitAtomicTerms(raw: string): string[] {
  const trimmed = stripLeadingListMarker(normalizeDashes(raw));
  if (!trimmed) return [];

  // Split by semicolon, newline, or comma outside parentheses
  const parts: string[] = [];
  let current = '';
  let depth = 0;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === '(' || ch === '[') depth += 1;
    else if (ch === ')' || ch === ']') depth = Math.max(0, depth - 1);

    if (depth === 0 && (ch === ',' || ch === ';' || ch === '\n')) {
      if (current.trim()) parts.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());

  const result: string[] = [];
  for (const part of parts) {
    const clean = stripLeadingListMarker(part).replace(/[.;,\s]+$/, '').trim();
    if (!clean) continue;

    for (const sp of splitPreservingAtomicSlashTerms(clean)) {
      if (sp) result.push(sp);
    }
  }

  return result;
}

function mergeKeywordOrigins(a?: KeywordOrigin, b?: KeywordOrigin): KeywordOrigin | undefined {
  if (!a) return b;
  if (!b) return a;
  if (a === b) return a;
  return 'both';
}

/**
 * Normalizes and explodes extracted AI keywords so every entry is atomic (1 term per cell),
 * and enforces a single canonical group per term within a vacancy.
 */
export function sanitizeExtractedKeywords(items: ExtractedKeyword[]): ExtractedKeyword[] {
  const seen = new Map<string, ExtractedKeyword>();

  for (const item of items) {
    if (!item || typeof item.term !== 'string') continue;
    const rawGroup: KeywordGroup =
      item.group === 'technologies' ||
      item.group === 'tasks' ||
      item.group === 'domain' ||
      item.group === 'soft_skills' ||
      item.group === 'conditions'
        ? item.group
        : 'technologies';
    const validLevel = item.level === 'plus' ? 'plus' : 'required';

    const split = splitAtomicTerms(item.term);
    for (const term of split) {
      if (term.length < 1 || term.length > 120) continue;
      const validGroup = resolveCanonicalKeywordGroup(term, rawGroup);
      const key = canonicalizeTermKey(term) || normalizeText(term);
      const existing = seen.get(key);
      if (!existing) {
        seen.set(key, { term, group: validGroup, level: validLevel, origin: item.origin });
      } else {
        if (existing.level === 'plus' && validLevel === 'required') {
          existing.level = 'required';
        }
        existing.group = resolveCanonicalKeywordGroup(existing.term, existing.group);
        existing.origin = mergeKeywordOrigins(existing.origin, item.origin);
      }
    }
  }

  return consolidateVacancyKeywords(Array.from(seen.values()));
}

const BUILTIN_CANONICAL_ALIASES: ReadonlyMap<string, string> = new Map([
  ['ревью', 'Код-ревью'],
  ['ревью кода', 'Код-ревью'],
  ['код ревью', 'Код-ревью'],
  ['код-ревью', 'Код-ревью'],
  ['code review', 'Код-ревью'],
  ['code-review', 'Код-ревью'],
  ['проведение код-ревью', 'Код-ревью'],
  ['проведение код ревью', 'Код-ревью'],
  ['nuxt', 'Nuxt.js'],
  ['nuxtjs', 'Nuxt.js'],
  ['nuxt.js', 'Nuxt.js'],
]);

/**
 * Produces a canonical comparison key that folds:
 * - case and ё/е differences
 * - Unicode dashes and spaces around "/"
 * - JS framework ".js" / "-js" / " js" / "js" spellings ("Nest.js" == "NestJS", "Node.js" == "NodeJS")
 * - Nuxt <-> Nuxt.js and metrics <-> метрики
 * - internal letter-to-letter hyphens ("код-ревью" == "код ревью", "SQL-запросы" == "SQL запросы")
 * - Russian case/number inflections on Cyrillic words ("Интеграция с X" == "Интеграции с X")
 * while keeping distinct technologies ("Java" vs "JavaScript", "C" vs "C++" vs "C#", "SQL" vs "PostgreSQL") strictly separate.
 */
export function canonicalizeTermKey(rawTerm: string): string {
  let s = normalizeText(rawTerm);
  if (!s) return '';

  s = s
    .replace(/\s*\/\s*/g, '/')
    .replace(/\bback[\s-]+end\b/g, 'backend')
    .replace(/\bfront[\s-]+end\b/g, 'frontend')
    .replace(/\bfull[\s-]+stack\b/g, 'fullstack')
    .replace(/\bhigh[\s-]+load\b/g, 'highload')
    .replace(/\bon[\s-]+call\b/g, 'oncall')
    .replace(/\bci[\s-]+cd\b/g, 'ci/cd')
    // Fold ".js" / "-js" / " js" suffixes on >=2-char Latin names ("nest.js" -> "nestjs", "node.js" -> "nodejs")
    .replace(/(?<![a-z0-9])([a-z][a-z0-9]{1,})[.\-\s]js(?![a-z0-9])/g, '$1js')
    // Fold hyphens between letters to spaces ("код-ревью" -> "код ревью", preserving "44-фз")
    .replace(/(?<=[\p{L}])-(?=[\p{L}])/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (s === 'nuxt') return 'nuxtjs';
  if (s === 'metrics' || s === 'metric' || s === 'метрика' || s === 'метрики') return 'метрики';

  const tokens = s.split(' ').map((tok) => {
    if (tok === 'со') return 'с';
    if (tok === 'во') return 'в';
    if (/^[а-я]+$/.test(tok) && tok.length >= 4) {
      return getRussianInflectionBase(tok);
    }
    return tok;
  });

  return tokens.join(' ');
}

/**
 * Normalizes leading inflected Russian phrase heads to singular nominative initial form
 * (e.g. "Интеграции с 1С" -> "Интеграция с 1С", "Оптимизации SQL-запросов" -> "Оптимизация SQL-запросов")
 * without touching standalone plural terms like "Микросервисы", "Метрики", "Логи".
 */
function normalizePhraseHeadToInitialForm(label: string): string {
  const trimmed = label.trim();
  if (!trimmed.includes(' ')) return trimmed;

  const firstSpace = trimmed.indexOf(' ');
  const head = trimmed.slice(0, firstSpace);
  const rest = trimmed.slice(firstSpace);

  // Abstract -ция nouns in plural/oblique form ("Интеграции с X", "Оптимизации запросов", "Автоматизации тестов")
  const ciaMatch = head.match(/^([А-ЯЁа-яё]{3,}ц)и(?:и|ю|ей|й|ям|ями|ях)$/);
  if (ciaMatch) {
    return `${ciaMatch[1]}ия${rest}`;
  }

  // Common verbal -ие nouns in oblique form ("Администрирования Linux", "Проектирования систем")
  const ieMatch = head.match(/^([А-ЯЁа-яё]{3,}(?:ирован|ован|еван|ен|ан))и(?:я|ю|ем|и|й|ям|ями|ях)$/);
  if (ieMatch) {
    return `${ieMatch[1]}ие${rest}`;
  }

  // "Поддержки пользователей" / "Поддержкой пользователей" -> "Поддержка пользователей"
  const podMatch = head.match(/^(поддержк)(?:и|у|ой|е)$/i);
  if (podMatch) {
    return `${podMatch[1]}а${rest}`;
  }

  return trimmed;
}

/**
 * Resolves a term to its canonical synonym display label and canonical aggregation key.
 */
export function resolveSynonym(
  rawTerm: string,
  synonymGroups: SynonymGroup[],
): { key: string; display: string; isCanonical: boolean } {
  const clean = rawTerm.trim();
  const norm = normalizeText(clean);
  const canonKey = canonicalizeTermKey(clean);

  // 1. User-configured synonym groups take highest priority (exact OR canonical spelling match)
  for (const group of synonymGroups) {
    const canonicalTrimmed = group.canonical.trim();
    const normCanonical = normalizeText(canonicalTrimmed);
    const groupCanonKey = canonicalizeTermKey(canonicalTrimmed);
    if (!normCanonical || !groupCanonKey) continue;

    if (norm === normCanonical || canonKey === groupCanonKey) {
      return { key: groupCanonKey, display: canonicalTrimmed, isCanonical: true };
    }
    for (const alias of group.aliases) {
      const normAlias = normalizeText(alias);
      if (normAlias === norm || canonicalizeTermKey(alias) === canonKey) {
        return { key: groupCanonKey, display: canonicalTrimmed, isCanonical: true };
      }
    }
  }

  // 2. Built-in canonical aliases (e.g. "ревью" -> "Код-ревью")
  const builtinDisplay = BUILTIN_CANONICAL_ALIASES.get(norm) ?? BUILTIN_CANONICAL_ALIASES.get(canonKey);
  if (builtinDisplay) {
    return {
      key: canonicalizeTermKey(builtinDisplay),
      display: builtinDisplay,
      isCanonical: true,
    };
  }

  return {
    key: canonKey || norm,
    display: normalizePhraseHeadToInitialForm(clean),
    isCanonical: false,
  };
}

function buildStopWordSet(stopWords: string[], synonymGroups: SynonymGroup[]): Set<string> {
  const set = new Set<string>();
  for (const sw of stopWords) {
    const norm = normalizeText(sw);
    if (!norm) continue;
    set.add(norm);
    const canon = canonicalizeTermKey(sw);
    if (canon) set.add(canon);
    const resolved = resolveSynonym(sw, synonymGroups);
    set.add(resolved.key);
  }
  return set;
}

function scoreDisplayLabel(label: string): number {
  let score = 0;
  // Prefer singular nominative Russian initial forms over plural/oblique forms
  const firstWord = label.split(/\s+/)[0] ?? '';
  if (/[А-ЯЁа-яё]/.test(firstWord)) {
    if (/(?:ция|ние|ость|есть|ка|изм|инг|анализ)$/i.test(firstWord)) score += 6;
    if (/(?:ции|ний|ями|ами|ах|ях|ов|ев)$/i.test(firstWord)) score -= 4;
  }
  // Prefer intentional capitalization ("NestJS", "Nest.js", "Рефакторинг") over all-lowercase
  if (/[A-ZА-ЯЁ]/.test(label)) score += 3;
  // Prefer clean mixed-case or capitalized form over ALL-CAPS Russian words
  if (/^[А-ЯЁ\s-]+$/.test(label) && label.length > 4) score -= 2;
  // Slight preference for ".js" notation when tied ("Nest.js" vs "NestJS")
  if (/\.js$/i.test(label)) score += 1;
  return score;
}

/**
 * Picks the best representative display label when merging raw variants:
 * prefers higher frequency, and breaks ties (or inflected vs initial Russian forms)
 * toward singular nominative & proper capitalization.
 */
function pickDisplayLabel(counts: Map<string, number>, fallback: string): string {
  let best = fallback;
  let bestCount = -1;
  let bestScore = -Infinity;
  for (const [label, count] of counts.entries()) {
    const styleScore = scoreDisplayLabel(label);
    if (count > bestCount || (count === bestCount && styleScore > bestScore)) {
      bestCount = count;
      bestScore = styleScore;
      best = label;
    }
  }
  return best;
}

export function computeTitleStatistics(vacancies: Vacancy[]): TitleStatistics {
  const total = vacancies.length;
  if (total === 0) {
    return {
      totalVacancies: 0,
      exactTitles: [],
      grades: [],
      commonPatterns: [],
      recommendedHeadlines: [],
    };
  }

  const titleBuckets = new Map<
    string,
    { displayCounts: Map<string, number>; vacancyIds: Set<string> }
  >();

  const gradeDefs: Array<{ label: string; regex: RegExp }> = [
    { label: 'Team Lead / Tech Lead', regex: /(?:team\s*lead|tech\s*lead|тимлид|техлид|руководитель\s+группы|руководитель\s+команды)/i },
    { label: 'Lead / Ведущий', regex: /(?:\blead\b|ведущ(?:ий|ая)|главн(?:ый|ая)|principal|staff)/i },
    { label: 'Senior / Старший', regex: /(?:\bsenior\b|старш(?:ий|ая)|сеньор|синьор)/i },
    { label: 'Middle / Мидл', regex: /(?:\bmiddle\b|мидд?л)/i },
    { label: 'Junior / Младший', regex: /(?:\bjunior\b|младш(?:ий|ая)|стажер|стажёр|intern)/i },
  ];

  const gradeCounts = new Map<string, number>();
  const phraseCounts = new Map<string, { displayCounts: Map<string, number>; vacancyIds: Set<string> }>();

  const titleStopTokens = new Set([
    'в', 'на', 'по', 'для', 'с', 'и', 'или', 'из', 'от', 'до', 'удаленно', 'удалённо',
    'remote', 'office', 'офис', 'гибрид', 'москва', 'спб', 'команду', 'проект',
  ]);

  for (const v of vacancies) {
    const rawTitle = (v.title || '').trim();
    if (!rawTitle) continue;

    // Clean parenthetical location/remote notes for exact title grouping
    const cleanedTitle = rawTitle
      .replace(/\s*\((?:удалённо|удаленно|remote|гибрид|офис|москва|спб)[^)]*\)/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
    const normTitle = normalizeText(cleanedTitle);

    let bucket = titleBuckets.get(normTitle);
    if (!bucket) {
      bucket = { displayCounts: new Map(), vacancyIds: new Set() };
      titleBuckets.set(normTitle, bucket);
    }
    bucket.displayCounts.set(cleanedTitle, (bucket.displayCounts.get(cleanedTitle) ?? 0) + 1);
    bucket.vacancyIds.add(v.id);

    // Grade detection
    let matchedAnyGrade = false;
    for (const def of gradeDefs) {
      if (def.regex.test(rawTitle)) {
        gradeCounts.set(def.label, (gradeCounts.get(def.label) ?? 0) + 1);
        matchedAnyGrade = true;
      }
    }
    if (!matchedAnyGrade) {
      gradeCounts.set('Без указания грейда', (gradeCounts.get('Без указания грейда') ?? 0) + 1);
    }

    // Core patterns (unigrams and bigrams from title)
    const tokens = cleanedTitle
      .replace(/[()[\],.;:/\\|«»"]/g, ' ')
      .split(/\s+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2 && !titleStopTokens.has(normalizeText(t)));

    const seenInVacancy = new Set<string>();
    for (let i = 0; i < tokens.length; i += 1) {
      const uni = tokens[i];
      const normUni = normalizeText(uni);
      if (!seenInVacancy.has(normUni)) {
        seenInVacancy.add(normUni);
        const pb = phraseCounts.get(normUni) ?? { displayCounts: new Map(), vacancyIds: new Set() };
        pb.displayCounts.set(uni, (pb.displayCounts.get(uni) ?? 0) + 1);
        pb.vacancyIds.add(v.id);
        phraseCounts.set(normUni, pb);
      }

      if (i + 1 < tokens.length) {
        const bi = `${tokens[i]} ${tokens[i + 1]}`;
        const normBi = normalizeText(bi);
        if (!seenInVacancy.has(normBi)) {
          seenInVacancy.add(normBi);
          const pb = phraseCounts.get(normBi) ?? { displayCounts: new Map(), vacancyIds: new Set() };
          pb.displayCounts.set(bi, (pb.displayCounts.get(bi) ?? 0) + 1);
          pb.vacancyIds.add(v.id);
          phraseCounts.set(normBi, pb);
        }
      }
    }
  }

  const exactTitles: TitleStatRow[] = Array.from(titleBuckets.entries())
    .map(([normalized, data]) => ({
      title: pickDisplayLabel(data.displayCounts, normalized),
      normalized,
      count: data.vacancyIds.size,
      share: Math.round((data.vacancyIds.size / total) * 1000) / 10,
      vacancyIds: Array.from(data.vacancyIds),
    }))
    .sort((a, b) => b.count - a.count || a.title.localeCompare(b.title, 'ru'));

  const grades: GradeStatRow[] = Array.from(gradeCounts.entries())
    .map(([grade, count]) => ({
      grade,
      count,
      share: Math.round((count / total) * 1000) / 10,
    }))
    .sort((a, b) => b.count - a.count || a.grade.localeCompare(b.grade, 'ru'));

  const commonPatterns: TitlePatternRow[] = Array.from(phraseCounts.entries())
    .map(([norm, data]) => ({
      phrase: pickDisplayLabel(data.displayCounts, norm),
      count: data.vacancyIds.size,
      share: Math.round((data.vacancyIds.size / total) * 1000) / 10,
    }))
    .filter((p) => p.count >= (total >= 3 ? 2 : 1))
    .sort((a, b) => b.count - a.count || b.phrase.split(' ').length - a.phrase.split(' ').length || a.phrase.localeCompare(b.phrase, 'ru'))
    .slice(0, 15);

  const recommendedHeadlines = exactTitles.slice(0, 5).map((t) => t.title);

  return {
    totalVacancies: total,
    exactTitles,
    grades,
    commonPatterns,
    recommendedHeadlines,
  };
}

function resolveActiveOverride(
  overrides: Record<string, ResumeMatchOverrideEntry>,
  key: string,
  term: string,
  aliases: Iterable<string>,
  resumeText: string,
): ResumeMatchOverride | undefined {
  if (!resumeText.trim()) return undefined;

  const candidates: Array<ResumeMatchOverrideEntry | undefined> = [
    overrides[key],
    overrides[normalizeText(term)],
  ];
  for (const alias of aliases) {
    candidates.push(overrides[normalizeText(alias)]);
    candidates.push(overrides[canonicalizeTermKey(alias)]);
  }

  for (const entry of candidates) {
    if (!entry || !entry.phrase || !entry.phrase.trim()) continue;
    if (isPhrasePresentInResume(entry.phrase, resumeText)) {
      return entry.decision;
    }
  }
  return undefined;
}

/**
 * Aggregates two-column analytics:
 * 1) Extracted keywords/phrases from vacancy descriptions (AI analysis + conversational ATS complement)
 * 2) hh.ru key skill tags
 * Applies stop-words, synonym merging with per-vacancy deduplication, and token-boundary resume matching.
 */
export function computeAnalytics(
  vacancies: Vacancy[],
  resumeText: string,
  stopWords: string[],
  synonymGroups: SynonymGroup[],
  resumeMatchOverrides: Record<string, ResumeMatchOverrideEntry> = {},
): AnalyticsSummary {
  const hasResume = resumeText.trim().length > 0;
  const totalVacancies = vacancies.length;
  const analyzedVacancies = vacancies.filter((v) => v.analysisStatus === 'done').length;
  const pendingVacancies = vacancies.filter((v) => v.analysisStatus === 'pending').length;
  const failedVacancies = vacancies.filter((v) => v.analysisStatus === 'failed').length;
  const vacanciesWithTags = vacancies.filter((v) => v.keySkills.length > 0).length;

  const totalDroppedHallucinated = vacancies.reduce(
    (sum, v) => sum + (v.droppedHallucinatedCount ?? 0),
    0,
  );

  const stopSet = buildStopWordSet(stopWords, synonymGroups);

  // --- Column 1: Keywords extracted from vacancy descriptions ---
  interface KeywordAcc {
    displayCounts: Map<string, number>;
    canonicalHint?: string;
    groupCounts: Record<KeywordGroup, number>;
    requiredVacancies: Set<string>;
    plusVacancies: Set<string>;
    allVacancies: Set<string>;
    aliases: Set<string>;
    origin?: KeywordOrigin;
  }

  const kwMap = new Map<string, KeywordAcc>();

  for (const vacancy of vacancies) {
    if (vacancy.analysisStatus !== 'done') continue;

    // Deduplicate terms within a single vacancy AFTER consolidation & synonym resolution
    const perVacancy = new Map<
      string,
      {
        display: string;
        rawTerms: Set<string>;
        group: KeywordGroup;
        level: 'required' | 'plus';
        isCanonical: boolean;
        origin: KeywordOrigin;
      }
    >();

    const hasDesc = Boolean(vacancy.description && vacancy.description.trim());
    const consolidatedVacancyItems = consolidateVacancyKeywords(
      vacancy.extractedKeywords.flatMap((rawItem) =>
        splitAtomicTerms(rawItem.term).map((atomic) => ({
          term: atomic,
          group: resolveCanonicalKeywordGroup(atomic, rawItem.group),
          level: rawItem.level,
          origin: rawItem.origin ?? ('ai' as KeywordOrigin),
        })),
      ),
    );

    for (const item of consolidatedVacancyItems) {
      if (hasDesc && !isShortAmbiguousTermAllowed(item.term, vacancy.description)) {
        continue;
      }
      const resolved = resolveSynonym(item.term, synonymGroups);
      if (!resolved.key || stopSet.has(resolved.key) || stopSet.has(normalizeText(item.term))) {
        continue;
      }
      const resolvedGroup = resolveCanonicalKeywordGroup(resolved.display, item.group);
      const itemOrigin: KeywordOrigin = item.origin ?? 'ai';
      const existing = perVacancy.get(resolved.key);
      const isCanonical = resolved.isCanonical;
      if (!existing) {
        perVacancy.set(resolved.key, {
          display: resolved.display,
          rawTerms: new Set([item.term.trim()]),
          group: resolvedGroup,
          level: item.level,
          isCanonical,
          origin: itemOrigin,
        });
      } else {
        existing.rawTerms.add(item.term.trim());
        existing.origin = mergeKeywordOrigins(existing.origin, itemOrigin) ?? existing.origin;
        if (isCanonical && !existing.isCanonical) {
          existing.display = resolved.display;
          existing.isCanonical = true;
        }
        if (existing.level === 'plus' && item.level === 'required') {
          existing.level = 'required';
        }
      }
    }

    // Complement with everyday/conversational ATS keywords found in description and mark shared matches as 'both'
    for (const atsItem of extractConversationalAtsKeywords(vacancy.description)) {
      if (hasDesc && !isShortAmbiguousTermAllowed(atsItem.term, vacancy.description)) {
        continue;
      }
      const resolved = resolveSynonym(atsItem.term, synonymGroups);
      if (!resolved.key || stopSet.has(resolved.key) || stopSet.has(normalizeText(atsItem.term))) {
        continue;
      }
      const existing = perVacancy.get(resolved.key);
      if (!existing) {
        perVacancy.set(resolved.key, {
          display: resolved.display,
          rawTerms: new Set([atsItem.term]),
          group: resolveCanonicalKeywordGroup(resolved.display, atsItem.group),
          level: atsItem.level,
          isCanonical: resolved.isCanonical,
          origin: 'ats',
        });
      } else {
        existing.rawTerms.add(atsItem.term);
        existing.origin = mergeKeywordOrigins(existing.origin, 'ats') ?? existing.origin;
      }
    }

    for (const [key, item] of perVacancy.entries()) {
      let acc = kwMap.get(key);
      if (!acc) {
        acc = {
          displayCounts: new Map(),
          canonicalHint: item.isCanonical ? item.display : undefined,
          groupCounts: { technologies: 0, tasks: 0, domain: 0, soft_skills: 0, conditions: 0 },
          requiredVacancies: new Set(),
          plusVacancies: new Set(),
          allVacancies: new Set(),
          aliases: new Set(),
          origin: item.origin,
        };
        kwMap.set(key, acc);
      } else {
        acc.origin = mergeKeywordOrigins(acc.origin, item.origin);
      }
      if (item.isCanonical) acc.canonicalHint = item.display;
      acc.displayCounts.set(item.display, (acc.displayCounts.get(item.display) ?? 0) + 1);
      acc.groupCounts[item.group] = (acc.groupCounts[item.group] ?? 0) + 1;
      acc.allVacancies.add(vacancy.id);
      if (item.level === 'required') {
        acc.requiredVacancies.add(vacancy.id);
      } else {
        acc.plusVacancies.add(vacancy.id);
      }
      for (const rawT of item.rawTerms) {
        acc.aliases.add(rawT);
      }
    }
  }

  const denomKeywords = Math.max(analyzedVacancies, 1);
  const textKeywords: AggregatedKeyword[] = Array.from(kwMap.entries())
    .map(([key, acc]) => {
      const term = acc.canonicalHint ?? pickDisplayLabel(acc.displayCounts, key);
      // Dominant group
      let dominantGroup: KeywordGroup = 'technologies';
      let maxGroupCount = -1;
      (Object.keys(acc.groupCounts) as KeywordGroup[]).forEach((g) => {
        if (acc.groupCounts[g] > maxGroupCount) {
          maxGroupCount = acc.groupCounts[g];
          dominantGroup = g;
        }
      });
      dominantGroup = resolveCanonicalKeywordGroup(term, dominantGroup);

      const match = matchTermInResume(term, resumeText, synonymGroups);
      const override = hasResume
        ? resolveActiveOverride(resumeMatchOverrides, key, term, acc.aliases, resumeText)
        : undefined;
      const effectiveStatus: ResumeMatchStatus = override ?? match.status;
      return {
        key,
        term,
        group: dominantGroup,
        groupBreakdown: acc.groupCounts,
        requiredCount: acc.requiredVacancies.size,
        plusCount: acc.plusVacancies.size,
        vacancyCount: acc.allVacancies.size,
        vacancyShare: Math.round((acc.allVacancies.size / denomKeywords) * 1000) / 10,
        vacancyIds: Array.from(acc.allVacancies),
        aliasesMatched: Array.from(acc.aliases).filter((a) => normalizeText(a) !== normalizeText(term)),
        origin: acc.origin ?? 'ai',
        inResume: effectiveStatus === 'present',
        resumeStatus: effectiveStatus,
        autoResumeStatus: match.status,
        matchedByAlias: match.matchedForm,
        resumeSnippet: match.snippet,
        resumeMatchedText: match.matchedText,
        resumeOverride: override,
      };
    })
    .sort(
      (a, b) =>
        b.vacancyCount - a.vacancyCount ||
        b.requiredCount - a.requiredCount ||
        a.term.localeCompare(b.term, 'ru'),
    );

  // --- Column 2: hh.ru Key Skill Tags ---
  interface TagAcc {
    displayCounts: Map<string, number>;
    canonicalHint?: string;
    vacancies: Set<string>;
    aliases: Set<string>;
  }

  const tagMap = new Map<string, TagAcc>();
  for (const vacancy of vacancies) {
    const seenTagsInVacancy = new Map<string, { display: string; raw: Set<string>; isCanonical: boolean }>();
    for (const rawTag of vacancy.keySkills) {
      const clean = rawTag.trim();
      if (!clean) continue;
      const resolved = resolveSynonym(clean, synonymGroups);
      if (!resolved.key || stopSet.has(resolved.key) || stopSet.has(normalizeText(clean))) {
        continue;
      }
      const isCanonical = resolved.isCanonical;
      const entry = seenTagsInVacancy.get(resolved.key);
      if (!entry) {
        seenTagsInVacancy.set(resolved.key, {
          display: resolved.display,
          raw: new Set([clean]),
          isCanonical,
        });
      } else {
        entry.raw.add(clean);
        if (isCanonical && !entry.isCanonical) {
          entry.display = resolved.display;
          entry.isCanonical = true;
        }
      }
    }

    for (const [key, item] of seenTagsInVacancy.entries()) {
      let acc = tagMap.get(key);
      if (!acc) {
        acc = {
          displayCounts: new Map(),
          canonicalHint: item.isCanonical ? item.display : undefined,
          vacancies: new Set(),
          aliases: new Set(),
        };
        tagMap.set(key, acc);
      }
      if (item.isCanonical) acc.canonicalHint = item.display;
      acc.displayCounts.set(item.display, (acc.displayCounts.get(item.display) ?? 0) + 1);
      acc.vacancies.add(vacancy.id);
      for (const r of item.raw) {
        acc.aliases.add(r);
      }
    }
  }

  const denomTags = Math.max(totalVacancies, 1);
  const hhTags: AggregatedTag[] = Array.from(tagMap.entries())
    .map(([key, acc]) => {
      const tag = acc.canonicalHint ?? pickDisplayLabel(acc.displayCounts, key);
      const match = matchTermInResume(tag, resumeText, synonymGroups);
      const override = hasResume
        ? resolveActiveOverride(resumeMatchOverrides, key, tag, acc.aliases, resumeText)
        : undefined;
      const effectiveStatus: ResumeMatchStatus = override ?? match.status;
      return {
        key,
        tag,
        vacancyCount: acc.vacancies.size,
        vacancyShare: Math.round((acc.vacancies.size / denomTags) * 1000) / 10,
        vacancyIds: Array.from(acc.vacancies),
        aliasesMatched: Array.from(acc.aliases).filter((a) => normalizeText(a) !== normalizeText(tag)),
        inResume: effectiveStatus === 'present',
        resumeStatus: effectiveStatus,
        autoResumeStatus: match.status,
        matchedByAlias: match.matchedForm,
        resumeSnippet: match.snippet,
        resumeMatchedText: match.matchedText,
        resumeOverride: override,
      };
    })
    .sort((a, b) => b.vacancyCount - a.vacancyCount || a.tag.localeCompare(b.tag, 'ru'));

  return {
    totalVacancies,
    analyzedVacancies,
    pendingVacancies,
    failedVacancies,
    vacanciesWithTags,
    totalDroppedHallucinated,
    isIncomplete: pendingVacancies > 0 || failedVacancies > 0,
    textKeywords,
    hhTags,
    titleStats: computeTitleStatistics(vacancies),
  };
}

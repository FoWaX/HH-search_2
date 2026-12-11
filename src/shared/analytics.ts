import { extractConversationalAtsKeywords } from './atsKeywords';
import { isPhrasePresentInResume, matchTermInResume, normalizeText } from './matcher';
import type {
  AggregatedKeyword,
  AggregatedTag,
  AnalyticsSummary,
  ExtractedKeyword,
  GradeStatRow,
  KeywordGroup,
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
  const trimmed = stripLeadingListMarker(raw);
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

/**
 * Normalizes and explodes extracted AI keywords so every entry is atomic (1 term per cell).
 */
export function sanitizeExtractedKeywords(items: ExtractedKeyword[]): ExtractedKeyword[] {
  const seen = new Map<string, ExtractedKeyword>();

  for (const item of items) {
    if (!item || typeof item.term !== 'string') continue;
    const validGroup: KeywordGroup =
      item.group === 'technologies' ||
      item.group === 'tasks' ||
      item.group === 'domain' ||
      item.group === 'soft_skills'
        ? item.group
        : 'technologies';
    const validLevel = item.level === 'plus' ? 'plus' : 'required';

    const split = splitAtomicTerms(item.term);
    for (const term of split) {
      if (term.length < 1 || term.length > 120) continue;
      const key = `${normalizeText(term)}::${validGroup}`;
      const existing = seen.get(key);
      if (!existing) {
        seen.set(key, { term, group: validGroup, level: validLevel });
      } else if (existing.level === 'plus' && validLevel === 'required') {
        // Required takes precedence over plus within the same vacancy
        existing.level = 'required';
      }
    }
  }

  return Array.from(seen.values());
}

/**
 * Resolves a term to its canonical synonym display label and normalized key.
 */
export function resolveSynonym(
  rawTerm: string,
  synonymGroups: SynonymGroup[],
): { key: string; display: string } {
  const clean = rawTerm.trim();
  const norm = normalizeText(clean);

  for (const group of synonymGroups) {
    const normCanonical = normalizeText(group.canonical);
    if (!normCanonical) continue;
    if (norm === normCanonical) {
      return { key: normCanonical, display: group.canonical.trim() };
    }
    for (const alias of group.aliases) {
      if (normalizeText(alias) === norm) {
        return { key: normCanonical, display: group.canonical.trim() };
      }
    }
  }

  return { key: norm, display: clean };
}

function buildStopWordSet(stopWords: string[], synonymGroups: SynonymGroup[]): Set<string> {
  const set = new Set<string>();
  for (const sw of stopWords) {
    const norm = normalizeText(sw);
    if (!norm) continue;
    set.add(norm);
    const resolved = resolveSynonym(sw, synonymGroups);
    set.add(resolved.key);
  }
  return set;
}

/**
 * Picks the best representative casing for a display label when merging raw variants
 * (prefers canonical synonym if matched, otherwise most frequent spelling).
 */
function pickDisplayLabel(counts: Map<string, number>, fallback: string): string {
  let best = fallback;
  let max = -1;
  for (const [label, count] of counts.entries()) {
    if (count > max) {
      max = count;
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
  entry: ResumeMatchOverrideEntry | undefined,
  resumeText: string,
): ResumeMatchOverride | undefined {
  if (!entry || !resumeText.trim()) return undefined;
  if (!entry.phrase || !entry.phrase.trim()) return undefined;
  return isPhrasePresentInResume(entry.phrase, resumeText) ? entry.decision : undefined;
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
  }

  const kwMap = new Map<string, KeywordAcc>();

  for (const vacancy of vacancies) {
    if (vacancy.analysisStatus !== 'done') continue;

    // Deduplicate terms within a single vacancy AFTER synonym resolution
    const perVacancy = new Map<
      string,
      { display: string; rawTerms: Set<string>; group: KeywordGroup; level: 'required' | 'plus'; isCanonical: boolean }
    >();

    for (const rawItem of vacancy.extractedKeywords) {
      const atomicList = splitAtomicTerms(rawItem.term);
      for (const atomic of atomicList) {
        const resolved = resolveSynonym(atomic, synonymGroups);
        if (!resolved.key || stopSet.has(resolved.key) || stopSet.has(normalizeText(atomic))) {
          continue;
        }
        const existing = perVacancy.get(resolved.key);
        const isCanonical = normalizeText(resolved.display) !== normalizeText(atomic) ||
          synonymGroups.some((g) => normalizeText(g.canonical) === resolved.key);
        if (!existing) {
          perVacancy.set(resolved.key, {
            display: resolved.display,
            rawTerms: new Set([atomic.trim()]),
            group: rawItem.group,
            level: rawItem.level,
            isCanonical,
          });
        } else {
          existing.rawTerms.add(atomic.trim());
          if (existing.level === 'plus' && rawItem.level === 'required') {
            existing.level = 'required';
          }
        }
      }
    }

    // Complement with everyday/conversational ATS keywords found in description without overriding AI terms
    for (const atsItem of extractConversationalAtsKeywords(vacancy.description)) {
      const resolved = resolveSynonym(atsItem.term, synonymGroups);
      if (!resolved.key || stopSet.has(resolved.key) || stopSet.has(normalizeText(atsItem.term))) {
        continue;
      }
      if (!perVacancy.has(resolved.key)) {
        const isCanonical =
          normalizeText(resolved.display) !== normalizeText(atsItem.term) ||
          synonymGroups.some((g) => normalizeText(g.canonical) === resolved.key);
        perVacancy.set(resolved.key, {
          display: resolved.display,
          rawTerms: new Set([atsItem.term]),
          group: atsItem.group,
          level: atsItem.level,
          isCanonical,
        });
      }
    }

    for (const [key, item] of perVacancy.entries()) {
      let acc = kwMap.get(key);
      if (!acc) {
        acc = {
          displayCounts: new Map(),
          canonicalHint: item.isCanonical ? item.display : undefined,
          groupCounts: { technologies: 0, tasks: 0, domain: 0, soft_skills: 0 },
          requiredVacancies: new Set(),
          plusVacancies: new Set(),
          allVacancies: new Set(),
          aliases: new Set(),
        };
        kwMap.set(key, acc);
      }
      if (item.isCanonical) acc.canonicalHint = item.display;
      acc.displayCounts.set(item.display, (acc.displayCounts.get(item.display) ?? 0) + 1);
      acc.groupCounts[item.group] += 1;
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

      const match = matchTermInResume(term, resumeText, synonymGroups);
      const override = hasResume ? resolveActiveOverride(resumeMatchOverrides[key], resumeText) : undefined;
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
      const isCanonical = synonymGroups.some((g) => normalizeText(g.canonical) === resolved.key);
      const entry = seenTagsInVacancy.get(resolved.key);
      if (!entry) {
        seenTagsInVacancy.set(resolved.key, {
          display: resolved.display,
          raw: new Set([clean]),
          isCanonical,
        });
      } else {
        entry.raw.add(clean);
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
      const override = hasResume ? resolveActiveOverride(resumeMatchOverrides[key], resumeText) : undefined;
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
    isIncomplete: pendingVacancies > 0 || failedVacancies > 0,
    textKeywords,
    hhTags,
    titleStats: computeTitleStatistics(vacancies),
  };
}

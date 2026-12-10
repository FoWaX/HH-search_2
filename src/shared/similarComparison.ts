import { normalizeText } from './matcher';
import type { Vacancy } from './types';

export interface SimilarVacancyAuditRow {
  vacancy: Vacancy;
  matchedPrimaryTags: string[];
  extraTags: string[];
  overlapPercent: number;
}

export interface SimilarComparisonSummary {
  primaryVacancies: Vacancy[];
  similarVacancies: Vacancy[];
  similarAuditRows: SimilarVacancyAuditRow[];
  primaryUniqueTagCount: number;
  similarUniqueTagCount: number;
  sharedTags: Array<{ tag: string; primaryCount: number; similarCount: number }>;
  onlyInSimilarTags: Array<{ tag: string; similarCount: number }>;
  overallTagOverlapPercent: number;
}

/**
 * Pure helper separating regular collected vacancies from hh.ru similar vacancies
 * and quantifying internal hh.ru skill tag overlap so the user can verify relevance.
 */
export function computeSimilarComparison(vacancies: Vacancy[]): SimilarComparisonSummary {
  const primaryVacancies = vacancies.filter((v) => v.source !== 'hh_similar');
  const similarVacancies = vacancies.filter((v) => v.source === 'hh_similar');

  const primaryTagCounts = new Map<string, { label: string; count: number }>();
  for (const v of primaryVacancies) {
    const seen = new Set<string>();
    for (const raw of v.keySkills) {
      const label = raw.trim();
      const norm = normalizeText(label);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      const existing = primaryTagCounts.get(norm);
      if (existing) existing.count += 1;
      else primaryTagCounts.set(norm, { label, count: 1 });
    }
  }

  const similarTagCounts = new Map<string, { label: string; count: number }>();
  for (const v of similarVacancies) {
    const seen = new Set<string>();
    for (const raw of v.keySkills) {
      const label = raw.trim();
      const norm = normalizeText(label);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      const existing = similarTagCounts.get(norm);
      if (existing) existing.count += 1;
      else similarTagCounts.set(norm, { label, count: 1 });
    }
  }

  const sharedTags: Array<{ tag: string; primaryCount: number; similarCount: number }> = [];
  const onlyInSimilarTags: Array<{ tag: string; similarCount: number }> = [];

  for (const [norm, simEntry] of similarTagCounts.entries()) {
    const primEntry = primaryTagCounts.get(norm);
    if (primEntry) {
      sharedTags.push({
        tag: primEntry.label,
        primaryCount: primEntry.count,
        similarCount: simEntry.count,
      });
    } else {
      onlyInSimilarTags.push({
        tag: simEntry.label,
        similarCount: simEntry.count,
      });
    }
  }

  sharedTags.sort(
    (a, b) =>
      b.similarCount + b.primaryCount - (a.similarCount + a.primaryCount) ||
      a.tag.localeCompare(b.tag, 'ru'),
  );
  onlyInSimilarTags.sort(
    (a, b) => b.similarCount - a.similarCount || a.tag.localeCompare(b.tag, 'ru'),
  );

  const similarAuditRows: SimilarVacancyAuditRow[] = similarVacancies.map((v) => {
    const matchedPrimaryTags: string[] = [];
    const extraTags: string[] = [];
    const seen = new Set<string>();

    for (const raw of v.keySkills) {
      const label = raw.trim();
      const norm = normalizeText(label);
      if (!norm || seen.has(norm)) continue;
      seen.add(norm);
      if (primaryTagCounts.has(norm)) {
        matchedPrimaryTags.push(label);
      } else {
        extraTags.push(label);
      }
    }

    const total = matchedPrimaryTags.length + extraTags.length;
    const overlapPercent = total > 0 ? Math.round((matchedPrimaryTags.length / total) * 100) : 0;

    return {
      vacancy: v,
      matchedPrimaryTags,
      extraTags,
      overlapPercent,
    };
  });

  const overallTagOverlapPercent =
    similarTagCounts.size > 0
      ? Math.round((sharedTags.length / similarTagCounts.size) * 100)
      : 0;

  return {
    primaryVacancies,
    similarVacancies,
    similarAuditRows,
    primaryUniqueTagCount: primaryTagCounts.size,
    similarUniqueTagCount: similarTagCounts.size,
    sharedTags,
    onlyInSimilarTags,
    overallTagOverlapPercent,
  };
}

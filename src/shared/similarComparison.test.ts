import test from 'node:test';
import assert from 'node:assert/strict';
import { computeSimilarComparison } from './similarComparison';
import type { Vacancy } from './types';

function makeVacancy(overrides: Partial<Vacancy>): Vacancy {
  return {
    id: overrides.id ?? 'v-1',
    source: overrides.source ?? 'hh_search',
    title: overrides.title ?? 'Frontend Developer',
    company: overrides.company ?? 'Acme',
    area: overrides.area ?? 'Москва',
    experience: overrides.experience ?? 'От 1 года до 3 лет',
    description: overrides.description ?? 'Описание вакансии',
    keySkills: overrides.keySkills ?? [],
    collectedAt: overrides.collectedAt ?? '2026-01-01T00:00:00.000Z',
    analysisStatus: overrides.analysisStatus ?? 'pending',
    extractedKeywords: overrides.extractedKeywords ?? [],
    ...overrides,
  };
}

test('computeSimilarComparison separates regular search vs hh_similar and computes tag overlap accurately', () => {
  const vacancies: Vacancy[] = [
    makeVacancy({
      id: 'p1',
      source: 'hh_search',
      title: 'Frontend-разработчик React',
      keySkills: ['React', 'TypeScript', 'Git'],
    }),
    makeVacancy({
      id: 'p2',
      source: 'hh_search',
      title: 'Middle Frontend Developer',
      keySkills: ['React', 'Redux', 'JavaScript'],
    }),
    makeVacancy({
      id: 's1',
      source: 'hh_similar',
      title: 'Senior React Developer',
      similarSourceTitle: 'Frontend-разработчик React',
      keySkills: ['react', 'TypeScript', 'Next.js', 'Docker'],
    }),
    makeVacancy({
      id: 's2',
      source: 'hh_similar',
      title: 'Frontend Vue Engineer',
      similarSourceTitle: 'Middle Frontend Developer',
      keySkills: ['Vue', 'TypeScript'],
    }),
  ];

  const result = computeSimilarComparison(vacancies);

  assert.equal(result.primaryVacancies.length, 2);
  assert.equal(result.similarVacancies.length, 2);
  assert.equal(result.primaryUniqueTagCount, 5); // React, TypeScript, Git, Redux, JavaScript
  assert.equal(result.similarUniqueTagCount, 5); // react, TypeScript, Next.js, Docker, Vue

  // Shared tags: React, TypeScript (2 out of 5 unique similar tags = 40%)
  assert.equal(result.sharedTags.length, 2);
  assert.equal(result.overallTagOverlapPercent, 40);

  // Per-vacancy audit for s1: React + TypeScript match (2/4 = 50%), Next.js + Docker extra
  const s1Audit = result.similarAuditRows.find((r) => r.vacancy.id === 's1');
  assert.ok(s1Audit);
  assert.deepEqual(s1Audit.matchedPrimaryTags, ['react', 'TypeScript']);
  assert.deepEqual(s1Audit.extraTags, ['Next.js', 'Docker']);
  assert.equal(s1Audit.overlapPercent, 50);

  // Per-vacancy audit for s2: TypeScript matches (1/2 = 50%), Vue extra
  const s2Audit = result.similarAuditRows.find((r) => r.vacancy.id === 's2');
  assert.ok(s2Audit);
  assert.deepEqual(s2Audit.matchedPrimaryTags, ['TypeScript']);
  assert.deepEqual(s2Audit.extraTags, ['Vue']);
  assert.equal(s2Audit.overlapPercent, 50);
});

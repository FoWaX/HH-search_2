import * as cheerio from 'cheerio';
import fs from 'node:fs';
import path from 'node:path';
import { FALLBACK_HH_AREAS_TREE } from '../shared/constants';
import type {
  HhAreaNode,
  HhSuggestion,
  IncompleteReason,
  Vacancy,
  VacancySource,
} from '../shared/types';

const HH_HOST_REGEX = /^(?:[a-z0-9-]+\.)?hh\.ru$/i;

const WORK_EXPERIENCE_LABELS: Record<string, string> = {
  noExperience: 'Нет опыта',
  between1And3: 'От 1 года до 3 лет',
  between3And6: 'От 3 до 6 лет',
  moreThan6: 'Более 6 лет',
};

const CURRENCY_LABELS: Record<string, string> = {
  RUR: '₽',
  RUB: '₽',
  USD: '$',
  EUR: '€',
  KZT: '₸',
  BYR: 'Br',
  BYN: 'Br',
};

export interface ValidatedHhUrl {
  ok: true;
  url: string;
  hostname: string;
  vacancyId?: string;
}

export interface InvalidHhUrl {
  ok: false;
  error: string;
}

/**
 * Strict SSRF-safe validation for hh.ru URLs.
 * Only allows https://hh.ru and https://*.hh.ru without credentials or non-standard ports.
 */
export function validateHhUrl(rawInput: string): ValidatedHhUrl | InvalidHhUrl {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    return { ok: false, error: 'Пустая ссылка.' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: `Некорректный формат URL: ${trimmed}` };
  }

  if (parsed.protocol !== 'https:') {
    return { ok: false, error: 'Разрешены только защищённые ссылки https://hh.ru.' };
  }

  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Ссылки с учётными данными не допускаются.' };
  }

  if (parsed.port && parsed.port !== '443') {
    return { ok: false, error: 'Нестандартный порт не допускается.' };
  }

  if (!HH_HOST_REGEX.test(parsed.hostname)) {
    return { ok: false, error: `Домен «${parsed.hostname}» не относится к hh.ru.` };
  }

  const match = parsed.pathname.match(/\/(?:vacancy|vacancies)\/(\d+)/i);
  const vacancyId = match ? match[1] : undefined;

  return {
    ok: true,
    url: parsed.toString(),
    hostname: parsed.hostname.toLowerCase(),
    vacancyId,
  };
}

export function extractVacancyIdFromInput(rawInput: string): string | null {
  const trimmed = rawInput.trim();
  if (/^\d{5,12}$/.test(trimmed)) {
    return trimmed;
  }
  const validated = validateHhUrl(trimmed);
  if (validated.ok && validated.vacancyId) {
    return validated.vacancyId;
  }
  return null;
}

export function normalizeAreaIds(areas?: string[], fallbackArea?: string): string[] {
  const raw = Array.isArray(areas) && areas.length > 0 ? areas : fallbackArea ? [fallbackArea] : [];
  const cleaned = raw
    .map((id) => String(id).trim())
    .filter((id) => /^\d{1,8}$/.test(id));
  return Array.from(new Set(cleaned));
}

export function buildHhSearchUrl(params: {
  query: string;
  areas?: string[];
  experience?: string;
  page?: number;
  itemsOnPage?: number;
}): string {
  const qs = new URLSearchParams();
  qs.set('text', params.query.trim());
  const areaIds = normalizeAreaIds(params.areas);
  for (const id of areaIds) {
    qs.append('area', id);
  }
  if (params.experience && params.experience.trim()) {
    qs.set('experience', params.experience.trim());
  }
  qs.set('page', String(Math.max(0, params.page ?? 0)));
  qs.set('items_on_page', String(params.itemsOnPage ?? 20));
  return `https://hh.ru/search/vacancy?${qs.toString()}`;
}

export function buildHhSimilarSearchUrl(params: {
  hhId: string;
  areas?: string[];
  experience?: string;
  page?: number;
  itemsOnPage?: number;
}): string {
  const qs = new URLSearchParams();
  qs.set('from', 'similar_vacancies');
  qs.set('vacancy_id', params.hhId.trim());
  const areaIds = normalizeAreaIds(params.areas);
  for (const id of areaIds) {
    qs.append('area', id);
  }
  if (params.experience && params.experience.trim()) {
    qs.set('experience', params.experience.trim());
  }
  qs.set('page', String(Math.max(0, params.page ?? 0)));
  qs.set('items_on_page', String(params.itemsOnPage ?? 20));
  return `https://hh.ru/search/vacancy?${qs.toString()}`;
}

export interface BlockDetectionResult {
  blocked: boolean;
  reason?: IncompleteReason;
  message?: string;
}

/**
 * Detects hh.ru captcha, anti-bot challenge, or rate limiting.
 * Never attempts to bypass or solve captchas.
 */
export function detectHhBlockOrCaptcha(
  status: number,
  body: string,
  locationOrUrl = '',
): BlockDetectionResult {
  const lowerUrl = locationOrUrl.toLowerCase();
  const lowerBody = body.slice(0, 25000).toLowerCase();

  if (
    lowerUrl.includes('/account/captcha') ||
    lowerUrl.includes('captcha') ||
    lowerBody.includes('check-captcha') ||
    lowerBody.includes('hhcaptcha') ||
    lowerBody.includes('подтвердите, что вы не робот') ||
    lowerBody.includes('введите символы с картинки')
  ) {
    return {
      blocked: true,
      reason: 'captcha',
      message:
        'hh.ru запросил капчу или проверку браузера. Сбор остановлен без обхода защиты; уже собранные вакансии сохранены.',
    };
  }

  // Distinguish actual DDoS-Guard / Qrator interstitial challenges from normal hh.ru pages
  // whose vacancy descriptions merely mention "Qrator" or "DDoS-Guard" as skills/companies.
  const hasNormalHhMarkup =
    status === 200 &&
    (body.includes('data-qa="vacancy-title"') ||
      body.includes('data-qa="vacancy-description"') ||
      body.includes('id="HH-Lux-InitialState"') ||
      body.includes('data-qa="vacancy-serp__vacancy"') ||
      body.includes('data-qa="serp-item__title"'));

  if (!hasNormalHhMarkup) {
    const looksLikeAntiBotInterstitial =
      /<title[^>]*>[^<]*(ddos-guard|qrator)/i.test(lowerBody) ||
      lowerBody.includes('ddos-guard.net') ||
      lowerBody.includes('check.ddos-guard') ||
      lowerBody.includes('qrator_jsr') ||
      lowerBody.includes('qrator.net') ||
      lowerBody.includes('qrator-challenge') ||
      (body.length < 15000 && (lowerBody.includes('ddos-guard') || lowerBody.includes('qrator')));

    if (looksLikeAntiBotInterstitial) {
      return {
        blocked: true,
        reason: 'captcha',
        message:
          'hh.ru запросил проверку браузера (DDoS-Guard / Qrator). Сбор остановлен без обхода защиты; уже собранные вакансии сохранены.',
      };
    }
  }

  if (status === 429) {
    return {
      blocked: true,
      reason: 'rate_limit',
      message:
        'hh.ru ограничил частоту запросов (HTTP 429). Сбор остановлен; уже собранные вакансии сохранены.',
    };
  }

  if (status === 403 || status === 401) {
    return {
      blocked: true,
      reason: 'blocked',
      message: `hh.ru вернул отказ в доступе (HTTP ${status}). Сбор остановлен без обхода ограничений; уже собранные вакансии сохранены.`,
    };
  }

  return { blocked: false };
}

/**
 * Converts hh.ru description HTML into clean structured plain text (no raw HTML).
 */
export function htmlToReadableText(html: string): string {
  const $ = cheerio.load(`<div id="root">${html}</div>`);
  $('#root script, #root style, #root noscript').remove();
  $('#root br').replaceWith('\n');
  $('#root li').each((_, el) => {
    const txt = $(el).text().trim();
    $(el).replaceWith(`\n• ${txt}\n`);
  });
  $('#root p, #root div, #root h1, #root h2, #root h3, #root h4').each((_, el) => {
    $(el).append('\n');
  });

  return $('#root')
    .text()
    .replace(/\u00A0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Parses vacancy IDs from an hh.ru search results HTML page,
 * prioritizing actual SERP vacancy cards before falling back to generic links/state.
 */
export function parseHhSearchHtml(html: string): string[] {
  const $ = cheerio.load(html);
  const serpIds = new Set<string>();

  $('[data-qa="vacancy-serp__vacancy"] a[href*="/vacancy/"], a[data-qa="serp-item__title"]').each(
    (_, el) => {
      const href = $(el).attr('href') || '';
      const m = href.match(/\/vacancy\/(\d{5,12})/);
      if (m) {
        serpIds.add(m[1]);
      }
    },
  );

  if (serpIds.size > 0) {
    return Array.from(serpIds);
  }

  const ids = new Set<string>();
  $('a[href*="/vacancy/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/\/vacancy\/(\d{5,12})/);
    if (m) {
      ids.add(m[1]);
    }
  });

  // Fallback: inspect initial state template JSON if present
  const stateText =
    $('template#HH-Lux-InitialState').text() ||
    $('script#HH-Lux-InitialState').text() ||
    '';
  if (stateText) {
    const matches = stateText.matchAll(/"vacancyId"\s*:\s*(\d{5,12})/g);
    for (const m of matches) {
      ids.add(m[1]);
    }
  }

  return Array.from(ids);
}

export interface HhSearchPreviewItem {
  hhId: string;
  title: string;
  company?: string;
  area?: string;
  salary?: string;
  url: string;
}

/**
 * Parses vacancy cards (ID, title, company, area, salary) from an hh.ru search results HTML page
 * so users can review and uncheck off-topic roles before scraping full vacancy details.
 */
export function parseHhSearchPreviewHtml(html: string): HhSearchPreviewItem[] {
  const $ = cheerio.load(html);
  const byId = new Map<string, HhSearchPreviewItem>();

  $('[data-qa="vacancy-serp__vacancy"]').each((_, cardEl) => {
    const card = $(cardEl);
    const titleEl = card.find('a[data-qa="serp-item__title"], a[href*="/vacancy/"]').first();
    const href = titleEl.attr('href') || '';
    const m = href.match(/\/vacancy\/(\d{5,12})/);
    if (!m) return;

    const hhId = m[1];
    if (byId.has(hhId)) return;

    const rawTitle = titleEl.text().replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    const company = card
      .find('[data-qa="vacancy-serp__vacancy-employer"]')
      .first()
      .text()
      .replace(/\u00A0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || undefined;
    const area = card
      .find('[data-qa="vacancy-serp__vacancy-address"]')
      .first()
      .text()
      .replace(/\u00A0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || undefined;
    const salary = card
      .find('[data-qa="vacancy-serp__vacancy-compensation"]')
      .first()
      .text()
      .replace(/\u00A0/g, ' ')
      .replace(/\s+/g, ' ')
      .trim() || undefined;

    byId.set(hhId, {
      hhId,
      title: rawTitle || `Вакансия #${hhId}`,
      company,
      area,
      salary,
      url: `https://hh.ru/vacancy/${hhId}`,
    });
  });

  if (byId.size > 0) {
    return Array.from(byId.values());
  }

  for (const id of parseHhSearchHtml(html)) {
    const linkTitle = $(`a[href*="/vacancy/${id}"]`).first().text().replace(/\u00A0/g, ' ').replace(/\s+/g, ' ').trim();
    byId.set(id, {
      hhId: id,
      title: linkTitle || `Вакансия #${id}`,
      url: `https://hh.ru/vacancy/${id}`,
    });
  }

  return Array.from(byId.values());
}

export async function previewHhSearchVacancies(params: {
  query: string;
  areas?: string[];
  experience?: string;
  limit: number;
  signal?: AbortSignal;
  fetchPage?: typeof fetchHhSafe;
}): Promise<{
  items: HhSearchPreviewItem[];
  block?: BlockDetectionResult;
  error?: string;
}> {
  const fetchFn = params.fetchPage ?? fetchHhSafe;
  const limit = Math.max(1, Math.min(60, Number(params.limit) || 15));
  const selectedAreas = normalizeAreaIds(params.areas);
  const maxPages = Math.min(4, Math.ceil(limit / 20) + 1);
  const items: HhSearchPreviewItem[] = [];
  const seenIds = new Set<string>();

  for (let page = 0; page < maxPages; page += 1) {
    const url = buildHhSearchUrl({
      query: params.query,
      areas: selectedAreas,
      experience: params.experience,
      page,
      itemsOnPage: 20,
    });
    const res = await fetchFn(url, params.signal);
    if (res.block?.blocked) {
      return { items, block: res.block };
    }
    if (!res.ok) {
      return {
        items,
        error: items.length > 0 ? undefined : (res.error || `HTTP ${res.status}`),
      };
    }

    const pageItems = parseHhSearchPreviewHtml(res.body);
    if (pageItems.length === 0) break;

    for (const item of pageItems) {
      if (items.length >= limit) break;
      if (!seenIds.has(item.hhId)) {
        seenIds.add(item.hhId);
        items.push(item);
      }
    }

    if (items.length >= limit) break;
  }

  return { items };
}

function formatCompensation(comp: Record<string, unknown> | null | undefined): string | undefined {
  if (!comp || typeof comp !== 'object') return undefined;
  const fromNum = typeof comp.from === 'number' ? comp.from : undefined;
  const toNum = typeof comp.to === 'number' ? comp.to : undefined;
  if (fromNum === undefined && toNum === undefined) return undefined;

  const rawCur = typeof comp.currencyCode === 'string' ? comp.currencyCode : '';
  const cur = CURRENCY_LABELS[rawCur] || rawCur;

  if (fromNum !== undefined && toNum !== undefined) {
    return `${fromNum.toLocaleString('ru-RU')} – ${toNum.toLocaleString('ru-RU')} ${cur}`.trim();
  }
  if (fromNum !== undefined) {
    return `от ${fromNum.toLocaleString('ru-RU')} ${cur}`.trim();
  }
  return `до ${toNum!.toLocaleString('ru-RU')} ${cur}`.trim();
}

export interface ParsedVacancyResult {
  vacancy: Vacancy;
  similarIds: string[];
}

/**
 * Parses an hh.ru vacancy HTML page for title, company, area, experience, salary,
 * full description, and ALL internal hh.ru key skill tags (from both HH-Lux-InitialState JSON and DOM).
 */
export function parseHhVacancyHtml(
  html: string,
  hhId: string,
  url: string,
  source: VacancySource,
  similarSourceId?: string,
  similarSourceTitle?: string,
): ParsedVacancyResult | null {
  const $ = cheerio.load(html);

  let stateVac: Record<string, unknown> | null = null;
  let legacyStateSkills: unknown[] = [];
  let hasConfirmedKeySkillsArray = false;

  const collectNestedStateSkills = (node: unknown, depth: number) => {
    if (!node || typeof node !== 'object' || depth > 5) return;
    if (Array.isArray(node)) {
      for (const item of node) collectNestedStateSkills(item, depth + 1);
      return;
    }
    const rec = node as Record<string, unknown>;
    for (const [k, v] of Object.entries(rec)) {
      if ((k === 'keySkills' || k === 'key_skills' || k === 'keySkill') && Array.isArray(v)) {
        hasConfirmedKeySkillsArray = true;
        for (const item of v) legacyStateSkills.push(item);
      } else if (v && typeof v === 'object') {
        collectNestedStateSkills(v, depth + 1);
      }
    }
  };

  const initialStateRaw =
    $('template#HH-Lux-InitialState').text() || $('script#HH-Lux-InitialState').text() || '';
  if (initialStateRaw) {
    try {
      const state = JSON.parse(initialStateRaw) as Record<string, unknown>;
      const vacancyView = state?.vacancyView as Record<string, unknown> | undefined;
      const vacancyFull = vacancyView?.vacancyFull as Record<string, unknown> | undefined;
      if (vacancyFull?.vacancy && typeof vacancyFull.vacancy === 'object') {
        stateVac = vacancyFull.vacancy as Record<string, unknown>;
        if (Array.isArray(stateVac.keySkills)) {
          hasConfirmedKeySkillsArray = true;
        }
      }
      const legacyKs = (vacancyView?.keySkills as Record<string, unknown> | undefined)?.keySkill;
      if (Array.isArray(legacyKs)) {
        hasConfirmedKeySkillsArray = true;
        legacyStateSkills = [...legacyKs];
      }
      if (vacancyView) {
        collectNestedStateSkills(vacancyView, 0);
      }
    } catch {
      // Ignore non-JSON state
    }
  }

  const stateTitle = typeof stateVac?.name === 'string' ? stateVac.name.trim() : '';
  const domTitle =
    $('[data-qa="vacancy-title"]').first().text().trim() ||
    $('h1').first().text().trim() ||
    $('meta[property="og:title"]').attr('content')?.replace(/\s*—\s*вакансия.*$/i, '').trim() ||
    '';
  const title = stateTitle || domTitle;

  const stateDescHtml = typeof stateVac?.description === 'string' ? stateVac.description : '';
  const descriptionEl = $('[data-qa="vacancy-description"]').first();
  const domDescHtml = descriptionEl.length ? descriptionEl.html() || '' : '';
  const description = htmlToReadableText(domDescHtml || stateDescHtml);

  if (!title && !description) {
    return null;
  }

  const stateCompanyObj = stateVac?.company as Record<string, unknown> | undefined;
  const stateCompany =
    (typeof stateCompanyObj?.visibleName === 'string' && stateCompanyObj.visibleName.trim()) ||
    (typeof stateCompanyObj?.name === 'string' && stateCompanyObj.name.trim()) ||
    '';
  const company =
    $('[data-qa="vacancy-company-name"]').first().text().replace(/\u00A0/g, ' ').trim() ||
    stateCompany ||
    $('[data-qa="bloko-header-2"]').first().text().trim() ||
    'Не указана';

  const stateAreaObj = stateVac?.area as Record<string, unknown> | undefined;
  const stateArea = typeof stateAreaObj?.name === 'string' ? stateAreaObj.name.trim() : '';
  const domArea =
    $('[data-qa="vacancy-view-location"]').first().text().trim() ||
    $('[data-qa="vacancy-view-raw-address"]').first().text().split(',')[0]?.trim() ||
    '';
  const area = stateArea || domArea || 'Не указан';

  const stateExpCode = typeof stateVac?.workExperience === 'string' ? stateVac.workExperience : '';
  const stateExpLabel = WORK_EXPERIENCE_LABELS[stateExpCode] || '';
  const domExp = $('[data-qa="vacancy-experience"]').first().text().trim();
  const experience = domExp || stateExpLabel || 'Не указан';

  const domSalary =
    $('[data-qa="vacancy-salary"]').first().text().replace(/\s+/g, ' ').trim() || undefined;
  const stateSalary = formatCompensation(
    stateVac?.compensation as Record<string, unknown> | undefined,
  );
  const salary = domSalary || stateSalary;

  // Collect ALL internal hh.ru key skill tags (JSON state + DOM selectors, deduplicated preserving order)
  const skillSet = new Set<string>();
  const addSkill = (raw: unknown) => {
    if (typeof raw === 'string') {
      const cleaned = raw.replace(/\s+/g, ' ').trim();
      if (cleaned && cleaned.length <= 100) skillSet.add(cleaned);
    } else if (raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).name === 'string') {
      const cleaned = ((raw as Record<string, unknown>).name as string).replace(/\s+/g, ' ').trim();
      if (cleaned && cleaned.length <= 100) skillSet.add(cleaned);
    }
  };

  if (Array.isArray(stateVac?.keySkills)) {
    for (const s of stateVac.keySkills) addSkill(s);
  }
  for (const s of legacyStateSkills) addSkill(s);

  // Support both current hh.ru Magritte DOM (<ul class="vacancy-skill-list--..."><li data-qa="skills-element"><div class="magritte-tag__label___...">)
  // and legacy Bloko tag markup
  $('[data-qa="skills-element"], ul[class*="vacancy-skill-list"] li').each((_, el) => {
    const labels = $(el).find('[class*="magritte-tag__label"]');
    if (labels.length > 0) {
      labels.each((__, lbl) => {
        addSkill($(lbl).text());
      });
    } else {
      addSkill($(el).text());
    }
  });

  $('[data-qa="bloko-tag__text"], .bloko-tag__section_text').each((_, el) => {
    addSkill($(el).text());
  });

  const keySkills = Array.from(skillSet);
  const keySkillsStatus: Vacancy['keySkillsStatus'] =
    keySkills.length > 0
      ? 'found'
      : hasConfirmedKeySkillsArray || stateVac !== null || descriptionEl.length > 0
        ? 'empty_on_hh'
        : 'parse_unconfirmed';

  // Extract inline similar vacancy IDs if present in page DOM
  const similarIds = new Set<string>();
  $('a[href*="/vacancy/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/\/vacancy\/(\d{5,12})/);
    if (m && m[1] !== hhId) {
      similarIds.add(m[1]);
    }
  });

  const vacancy: Vacancy = {
    id: `hh-${hhId}`,
    hhId,
    url,
    title: title || `Вакансия #${hhId}`,
    company,
    area,
    experience,
    salary,
    description,
    keySkills,
    keySkillsStatus,
    source,
    collectedAt: new Date().toISOString(),
    analysisStatus: 'pending',
    extractedKeywords: [],
    similarSourceId,
    similarSourceTitle,
  };

  return { vacancy, similarIds: Array.from(similarIds) };
}

/**
 * Parses public JSON from https://api.hh.ru/vacancies/{id} when accessible.
 */
export function parseHhApiVacancyJson(
  data: Record<string, unknown>,
  hhId: string,
  source: VacancySource,
  similarSourceId?: string,
  similarSourceTitle?: string,
): Vacancy | null {
  const title = typeof data.name === 'string' ? data.name.trim() : '';
  const descHtml = typeof data.description === 'string' ? data.description : '';
  const description = htmlToReadableText(descHtml);
  if (!title && !description) return null;

  const employer = (data.employer as Record<string, unknown> | undefined) ?? {};
  const areaObj = (data.area as Record<string, unknown> | undefined) ?? {};
  const expObj = (data.experience as Record<string, unknown> | undefined) ?? {};
  const salaryObj = data.salary as Record<string, unknown> | null | undefined;

  let salary: string | undefined;
  if (salaryObj && typeof salaryObj === 'object') {
    const from = typeof salaryObj.from === 'number' ? `от ${salaryObj.from.toLocaleString('ru-RU')}` : '';
    const to = typeof salaryObj.to === 'number' ? `до ${salaryObj.to.toLocaleString('ru-RU')}` : '';
    const cur = typeof salaryObj.currency === 'string' ? salaryObj.currency : '';
    const joined = [from, to, cur].filter(Boolean).join(' ');
    if (joined) salary = joined;
  }

  const keySkillsRaw = Array.isArray(data.key_skills) ? data.key_skills : [];
  const keySkills = Array.from(
    new Set(
      keySkillsRaw
        .map((item) =>
          item && typeof item === 'object' && typeof (item as Record<string, unknown>).name === 'string'
            ? ((item as Record<string, unknown>).name as string).trim()
            : '',
        )
        .filter(Boolean),
    ),
  );

  const alternateUrl =
    typeof data.alternate_url === 'string' && validateHhUrl(data.alternate_url).ok
      ? data.alternate_url
      : `https://hh.ru/vacancy/${hhId}`;

  return {
    id: `hh-${hhId}`,
    hhId,
    url: alternateUrl,
    title: title || `Вакансия #${hhId}`,
    company: typeof employer.name === 'string' ? employer.name.trim() : 'Не указана',
    area: typeof areaObj.name === 'string' ? areaObj.name.trim() : 'Не указан',
    experience: typeof expObj.name === 'string' ? expObj.name.trim() : 'Не указан',
    salary,
    description,
    keySkills,
    keySkillsStatus: keySkills.length > 0 ? 'found' : 'empty_on_hh',
    source,
    collectedAt: new Date().toISOString(),
    analysisStatus: 'pending',
    extractedKeywords: [],
    similarSourceId,
    similarSourceTitle,
  };
}

export interface SafeFetchResult {
  ok: boolean;
  status: number;
  body: string;
  finalUrl: string;
  block?: BlockDetectionResult;
  error?: string;
}

/**
 * Fetches an hh.ru URL safely with manual redirect validation against the hh.ru allowlist
 * and immediate captcha/block detection.
 */
export async function fetchHhSafe(
  targetUrl: string,
  signal?: AbortSignal,
  accept = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
): Promise<SafeFetchResult> {
  let currentUrl = targetUrl;

  for (let hop = 0; hop < 4; hop += 1) {
    const check = validateHhUrl(currentUrl);
    if (!check.ok) {
      return { ok: false, status: 0, body: '', finalUrl: currentUrl, error: check.error };
    }

    const response = await fetch(check.url, {
      method: 'GET',
      redirect: 'manual',
      signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
        Accept: accept,
        'Accept-Language': 'ru-RU,ru;q=0.9,en;q=0.5',
      },
    });

    if (response.status >= 300 && response.status < 400) {
      const loc = response.headers.get('location');
      if (!loc) {
        return { ok: false, status: response.status, body: '', finalUrl: currentUrl, error: 'Пустой редирект hh.ru.' };
      }
      const nextUrl = new URL(loc, check.url).toString();
      const redirectBlock = detectHhBlockOrCaptcha(response.status, '', nextUrl);
      if (redirectBlock.blocked) {
        return { ok: false, status: response.status, body: '', finalUrl: nextUrl, block: redirectBlock };
      }
      currentUrl = nextUrl;
      continue;
    }

    const body = await response.text();
    const block = detectHhBlockOrCaptcha(response.status, body, currentUrl);
    if (block.blocked) {
      return { ok: false, status: response.status, body, finalUrl: currentUrl, block };
    }

    return {
      ok: response.ok,
      status: response.status,
      body,
      finalUrl: currentUrl,
      error: response.ok ? undefined : `HTTP ${response.status}`,
    };
  }

  return { ok: false, status: 0, body: '', finalUrl: currentUrl, error: 'Слишком много перенаправлений.' };
}

/**
 * Fetches full vacancy details (description + ALL internal hh.ru key skills) directly from hh.ru web page.
 * Stops immediately on captcha or block without bypassing.
 */
export async function fetchHhVacancyDetails(
  hhId: string,
  source: VacancySource,
  signal?: AbortSignal,
  similarSourceId?: string,
  similarSourceTitle?: string,
): Promise<{
  vacancy?: Vacancy;
  similarIds: string[];
  block?: BlockDetectionResult;
  error?: string;
}> {
  const pageUrl = `https://hh.ru/vacancy/${hhId}`;
  const htmlRes = await fetchHhSafe(pageUrl, signal);
  if (htmlRes.block?.blocked) {
    return { similarIds: [], block: htmlRes.block };
  }
  if (!htmlRes.ok) {
    return { similarIds: [], error: htmlRes.error || `Не удалось загрузить вакансию #${hhId}` };
  }
  const parsedHtml = parseHhVacancyHtml(
    htmlRes.body,
    hhId,
    pageUrl,
    source,
    similarSourceId,
    similarSourceTitle,
  );
  if (!parsedHtml) {
    return { similarIds: [], error: `Не удалось разобрать страницу вакансии #${hhId}` };
  }
  return { vacancy: parsedHtml.vacancy, similarIds: parsedHtml.similarIds };
}

/**
 * Fetches real similar vacancy IDs using hh.ru's official similar_vacancies search route
 * (`from=similar_vacancies&vacancy_id=...`), optionally respecting selected areas & experience.
 */
export async function fetchSimilarVacancyIds(
  hhId: string,
  limit: number,
  signal?: AbortSignal,
  options?: { areas?: string[]; experience?: string; page?: number },
): Promise<{ ids: string[]; block?: BlockDetectionResult }> {
  const url = buildHhSimilarSearchUrl({
    hhId,
    areas: options?.areas,
    experience: options?.experience,
    page: options?.page ?? 0,
    itemsOnPage: 20,
  });
  const res = await fetchHhSafe(url, signal);
  if (res.block?.blocked) {
    return { ids: [], block: res.block };
  }
  if (!res.ok) {
    return { ids: [] };
  }
  const ids = parseHhSearchHtml(res.body)
    .filter((id) => id !== hhId)
    .slice(0, Math.max(1, limit));
  return { ids };
}

// --- Live hh.ru Search Suggestions (autocomplete based on real hh.ru positions & search keywords) ---

const suggestCache = new Map<string, { ts: number; items: HhSuggestion[] }>();
const SUGGEST_TTL_MS = 5 * 60 * 1000;

export async function fetchHhSuggestions(rawText: string): Promise<HhSuggestion[]> {
  const text = rawText.trim();
  if (text.length < 2) return [];

  const cacheKey = text.toLowerCase();
  const cached = suggestCache.get(cacheKey);
  if (cached && Date.now() - cached.ts < SUGGEST_TTL_MS) {
    return cached.items;
  }

  const encoded = encodeURIComponent(text);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);

  try {
    const [posRes, kwRes] = await Promise.all([
      fetchHhSafe(
        `https://api.hh.ru/suggests/positions?text=${encoded}`,
        controller.signal,
        'application/json',
      ).catch(() => null),
      fetchHhSafe(
        `https://api.hh.ru/suggests/vacancy_search_keyword?text=${encoded}`,
        controller.signal,
        'application/json',
      ).catch(() => null),
    ]);

    const seen = new Set<string>();
    const results: HhSuggestion[] = [];

    const pushItems = (res: SafeFetchResult | null, kind: HhSuggestion['kind'], maxCount: number) => {
      if (!res?.ok) return;
      try {
        const parsed = JSON.parse(res.body) as { items?: Array<{ text?: string }> };
        if (!Array.isArray(parsed.items)) return;
        let added = 0;
        for (const item of parsed.items) {
          if (added >= maxCount) break;
          const label = typeof item?.text === 'string' ? item.text.trim() : '';
          const norm = label.toLowerCase();
          if (label && !seen.has(norm)) {
            seen.add(norm);
            results.push({ text: label, kind });
            added += 1;
          }
        }
      } catch {
        // Ignore invalid JSON
      }
    };

    pushItems(posRes, 'position', 5);
    pushItems(kwRes, 'query', 7);

    if (suggestCache.size > 200) {
      suggestCache.clear();
    }
    suggestCache.set(cacheKey, { ts: Date.now(), items: results });
    return results;
  } finally {
    clearTimeout(timeout);
  }
}

// --- Official hh.ru Hierarchical Regions Tree (Countries -> Regions/Oblasts -> Cities) ---

const AREAS_CACHE_FILE = path.resolve(process.cwd(), 'data', 'hh-areas-cache.json');
const AREAS_TTL_MS = 24 * 60 * 60 * 1000;
let areasMemoryCache: { ts: number; tree: HhAreaNode[] } | null = null;

interface RawHhArea {
  id?: string | number;
  parent_id?: string | number | null;
  name?: string;
  areas?: RawHhArea[];
}

function compactAreaTree(rawList: RawHhArea[]): HhAreaNode[] {
  const mapNode = (node: RawHhArea): HhAreaNode | null => {
    const id = node?.id !== undefined && node?.id !== null ? String(node.id) : '';
    const name = typeof node?.name === 'string' ? node.name.trim() : '';
    if (!id || !name) return null;
    const children = Array.isArray(node.areas)
      ? node.areas.map(mapNode).filter((n): n is HhAreaNode => n !== null)
      : [];
    // Sort children: major Russian federal cities first if inside Россия (113), otherwise alphabetically
    if (id === '113') {
      const priority: Record<string, number> = {
        '1': 1, // Москва
        '2': 2, // Санкт-Петербург
        '2019': 3, // Московская область
        '145': 4, // Ленинградская область
      };
      children.sort((a, b) => {
        const pa = priority[a.id] ?? 100;
        const pb = priority[b.id] ?? 100;
        if (pa !== pb) return pa - pb;
        return a.name.localeCompare(b.name, 'ru');
      });
    } else {
      children.sort((a, b) => a.name.localeCompare(b.name, 'ru'));
    }

    return {
      id,
      parentId: node.parent_id !== undefined && node.parent_id !== null ? String(node.parent_id) : null,
      name,
      areas: children,
    };
  };

  const countryPriority: Record<string, number> = {
    '113': 1, // Россия
    '16': 2, // Беларусь
    '40': 3, // Казахстан
    '28': 4, // Грузия
    '97': 5, // Узбекистан
    '1001': 99, // Другие регионы
  };

  return rawList
    .map(mapNode)
    .filter((n): n is HhAreaNode => n !== null)
    .sort((a, b) => {
      const pa = countryPriority[a.id] ?? 50;
      const pb = countryPriority[b.id] ?? 50;
      if (pa !== pb) return pa - pb;
      return a.name.localeCompare(b.name, 'ru');
    });
}

export async function fetchHhAreasTree(): Promise<{ areas: HhAreaNode[]; source: 'hh_api' | 'cache' | 'fallback' }> {
  if (areasMemoryCache && Date.now() - areasMemoryCache.ts < AREAS_TTL_MS) {
    return { areas: areasMemoryCache.tree, source: 'cache' };
  }

  // Try disk cache first
  if (fs.existsSync(AREAS_CACHE_FILE)) {
    try {
      const stat = fs.statSync(AREAS_CACHE_FILE);
      if (Date.now() - stat.mtimeMs < AREAS_TTL_MS) {
        const parsed = JSON.parse(fs.readFileSync(AREAS_CACHE_FILE, 'utf8')) as HhAreaNode[];
        if (Array.isArray(parsed) && parsed.length > 0) {
          areasMemoryCache = { ts: stat.mtimeMs, tree: parsed };
          return { areas: parsed, source: 'cache' };
        }
      }
    } catch {
      // Fall through to live fetch
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const res = await fetchHhSafe('https://api.hh.ru/areas', controller.signal, 'application/json');
    if (res.ok) {
      const raw = JSON.parse(res.body) as RawHhArea[];
      if (Array.isArray(raw) && raw.length > 0) {
        const tree = compactAreaTree(raw);
        areasMemoryCache = { ts: Date.now(), tree };
        try {
          const dir = path.dirname(AREAS_CACHE_FILE);
          if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
          const tmp = `${AREAS_CACHE_FILE}.tmp-${process.pid}-${Date.now()}`;
          fs.writeFileSync(tmp, JSON.stringify(tree), 'utf8');
          fs.renameSync(tmp, AREAS_CACHE_FILE);
        } catch {
          // Non-fatal disk cache write failure
        }
        return { areas: tree, source: 'hh_api' };
      }
    }
  } catch {
    // Fall back to built-in tree
  } finally {
    clearTimeout(timeout);
  }

  return { areas: FALLBACK_HH_AREAS_TREE, source: 'fallback' };
}

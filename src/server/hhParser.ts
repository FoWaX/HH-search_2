import * as cheerio from 'cheerio';
import type { IncompleteReason, Vacancy, VacancySource } from '../shared/types';

const HH_HOST_REGEX = /^(?:[a-z0-9-]+\.)?hh\.ru$/i;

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
    lowerBody.includes('введите символы с картинки') ||
    lowerBody.includes('ddos-guard') ||
    lowerBody.includes('qrator')
  ) {
    return {
      blocked: true,
      reason: 'captcha',
      message:
        'hh.ru запросил капчу или проверку браузера. Сбор остановлен без обхода защиты; уже собранные вакансии сохранены.',
    };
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
 * Parses vacancy IDs from an hh.ru search results HTML page.
 */
export function parseHhSearchHtml(html: string): string[] {
  const $ = cheerio.load(html);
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
    $('template#HH-Lux-InitialState').html() ||
    $('script#HH-Lux-InitialState').html() ||
    '';
  if (stateText) {
    const matches = stateText.matchAll(/"vacancyId"\s*:\s*(\d{5,12})/g);
    for (const m of matches) {
      ids.add(m[1]);
    }
  }

  return Array.from(ids);
}

export interface ParsedVacancyResult {
  vacancy: Vacancy;
  similarIds: string[];
}

/**
 * Parses an hh.ru vacancy HTML page for title, company, area, experience, full description,
 * all key skill tags, and similar vacancy IDs.
 */
export function parseHhVacancyHtml(
  html: string,
  hhId: string,
  url: string,
  source: VacancySource,
  similarSourceId?: string,
): ParsedVacancyResult | null {
  const $ = cheerio.load(html);

  const title =
    $('[data-qa="vacancy-title"]').first().text().trim() ||
    $('h1').first().text().trim() ||
    $('meta[property="og:title"]').attr('content')?.replace(/\s*—\s*вакансия.*$/i, '').trim() ||
    '';

  const descriptionEl = $('[data-qa="vacancy-description"]').first();
  const description = descriptionEl.length
    ? htmlToReadableText(descriptionEl.html() || '')
    : '';

  if (!title && !description) {
    return null;
  }

  const company =
    $('[data-qa="vacancy-company-name"]').first().text().trim() ||
    $('[data-qa="bloko-header-2"]').first().text().trim() ||
    'Не указана';

  const area =
    $('[data-qa="vacancy-view-location"]').first().text().trim() ||
    $('[data-qa="vacancy-view-raw-address"]').first().text().split(',')[0]?.trim() ||
    'Не указан';

  const experience =
    $('[data-qa="vacancy-experience"]').first().text().trim() || 'Не указан';

  const salary =
    $('[data-qa="vacancy-salary"]').first().text().replace(/\s+/g, ' ').trim() || undefined;

  const skillSet = new Set<string>();
  $('[data-qa="skills-element"], [data-qa="bloko-tag__text"], .bloko-tag__section_text').each(
    (_, el) => {
      const txt = $(el).text().replace(/\s+/g, ' ').trim();
      if (txt && txt.length <= 80) {
        skillSet.add(txt);
      }
    },
  );

  // Also parse embedded JSON state for keySkills if DOM selectors changed
  const initialStateRaw =
    $('template#HH-Lux-InitialState').text() || $('script#HH-Lux-InitialState').text() || '';
  if (initialStateRaw) {
    try {
      const state = JSON.parse(initialStateRaw);
      const ks = state?.vacancyView?.keySkills?.keySkill;
      if (Array.isArray(ks)) {
        for (const s of ks) {
          if (typeof s === 'string' && s.trim()) skillSet.add(s.trim());
          else if (s && typeof s.name === 'string' && s.name.trim()) skillSet.add(s.name.trim());
        }
      }
    } catch {
      // Ignore non-JSON state
    }
  }

  // Extract similar vacancy IDs from links on the page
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
    keySkills: Array.from(skillSet),
    source,
    collectedAt: new Date().toISOString(),
    analysisStatus: 'pending',
    extractedKeywords: [],
    similarSourceId,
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
    source,
    collectedAt: new Date().toISOString(),
    analysisStatus: 'pending',
    extractedKeywords: [],
    similarSourceId,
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
 * Fetches full vacancy details (description + all key skills) from hh.ru.
 * Tries individual JSON endpoint first (fast & structured if open), then falls back to HTML page.
 * Stops immediately on captcha or block without bypassing.
 */
export async function fetchHhVacancyDetails(
  hhId: string,
  source: VacancySource,
  signal?: AbortSignal,
  similarSourceId?: string,
): Promise<{
  vacancy?: Vacancy;
  similarIds: string[];
  block?: BlockDetectionResult;
  error?: string;
}> {
  const pageUrl = `https://hh.ru/vacancy/${hhId}`;
  const apiUrl = `https://api.hh.ru/vacancies/${hhId}`;

  // Try individual vacancy API first (note: public search API is closed, individual vacancy JSON may or may not be open)
  const apiRes = await fetchHhSafe(apiUrl, signal, 'application/json');
  if (apiRes.block?.blocked && apiRes.block.reason === 'captcha') {
    return { similarIds: [], block: apiRes.block };
  }

  let vacancy: Vacancy | null = null;
  if (apiRes.ok) {
    try {
      const parsed = JSON.parse(apiRes.body) as Record<string, unknown>;
      vacancy = parseHhApiVacancyJson(parsed, hhId, source, similarSourceId);
    } catch {
      vacancy = null;
    }
  }

  // If API didn't yield a full vacancy (or we want HTML fallback), fetch the web page
  if (!vacancy || !vacancy.description) {
    const htmlRes = await fetchHhSafe(pageUrl, signal);
    if (htmlRes.block?.blocked) {
      return { similarIds: [], block: htmlRes.block };
    }
    if (!htmlRes.ok) {
      return { similarIds: [], error: htmlRes.error || `Не удалось загрузить вакансию #${hhId}` };
    }
    const parsedHtml = parseHhVacancyHtml(htmlRes.body, hhId, pageUrl, source, similarSourceId);
    if (!parsedHtml) {
      return { similarIds: [], error: `Не удалось разобрать страницу вакансии #${hhId}` };
    }
    return { vacancy: parsedHtml.vacancy, similarIds: parsedHtml.similarIds };
  }

  return { vacancy, similarIds: [] };
}

/**
 * Fetches similar vacancy IDs for a given vacancy ID without bypassing any restrictions.
 */
export async function fetchSimilarVacancyIds(
  hhId: string,
  limit: number,
  signal?: AbortSignal,
): Promise<{ ids: string[]; block?: BlockDetectionResult }> {
  const url = `https://hh.ru/search/vacancy?L_is_autosearch=false&clusters=true&enable_snippets=true&similar_to=${encodeURIComponent(hhId)}`;
  const res = await fetchHhSafe(url, signal);
  if (res.block?.blocked) {
    return { ids: [], block: res.block };
  }
  if (!res.ok) {
    return { ids: [] };
  }
  const ids = parseHhSearchHtml(res.body).filter((id) => id !== hhId).slice(0, limit);
  return { ids };
}

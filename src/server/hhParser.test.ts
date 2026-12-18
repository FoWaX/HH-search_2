import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildHhSearchUrl,
  buildHhSimilarSearchUrl,
  detectHhBlockOrCaptcha,
  parseHhSearchHtml,
  parseHhSearchPreviewHtml,
  parseHhVacancyHtml,
  validateHhUrl,
} from './hhParser';

test('validateHhUrl allows only https hh.ru domains and blocks SSRF targets', () => {
  const okMain = validateHhUrl('https://hh.ru/vacancy/102938475');
  assert.equal(okMain.ok, true);
  if (okMain.ok) assert.equal(okMain.vacancyId, '102938475');

  const okSub = validateHhUrl('https://spb.hh.ru/vacancy/99887766?from=vacancy_search_list');
  assert.equal(okSub.ok, true);
  if (okSub.ok) assert.equal(okSub.vacancyId, '99887766');

  // Must block non-https, localhost, metadata IP, external domains, credentials
  assert.equal(validateHhUrl('http://hh.ru/vacancy/12345').ok, false);
  assert.equal(validateHhUrl('https://127.0.0.1/vacancy/12345').ok, false);
  assert.equal(validateHhUrl('https://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validateHhUrl('https://evil-hh.ru/vacancy/12345').ok, false);
  assert.equal(validateHhUrl('https://hh.ru.evil.com/vacancy/12345').ok, false);
  assert.equal(validateHhUrl('https://user:pass@hh.ru/vacancy/12345').ok, false);
});

test('buildHhSearchUrl builds multi-area query parameters cleanly', () => {
  const url = buildHhSearchUrl({
    query: 'Python разработчик',
    areas: ['1', '2', '1624'],
    experience: 'between1And3',
    page: 0,
  });
  const parsed = new URL(url);
  assert.equal(parsed.origin, 'https://hh.ru');
  assert.equal(parsed.pathname, '/search/vacancy');
  assert.equal(parsed.searchParams.get('text'), 'Python разработчик');
  assert.deepEqual(parsed.searchParams.getAll('area'), ['1', '2', '1624']);
  assert.equal(parsed.searchParams.get('experience'), 'between1And3');
});

test('buildHhSimilarSearchUrl uses real hh.ru from=similar_vacancies&vacancy_id= endpoint', () => {
  const url = buildHhSimilarSearchUrl({
    hhId: '131489660',
    areas: ['1', '2'],
    experience: 'between3And6',
    page: 1,
  });
  const parsed = new URL(url);
  assert.equal(parsed.pathname, '/search/vacancy');
  assert.equal(parsed.searchParams.get('from'), 'similar_vacancies');
  assert.equal(parsed.searchParams.get('vacancy_id'), '131489660');
  assert.deepEqual(parsed.searchParams.getAll('area'), ['1', '2']);
  assert.equal(parsed.searchParams.get('experience'), 'between3And6');
  assert.equal(parsed.searchParams.get('page'), '1');
});

test('detectHhBlockOrCaptcha stops cleanly on captcha, 403, and 429', () => {
  const captcha = detectHhBlockOrCaptcha(200, '<html>Подтвердите, что вы не робот</html>', 'https://hh.ru/account/captcha');
  assert.equal(captcha.blocked, true);
  assert.equal(captcha.reason, 'captcha');

  const rateLimit = detectHhBlockOrCaptcha(429, 'Too Many Requests', 'https://hh.ru/search/vacancy');
  assert.equal(rateLimit.blocked, true);
  assert.equal(rateLimit.reason, 'rate_limit');

  const forbidden = detectHhBlockOrCaptcha(403, 'Forbidden', 'https://api.hh.ru/vacancies');
  assert.equal(forbidden.blocked, true);
  assert.equal(forbidden.reason, 'blocked');

  const ok = detectHhBlockOrCaptcha(200, '<html><h1>Frontend-разработчик</h1></html>', 'https://hh.ru/vacancy/123456');
  assert.equal(ok.blocked, false);
});

test('Item 7: detectHhBlockOrCaptcha does not false-positive on normal vacancy pages mentioning Qrator or DDoS-Guard', () => {
  const normalVacancyHtml = `
    <html>
      <body>
        <h1 data-qa="vacancy-title">Инженер сетевой безопасности (SecOps)</h1>
        <div data-qa="vacancy-description">
          <p>Защита периметра от DDoS-атак с помощью Qrator и DDoS-Guard, настройка WAF.</p>
        </div>
      </body>
    </html>
  `;
  const res = detectHhBlockOrCaptcha(200, normalVacancyHtml, 'https://hh.ru/vacancy/12345678');
  assert.equal(res.blocked, false);

  // Real DDoS-Guard / Qrator challenge interstitial without normal hh.ru markup MUST still stop collection
  const challengeHtml = '<html><head><title>DDoS-Guard</title></head><body>Checking your browser before accessing hh.ru</body></html>';
  const challengeRes = detectHhBlockOrCaptcha(200, challengeHtml, 'https://hh.ru/search/vacancy');
  assert.equal(challengeRes.blocked, true);
  assert.equal(challengeRes.reason, 'captcha');

  const qratorChallengeHtml = '<html><body><script src="/qrator_jsr_challenge.js"></script></body></html>';
  const qratorRes = detectHhBlockOrCaptcha(200, qratorChallengeHtml, 'https://hh.ru/search/vacancy');
  assert.equal(qratorRes.blocked, true);
  assert.equal(qratorRes.reason, 'captcha');
});

test('parseHhVacancyHtml extracts full description, all key skills, and similar IDs from DOM markup', () => {
  const fixtureHtml = `
    <html>
      <body>
        <h1 data-qa="vacancy-title">Frontend-разработчик React</h1>
        <span data-qa="vacancy-company-name">ООО ТехноСфера</span>
        <span data-qa="vacancy-view-location">Москва</span>
        <span data-qa="vacancy-experience">1–3 года</span>
        <div data-qa="vacancy-description">
          <p>Требуется уверенное знание TypeScript и React.</p>
          <ul><li>Код-ревью</li><li>Оптимизация производительности</li></ul>
        </div>
        <div>
          <span data-qa="bloko-tag__text">TypeScript</span>
          <span data-qa="bloko-tag__text">React</span>
          <span data-qa="bloko-tag__text">Git</span>
        </div>
        <a href="https://hh.ru/vacancy/55566677">Похожая вакансия</a>
      </body>
    </html>
  `;

  const parsed = parseHhVacancyHtml(fixtureHtml, '11122233', 'https://hh.ru/vacancy/11122233', 'hh_url');
  assert.ok(parsed);
  assert.equal(parsed.vacancy.title, 'Frontend-разработчик React');
  assert.equal(parsed.vacancy.company, 'ООО ТехноСфера');
  assert.equal(parsed.vacancy.area, 'Москва');
  assert.deepEqual(parsed.vacancy.keySkills, ['TypeScript', 'React', 'Git']);
  assert.equal(parsed.vacancy.description.includes('TypeScript'), true);
  assert.equal(parsed.vacancy.description.includes('Код-ревью'), true);
  assert.deepEqual(parsed.similarIds, ['55566677']);
});

test('parseHhVacancyHtml parses modern HH-Lux-InitialState and unions DOM skill tags without losing any', () => {
  const initialState = {
    vacancyView: {
      vacancyFull: {
        vacancy: {
          name: 'Backend Python Developer',
          description: '<p>Разработка высоконагруженных API на Python и FastAPI.</p>',
          company: { visibleName: 'Яндекс' },
          area: { name: 'Казань' },
          workExperience: 'between3And6',
          compensation: { from: 250000, to: 350000, currencyCode: 'RUR' },
          keySkills: ['Python', 'FastAPI', 'PostgreSQL', 'Docker'],
        },
      },
    },
  };

  const fixtureHtml = `
    <html>
      <body>
        <template id="HH-Lux-InitialState">${JSON.stringify(initialState)}</template>
        <div data-qa="skills-element"><span>Redis</span></div>
        <div data-qa="skills-element"><span>Python</span></div>
      </body>
    </html>
  `;

  const parsed = parseHhVacancyHtml(fixtureHtml, '99988877', 'https://hh.ru/vacancy/99988877', 'hh_search');
  assert.ok(parsed);
  assert.equal(parsed.vacancy.title, 'Backend Python Developer');
  assert.equal(parsed.vacancy.company, 'Яндекс');
  assert.equal(parsed.vacancy.area, 'Казань');
  assert.equal(parsed.vacancy.experience, 'От 3 до 6 лет');
  assert.deepEqual(parsed.vacancy.keySkills, ['Python', 'FastAPI', 'PostgreSQL', 'Docker', 'Redis']);
  assert.equal(parsed.vacancy.description.includes('FastAPI'), true);
});

test('parseHhSearchHtml prioritizes SERP vacancy cards over sidebar/promo links', () => {
  const searchHtml = `
    <aside><a href="/vacancy/99999999">Sidebar Promo</a></aside>
    <div data-qa="vacancy-serp__vacancy">
      <a data-qa="serp-item__title" href="https://hh.ru/vacancy/12345678?query=react">One</a>
    </div>
    <div data-qa="vacancy-serp__vacancy">
      <a data-qa="serp-item__title" href="/vacancy/12345678">Duplicate</a>
    </div>
    <div data-qa="vacancy-serp__vacancy">
      <a data-qa="serp-item__title" href="/vacancy/87654321?hhtmFrom=vacancy_search_list">Two</a>
    </div>
  `;
  assert.deepEqual(parseHhSearchHtml(searchHtml), ['12345678', '87654321']);
});

test('parseHhVacancyHtml extracts all skills from hh.ru Magritte vacancy-skill-list DOM and sets keySkillsStatus', () => {
  const skills = [
    'REST API', 'Python', 'event-driven', 'RabbitMQ', 'PostgreSQL',
    'Redis', 'FastAPI', 'Docker', 'Git', 'OpenCV', 'ONVIF',
  ];
  const magritteHtml = `
    <html>
      <body>
        <h1 data-qa="vacancy-title">Middle Backend-разработчик (Python, FastAPI)</h1>
        <div data-qa="vacancy-description"><p>Разработка backend-сервисов на Python и FastAPI.</p></div>
        <ul class="vacancy-skill-list--JsTYRZ5o6dsoavK7">
          ${skills
            .map(
              (s) => `
            <li class="vacancy-skill-list-item--PumrWcVEn0Syd8vd" data-qa="skills-element">
              <div class="magritte-tag___WdGXk_5-5-4_xhh">
                <div class="magritte-tag__label___YHV-o_5-5-4_xhh">${s}</div>
              </div>
            </li>`,
            )
            .join('')}
        </ul>
      </body>
    </html>
  `;

  const parsed = parseHhVacancyHtml(magritteHtml, '140112635', 'https://hh.ru/vacancy/140112635', 'hh_search');
  assert.ok(parsed);
  assert.deepEqual(parsed.vacancy.keySkills, skills);
  assert.equal(parsed.vacancy.keySkillsStatus, 'found');

  // Vacancy with explicitly empty keySkills array in HH-Lux-InitialState -> keySkillsStatus === 'empty_on_hh'
  const emptyStateHtml = `
    <html>
      <body>
        <template id="HH-Lux-InitialState">${JSON.stringify({
          vacancyView: {
            vacancyFull: {
              vacancy: {
                name: 'Python-разработчик',
                description: '<p>Описание без тегов.</p>',
                keySkills: [],
              },
            },
          },
        })}</template>
      </body>
    </html>
  `;
  const emptyParsed = parseHhVacancyHtml(emptyStateHtml, '140462449', 'https://hh.ru/vacancy/140462449', 'hh_search');
  assert.ok(emptyParsed);
  assert.deepEqual(emptyParsed.vacancy.keySkills, []);
  assert.equal(emptyParsed.vacancy.keySkillsStatus, 'empty_on_hh');
});

test('Item 14: parseHhSearchPreviewHtml extracts titles, companies, areas, salaries and deduplicates SERP cards', () => {
  const html = `
    <div data-qa="vacancy-serp__vacancy">
      <a data-qa="serp-item__title" href="https://hh.ru/vacancy/11112222?query=python">Python Developer</a>
      <a data-qa="vacancy-serp__vacancy-employer">ООО Альфа</a>
      <span data-qa="vacancy-serp__vacancy-address">Москва</span>
      <span data-qa="vacancy-serp__vacancy-compensation">от 250 000 ₽</span>
    </div>
    <div data-qa="vacancy-serp__vacancy">
      <a data-qa="serp-item__title" href="/vacancy/33334444">DWH Engineer (ETL)</a>
      <a data-qa="vacancy-serp__vacancy-employer">ООО Бета</a>
      <span data-qa="vacancy-serp__vacancy-address">Санкт-Петербург</span>
    </div>
    <div data-qa="vacancy-serp__vacancy">
      <a data-qa="serp-item__title" href="/vacancy/11112222">Duplicate Alpha</a>
    </div>
  `;

  const preview = parseHhSearchPreviewHtml(html);
  assert.equal(preview.length, 2);
  assert.deepEqual(preview[0], {
    hhId: '11112222',
    title: 'Python Developer',
    company: 'ООО Альфа',
    area: 'Москва',
    salary: 'от 250 000 ₽',
    url: 'https://hh.ru/vacancy/11112222',
  });
  assert.equal(preview[1].hhId, '33334444');
  assert.equal(preview[1].title, 'DWH Engineer (ETL)');
});


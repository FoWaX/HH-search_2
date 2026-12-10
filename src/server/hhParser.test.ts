import test from 'node:test';
import assert from 'node:assert/strict';
import {
  detectHhBlockOrCaptcha,
  parseHhSearchHtml,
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

test('parseHhVacancyHtml extracts full description, all key skills, and similar IDs', () => {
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

test('parseHhSearchHtml extracts unique vacancy IDs from search markup', () => {
  const searchHtml = `
    <a href="https://hh.ru/vacancy/12345678?query=react">One</a>
    <a href="/vacancy/12345678">Duplicate</a>
    <a href="/vacancy/87654321?hhtmFrom=vacancy_search_list">Two</a>
  `;
  assert.deepEqual(parseHhSearchHtml(searchHtml), ['12345678', '87654321']);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { matchTermInResume } from './matcher';
import type { SynonymGroup } from './types';

test('Java must NOT falsely match JavaScript or JavaEE', () => {
  const resume = 'Опыт коммерческой разработки на JavaScript (ES6+), TypeScript и React. Знаком с JavaEE.';
  const javaMatch = matchTermInResume('Java', resume);
  assert.equal(javaMatch.matched, false);

  const jsMatch = matchTermInResume('JavaScript', resume);
  assert.equal(jsMatch.matched, true);
});

test('Java matches standalone mentions with punctuation or slashes', () => {
  assert.equal(matchTermInResume('Java', 'Стек: Java, Spring Boot, PostgreSQL.').matched, true);
  assert.equal(matchTermInResume('Java', 'Разработка на Java/Kotlin.').matched, true);
  assert.equal(matchTermInResume('Java', 'Опыт с Java 17.').matched, true);
});

test('Short language names C, Go, R do not falsely match longer identifiers', () => {
  const resume = 'Стек: C++, C#, CSS3, React, MongoDB, Django, Google Cloud, GitLab CI, PostgreSQL.';
  assert.equal(matchTermInResume('C', resume).matched, false);
  assert.equal(matchTermInResume('Go', resume).matched, false);
  assert.equal(matchTermInResume('Git', resume).matched, false);
  assert.equal(matchTermInResume('SQL', resume).matched, false);

  assert.equal(matchTermInResume('C++', resume).matched, true);
  assert.equal(matchTermInResume('C#', resume).matched, true);
  assert.equal(matchTermInResume('GitLab CI', resume).matched, true);
  assert.equal(matchTermInResume('PostgreSQL', resume).matched, true);
});

test('Dot-containing technologies (.NET, Node.js) match accurately without leaking', () => {
  const resume = 'Бэкенд на Node.js и .NET 8.';
  assert.equal(matchTermInResume('Node.js', resume).matched, true);
  assert.equal(matchTermInResume('.NET', resume).matched, true);
  // Without synonym group, bare "Node" should not match "Node.js"
  assert.equal(matchTermInResume('Node', resume, []).matched, false);
});

test('Synonym groups expand resume matching accurately', () => {
  const synonyms: SynonymGroup[] = [
    { id: '1', canonical: 'PostgreSQL', aliases: ['Postgres', 'Постгрес'] },
    { id: '2', canonical: 'Go', aliases: ['Golang'] },
  ];
  const resume = 'Работал с Постгрес и писал микросервисы на Golang.';
  const pg = matchTermInResume('PostgreSQL', resume, synonyms);
  assert.equal(pg.matched, true);
  assert.equal(pg.matchedForm, 'Постгрес');

  const go = matchTermInResume('Go', resume, synonyms);
  assert.equal(go.matched, true);
  assert.equal(go.matchedForm, 'Golang');
});

test('Cyrillic phrases normalize ё/е and respect word boundaries', () => {
  const resume = 'Проведение код-ревью, удаленная работа, аттестация сотрудников.';
  assert.equal(matchTermInResume('удалённая работа', resume).matched, true);
  assert.equal(matchTermInResume('код-ревью', resume).matched, true);
  // "тест" must NOT falsely match inside "аттестация"
  assert.equal(matchTermInResume('тест', resume).matched, false);
});

test('Item 12: matches Python in Python3, .NET in ASP.NET, and Russian case/number forms without false Java/JavaScript matches', () => {
  assert.equal(matchTermInResume('Python', 'Бэкенд-разработка на Python3 и FastAPI.').status, 'present');
  assert.equal(matchTermInResume('Python', 'Скрипты на Python3.11 для ETL.').status, 'present');
  assert.equal(matchTermInResume('.NET', 'Коммерческий опыт с ASP.NET Core и EF Core.').status, 'present');
  assert.equal(matchTermInResume('.NET', 'Настройка сети my.network и DNS.').status, 'absent');

  // Same Russian word in different case/number -> present ("Есть")
  assert.equal(
    matchTermInResume('управление командой', 'Опыт управления командами из 6 инженеров.').status,
    'present',
  );
  assert.equal(
    matchTermInResume('оптимизация производительности', 'Задачи по оптимизации производительности PostgreSQL.').status,
    'present',
  );

  // Strict non-regression: Java must still NOT match JavaScript
  assert.equal(matchTermInResume('Java', 'Опыт разработки на JavaScript и Python3.').status, 'absent');
});

test('3-status resume matching: present vs similar (shared Russian root) vs absent, strict Latin, and ignores emails/URLs', () => {
  // 1. "Есть" (present): exact, case/number, synonym, tech version
  assert.equal(matchTermInResume('администрирование', 'Опыт администрирования Linux-серверов.').status, 'present');
  assert.equal(matchTermInResume('проектирование', 'Занимался проектированием баз данных.').status, 'present');

  // 2. "Похоже, проверь" (similar): shared Russian root, different word — matched MUST be false, snippet MUST be present
  const adminSimilar = matchTermInResume('администрирование', 'На прошлом месте администрировал серверы Linux и настраивал бэкапы.');
  assert.equal(adminSimilar.status, 'similar');
  assert.equal(adminSimilar.matched, false);
  assert.equal(adminSimilar.matchedText, 'администрировал');
  assert.equal(adminSimilar.snippet?.includes('администрировал'), true);

  const projectSimilar = matchTermInResume('проектирование', 'Участвовал в крупном проекте по миграции данных.');
  assert.equal(projectSimilar.status, 'similar');
  assert.equal(projectSimilar.matched, false);
  assert.equal(projectSimilar.matchedText, 'проекте');
  assert.equal(projectSimilar.snippet?.includes('проекте'), true);

  const manageSimilar = matchTermInResume('управление командой', 'Управлял командой из 6 инженеров, проводил 1-on-1.');
  assert.equal(manageSimilar.status, 'similar');
  assert.equal(manageSimilar.matched, false);

  // 3. Strict Latin/tech: NEVER "similar" for shared Latin prefix/root
  assert.equal(matchTermInResume('Java', 'Опыт коммерческой разработки на JavaScript.').status, 'absent');
  assert.equal(matchTermInResume('React', 'Использую Reactive Extensions в проекте.').status, 'absent');
  assert.equal(matchTermInResume('Admin', 'System Administrator in enterprise IT.').status, 'absent');

  // 4. Ignore emails and URLs completely (while still preserving ASP.NET / Node.js)
  const contactOnlyResume =
    'Контакты: java.dev@python.ru, https://github.com/docker-pro/kubernetes-app, www.react-master.org/cv, github.com/golang/redis, my-postgres.ru. Стек: ASP.NET и Node.js.';
  assert.equal(matchTermInResume('Java', contactOnlyResume).status, 'absent');
  assert.equal(matchTermInResume('Python', contactOnlyResume).status, 'absent');
  assert.equal(matchTermInResume('Docker', contactOnlyResume).status, 'absent');
  assert.equal(matchTermInResume('Kubernetes', contactOnlyResume).status, 'absent');
  assert.equal(matchTermInResume('React', contactOnlyResume).status, 'absent');
  assert.equal(matchTermInResume('Redis', contactOnlyResume).status, 'absent');
  assert.equal(matchTermInResume('Postgres', contactOnlyResume).status, 'absent');
  // Real tech names with dots must still match!
  assert.equal(matchTermInResume('.NET', contactOnlyResume).status, 'present');
  assert.equal(matchTermInResume('Node.js', contactOnlyResume).status, 'present');
});

test('Matches .js/JS framework spelling variants and Код-ревью/ревью automatically in resume', () => {
  assert.equal(matchTermInResume('Nest.js', 'Писал микросервисы на NestJS и PostgreSQL.').status, 'present');
  assert.equal(matchTermInResume('NestJS', 'Бэкенд на Nest.js и TypeScript.').status, 'present');
  assert.equal(matchTermInResume('Код-ревью', 'Проводил регулярное ревью в команде.').status, 'present');
  assert.equal(matchTermInResume('ревью', 'Опыт проведения код-ревью и менторства.').status, 'present');
  // Strict non-regression: Java must still NOT match JavaScript
  assert.equal(matchTermInResume('Java', 'Разработка на JavaScript и NestJS.').status, 'absent');
});

test('Item 7, Item 18 & Item 19: normalizes Unicode hyphens, strips bare ivanov.net while keeping ASP.NET, and matches SQL-запросов with SQL запросы', () => {
  // Item 7: Unicode hyphens (U+2011 non-breaking hyphen, en-dash, em-dash)
  const unicodeResume = 'Опыт регулярного код‑ревью, CI–CD пайплайнов и e—commerce систем.';
  assert.equal(matchTermInResume('Код-ревью', unicodeResume).status, 'present');
  assert.equal(matchTermInResume('CI-CD', unicodeResume).status, 'present');

  // Item 18: Bare domains without protocol must NOT trigger .NET false positives
  const portfolioResume = 'Портфолио: ivanov.net, blog.dev, landing.io, showcase.app. Стек: Python и FastAPI.';
  assert.equal(matchTermInResume('.NET', portfolioResume).status, 'absent');
  assert.equal(matchTermInResume('dev', portfolioResume).status, 'absent');

  // Real dot-containing tech terms must still match cleanly
  assert.equal(matchTermInResume('.NET', 'Стек: ASP.NET Core, .NET 8 и ivanov.net').status, 'present');
  assert.equal(matchTermInResume('Node.js', 'Стек: Node.js и Socket.IO (сайт myportfolio.io)').status, 'present');
  assert.equal(matchTermInResume('Socket.IO', 'Стек: Node.js и Socket.IO (сайт myportfolio.io)').status, 'present');

  // Item 19: Hyphenated compound vs spaces (splits SQL-запросов -> sql + запросов)
  const sqlVerbResume = 'Ускорял бэкенд, оптимизировал SQL запросы и строил индексы.';
  const sqlVerbMatch = matchTermInResume('Оптимизация SQL-запросов', sqlVerbResume);
  assert.equal(sqlVerbMatch.status, 'similar');
  assert.equal(sqlVerbMatch.matchedText, 'оптимизировал SQL запросы');

  const sqlNounResume = 'Опыт оптимизации SQL запросов и индексов.';
  const sqlNounMatch = matchTermInResume('Оптимизация SQL-запросов', sqlNounResume);
  assert.equal(sqlNounMatch.matched, true);
  assert.equal(sqlNounMatch.status, 'present');
});




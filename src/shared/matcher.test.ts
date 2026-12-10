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

test('Item 12: matches Python in Python3, .NET in ASP.NET, and Russian word forms without false Java/JavaScript matches', () => {
  assert.equal(matchTermInResume('Python', 'Бэкенд-разработка на Python3 и FastAPI.').matched, true);
  assert.equal(matchTermInResume('Python', 'Скрипты на Python3.11 для ETL.').matched, true);
  assert.equal(matchTermInResume('.NET', 'Коммерческий опыт с ASP.NET Core и EF Core.').matched, true);
  assert.equal(matchTermInResume('.NET', 'Настройка сети my.network и DNS.').matched, false);

  assert.equal(
    matchTermInResume('управление командой', 'Управлял командой из 6 инженеров, проводил 1-on-1.').matched,
    true,
  );
  assert.equal(
    matchTermInResume('оптимизация производительности', 'Оптимизировал производительность PostgreSQL на 40%.').matched,
    true,
  );
  assert.equal(
    matchTermInResume('разработка интерфейсов', 'Разрабатывал интерфейсы для личного кабинета.').matched,
    true,
  );

  // Strict non-regression: Java must still NOT match JavaScript
  assert.equal(matchTermInResume('Java', 'Опыт разработки на JavaScript и Python3.').matched, false);
});


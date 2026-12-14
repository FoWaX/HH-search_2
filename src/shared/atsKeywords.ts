import { stripEmailsAndUrls } from './matcher';
import type { ExtractedKeyword, KeywordGroup, RequirementLevel } from './types';

interface AtsKeywordRule {
  term: string;
  group: KeywordGroup;
  pattern: RegExp;
}

const PLUS_SECTION_HEADER_RE =
  /(?:будет\s+плюсом|будет\s+преимуществом|как\s+плюс|желательно|приветствуется|дополнительным\s+преимуществом|плюсом\s+будет)/i;

const REQUIRED_SECTION_HEADER_RE =
  /(?:обязанности|требования|что\s+нужно\s+делать|чем\s+предстоит\s+заниматься|наши\s+ожидания|мы\s+жд[её]м|стек|задачи)/i;

const PLUS_INLINE_RE =
  /(?:будет\s+плюсом|будет\s+преимуществом|желательно|приветствуется|как\s+плюс|не\s+обязательно|опционально)/i;

/**
 * Curated everyday/conversational ATS keywords, standalone working nouns, and metrics/KPIs
 * commonly filtered by HR & AI resume screeners across Russian IT (and general) vacancies.
 * Complements Gemini extraction without removing any formal technical/task keywords.
 */
const ATS_KEYWORD_RULES: ReadonlyArray<AtsKeywordRule> = [
  // --- Everyday / conversational IT & workflow shorthand ---
  {
    term: 'прод',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])(?:прод(?:а|е|ом|у)?|продакш[еэ]?н(?:а|е|ом|у)?|production)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'деплой',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:депло(?:й|я|ем|е|ить|ймент[а-я]*)|deploy(?:ment)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'релизы',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:релиз(?:а|ы|ов|ам|ами|ах|е|ом|н[а-я]+|ить)?|releases?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'инциденты',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])инцидент(?:а|ы|ов|ам|ами|ах|е|ом)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'алерты',
    group: 'technologies',
    pattern: /(?<![\p{L}\p{N}_-])(?:алерт(?:а|ы|ов|ами|ах|инг[а-я]*)?|alerting|alerts?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'логи',
    group: 'technologies',
    pattern: /(?<![\p{L}\p{N}_-])(?:лог(?:и|ов|ами|ах)|логирован(?:ие|ия|ием|ии))(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'бэкапы',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:б[эе]кап(?:а|ы|ов|ами|ах|ирован[а-я]*)?|backups?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'миграции',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])миграци(?:я|и|й|ю|ей|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'легаси',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])(?:легаси|legacy)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'техдолг',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:техдолг(?:а|е|ом|у)?|техническ(?:ий|ого|им|ом|ому)\s+долг(?:а|е|ом|у)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'фичи',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:фич(?:а|и|ей|у|ами|ах)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'таски',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:таск(?:а|и|ок|ов|ами|ах|у|е)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'багфиксинг',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:багфикс(?:инг(?:а|е|ом)?)?|баг(?:и|ов|ами|ах)|bugfix(?:ing)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'хотфиксы',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:хотфикс(?:а|ы|ов|ами|ах)?|hotfix(?:es)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'дежурства',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:дежурств(?:о|а|е|ами|ах)?|он-?колл(?:а|е|ы)?|on-?call)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'Код-ревью',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:код[\s-]+ревью|ревью(?:\s+кода)?|code[\s-]+review)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'дейлики',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:дейлик(?:и|ов|ах|ами)?|стендап(?:ы|ов|ах)?|daily)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'созвоны',
    group: 'soft_skills',
    pattern: /(?<![\p{L}\p{N}_-])(?:созвон(?:а|ы|ов|ами|ах)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'спринты',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])спринт(?:а|ы|ов|ами|ах|е|ом)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'бэклог',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:б[эе]клог(?:а|е|ом|у)?|backlog)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'тикеты',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])тикет(?:а|ы|ов|ами|ах|е|ом)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'админка',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])(?:админк(?:а|и|у|е|ой)|админ-?панел(?:ь|и|ью))(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'хайлоад',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])(?:хайлоад(?:а|е|ом)?|high-?load)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'бэк',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])(?:бэк(?:а|е|ом)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'фронт',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])(?:фронт(?:а|е|ом)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'микросервисы',
    group: 'technologies',
    pattern: /(?<![\p{L}\p{N}_-])микросервис(?:а|ы|ов|ами|ах|н[а-я]+)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'монолит',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])монолит(?:а|е|ом|н[а-я]+)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'соцсети',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])(?:соцсет(?:и|ей|ям|ями|ях)|социальн(?:ые|ых|ым|ыми)\s+сет(?:и|ей|ям|ями|ях))(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'мессенджеры',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])мессенджер(?:а|ы|ов|ами|ах|е)?(?![\p{L}\p{N}_-])/iu,
  },

  // --- Metrics, KPIs & Analytics ATS terms ---
  {
    term: 'метрики',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])метрик(?:а|и|у|ой|ам|ами|ах)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'аналитика',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])аналитик(?:а|и|у|ой|е)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'гипотезы',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])гипотез(?:а|ы|у|ой|ам|ами|ах)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'ключевые показатели',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])ключев(?:ые|ых|ым|ыми)\s+показател(?:и|ей|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'показатели',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])показател(?:ь|я|ю|ем|е|и|ей|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'дашборды',
    group: 'technologies',
    pattern: /(?<![\p{L}\p{N}_-])(?:дашборд(?:а|ы|ов|ами|ах|е|ом)?|dashboards?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'отчёты',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])отч[её]т(?:а|ы|ов|ами|ах|е|ом|ност[ьи])?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'конверсия',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])конверси(?:я|и|ю|ей|й)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'воронка',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])воронк(?:а|и|у|ой|е|ам|ами|ах)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'конкуренты',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])конкурент(?:а|ы|ов|ам|ами|ах)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'кампании',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])кампани(?:я|и|ю|ей|й|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
  },
  { term: 'KPI', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])kpi(?![\p{L}\p{N}_+#])/iu },
  { term: 'SLA', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])sla(?![\p{L}\p{N}_+#])/iu },
  { term: 'SLO', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])slo(?![\p{L}\p{N}_+#])/iu },
  { term: 'SLI', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])sli(?![\p{L}\p{N}_+#])/iu },
  { term: 'ROI', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])roi(?![\p{L}\p{N}_+#])/iu },
  { term: 'ROMI', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])romi(?![\p{L}\p{N}_+#])/iu },
  { term: 'LTV', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])ltv(?![\p{L}\p{N}_+#])/iu },
  { term: 'CPA', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])cpa(?![\p{L}\p{N}_+#])/iu },
  { term: 'CPL', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])cpl(?![\p{L}\p{N}_+#])/iu },
  { term: 'MTTR', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])mttr(?![\p{L}\p{N}_+#])/iu },
  { term: 'RPO', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])rpo(?![\p{L}\p{N}_+#])/iu },
  { term: 'RTO', group: 'domain', pattern: /(?<![\p{L}\p{N}_+#.])rto(?![\p{L}\p{N}_+#])/iu },

  // --- Core standalone ATS working nouns ---
  // Note: general nouns ("поддержка", "анализ", "нагрузка", "безопасность", "оптимизация")
  // are intentionally NOT listed here as standalone terms — they are extracted ONLY together
  // with their object/qualifier via extractObjectBoundAtsKeywords().
  {
    term: 'мониторинг',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])мониторинг(?:а|е|ом|у)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'архитектура',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])архитектур(?:а|ы|у|ой|е)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'интеграция',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])интеграци(?:я|и|ю|ей|й|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'производительность',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])производительност(?:ь|и|ью)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'автоматизация',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])автоматизаци(?:я|и|ю|ей)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'документация',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:документаци(?:я|и|ю|ей)|документирован(?:ие|ия|ием|ии))(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'масштабирование',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:масштабирован(?:ие|ия|ием|ии)|масштабируемост(?:ь|и|ью))(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'отказоустойчивость',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])отказоустойчивост(?:ь|и|ью)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'тестирование',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])тестирован(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'рефакторинг',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])рефакторинг(?:а|е|ом|у)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'траблшутинг',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:траблшутинг(?:а|е|ом)?|troubleshooting)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'профилирование',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])профилирован(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'сопровождение',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])сопровожден(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'внедрение',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])внедрен(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'проектирование',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])проектирован(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'администрирование',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])администрирован(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
];

// Filler / non-object words that must NEVER serve as the object of general words
// ("поддержка и развитие", "анализ в компании", "оптимизация для нас", etc.)
const INVALID_OBJECT_WORDS = new Set([
  'и', 'или', 'а', 'но', 'да', 'либо', 'в', 'во', 'на', 'с', 'со', 'по', 'для', 'от', 'до',
  'из', 'к', 'ко', 'о', 'об', 'при', 'без', 'над', 'под', 'через', 'между', 'у', 'за', 'про',
  'что', 'чтобы', 'как', 'если', 'где', 'когда', 'который', 'которая', 'которое', 'которые',
  'которых', 'которому', 'которой', 'также', 'тоже', 'только', 'даже', 'уже', 'еще', 'ещё',
  'не', 'ни', 'нет', 'все', 'всё', 'всех', 'всем', 'этого', 'этой', 'этих', 'этот', 'эта',
  'наш', 'наша', 'наше', 'наши', 'наших', 'нашей', 'нашего', 'свой', 'своих', 'своей',
  'будет', 'может', 'нужно', 'необходимо', 'должен', 'является', 'включая', 'включает',
  'плюсом', 'преимуществом', 'желательно', 'приветствуется', 'компании', 'команды', 'команде',
  'опыт', 'знание', 'умение', 'навыки', 'развитие', 'развития', 'разработка', 'разработки',
  'сопровождение', 'внедрение', 'тестирование', 'проектирование', 'администрирование',
  'доработка', 'улучшение', 'настройка', 'обеспечение', 'ведение', 'проведение', 'контроль',
  'участие', 'работа', 'работ', 'задач', 'задачи', 'других', 'другие', 'иных', 'новых', 'текущих',
  'существующих', 'действующих', 'различных', 'всевозможных',
]);

const ADJECTIVE_LIKE_RE =
  /^[а-яё]{4,}(?:ых|их|ого|его|ой|ей|ые|ие|ым|им|ую|юю|ая|яя|ое|ее|ый)$/i;

const OBJECT_TOKEN_RE = /^([a-zа-яё0-9+#._/-]+)/iu;

function formatObjectToken(token: string): string {
  // Preserve uppercase acronyms / mixed-case tech names (SQL-запросов, БД, API, 1С, 24/7, IT-инфраструктуры)
  if (/[A-ZА-ЯЁ]{2,}/.test(token) || /[a-z][A-Z]/.test(token) || /\d/.test(token)) {
    return token;
  }
  return token.toLowerCase();
}

function captureObjectAfterMatch(tail: string): string | null {
  // Only allow horizontal whitespace directly after the head word (never cross punctuation like , ; . : —)
  const wsMatch = tail.match(/^[\t \u00A0]+/);
  if (!wsMatch) return null;

  let cursor = wsMatch[0].length;
  const firstMatch = tail.slice(cursor).match(OBJECT_TOKEN_RE);
  if (!firstMatch) return null;

  const firstRaw = firstMatch[1].replace(/^[.,;:!?()[\]«»"']+|[.,;:!?()[\]«»"']+$/g, '');
  const firstLower = firstRaw.toLowerCase().replace(/ё/g, 'е');
  if (!firstRaw || firstRaw.length < 2 || INVALID_OBJECT_WORDS.has(firstLower)) {
    return null;
  }

  const captured = [formatObjectToken(firstRaw)];
  cursor += firstMatch[0].length;

  // Capture a 2nd word when the 1st word is a modifier adjective (e.g. "сложных запросов", "высоконагруженных сервисов")
  // or a two-word Russian IT object ("баз данных" / "базы данных" / "базу данных", "работы <X>")
  const isNounWithAdjEnding = /^(?:данных|пользователей|сервисов|сетей|систем|приложений|требований|решений|событий)$/i.test(firstLower);
  const needsSecondWord =
    (!isNounWithAdjEnding && ADJECTIVE_LIKE_RE.test(firstRaw)) ||
    /^(?:баз(?:а|ы|у|е)?|работ(?:ы|у|е)?|веб|бизнес)$/i.test(firstLower);

  if (needsSecondWord) {
    const ws2 = tail.slice(cursor).match(/^[\t \u00A0]+/);
    if (ws2) {
      const secondMatch = tail.slice(cursor + ws2[0].length).match(OBJECT_TOKEN_RE);
      if (secondMatch) {
        const secondRaw = secondMatch[1].replace(/^[.,;:!?()[\]«»"']+|[.,;:!?()[\]«»"']+$/g, '');
        const secondLower = secondRaw.toLowerCase().replace(/ё/g, 'е');
        if (secondRaw && secondRaw.length >= 2 && !INVALID_OBJECT_WORDS.has(secondLower)) {
          captured.push(formatObjectToken(secondRaw));
        }
      }
    }
  }

  // Reject dangling single adjective with no noun object (e.g. "поддержка сложных")
  if (captured.length === 1 && !isNounWithAdjEnding && ADJECTIVE_LIKE_RE.test(firstRaw)) {
    return null;
  }

  return captured.join(' ');
}

interface ObjectBoundHead {
  canonicalHead: string;
  group: KeywordGroup;
  headPattern: RegExp;
}

const OBJECT_BOUND_HEADS: ReadonlyArray<ObjectBoundHead> = [
  {
    canonicalHead: 'поддержка',
    group: 'tasks',
    headPattern: /(?<![\p{L}\p{N}_-])поддержк(?:а|и|у|ой|е)(?![\p{L}\p{N}_-])/giu,
  },
  {
    canonicalHead: 'анализ',
    group: 'tasks',
    headPattern: /(?<![\p{L}\p{N}_-])анализ(?:а|у|ом|е)?(?![\p{L}\p{N}_-])/giu,
  },
  {
    canonicalHead: 'оптимизация',
    group: 'tasks',
    headPattern: /(?<![\p{L}\p{N}_-])оптимизаци(?:я|и|ю|ей|е)(?![\p{L}\p{N}_-])/giu,
  },
  {
    canonicalHead: 'безопасность',
    group: 'domain',
    headPattern: /(?<![\p{L}\p{N}_-])безопасност(?:ь|и|ью)(?![\p{L}\p{N}_-])/giu,
  },
];

const SECURITY_PREFIX_PATTERNS: ReadonlyArray<{ term: string; pattern: RegExp }> = [
  {
    term: 'информационная безопасность',
    pattern: /(?<![\p{L}\p{N}_-])(?:информационн(?:ая|ой|ую)\s+безопасност(?:ь|и|ью)|инфобез(?:а|е|ом)?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'кибербезопасность',
    pattern: /(?<![\p{L}\p{N}_-])кибербезопасност(?:ь|и|ью)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'сетевая безопасность',
    pattern: /(?<![\p{L}\p{N}_-])сетев(?:ая|ой|ую)\s+безопасност(?:ь|и|ью)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'облачная безопасность',
    pattern: /(?<![\p{L}\p{N}_-])облачн(?:ая|ой|ую)\s+безопасност(?:ь|и|ью)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'прикладная безопасность',
    pattern: /(?<![\p{L}\p{N}_-])прикладн(?:ая|ой|ую)\s+безопасност(?:ь|и|ью)(?![\p{L}\p{N}_-])/iu,
  },
];

const LOAD_QUALIFIED_PATTERNS: ReadonlyArray<{ term: string; group: KeywordGroup; pattern: RegExp }> = [
  {
    term: 'высокая нагрузка',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])высок(?:ая|ой|ую|ие|их|им|ими)\s+нагрузк(?:а|и|у|ой|е|ам|ами|ах|ок)?(?![\p{L}\p{N}_-])|(?<![\p{L}\p{N}_-])высок(?:их|ими)\s+нагрузок(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'пиковая нагрузка',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])пиков(?:ая|ой|ую|ые|ых|ым|ыми)\s+нагруз(?:к(?:а|и|у|ой|е|ам|ами|ах)|ок)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'нагрузочное тестирование',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])нагрузочн(?:ое|ого|ому|ым|ом)\s+тестирован(?:ие|ия|ию|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
];

const LOAD_ON_OBJECT_RE =
  /(?<![\p{L}\p{N}_-])нагруз(?:к(?:а|и|у|ой|е|ам|ами|ах)|ок)\s+на(?![\p{L}\p{N}_-])/giu;

/**
 * Extracts general ATS nouns ("поддержка", "анализ", "нагрузка", "безопасность", "оптимизация")
 * ONLY when paired with a concrete object or qualifier (e.g. "поддержка пользователей",
 * "анализ логов", "оптимизация запросов", "безопасность данных", "высокая нагрузка").
 */
function extractObjectBoundAtsKeywords(line: string, level: RequirementLevel): ExtractedKeyword[] {
  const results: ExtractedKeyword[] = [];

  for (const spec of OBJECT_BOUND_HEADS) {
    spec.headPattern.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = spec.headPattern.exec(line)) !== null) {
      const tail = line.slice(m.index + m[0].length);
      const objectPart = captureObjectAfterMatch(tail);
      if (objectPart) {
        results.push({
          term: `${spec.canonicalHead} ${objectPart}`,
          group: spec.group,
          level,
        });
      }
    }
  }

  for (const secRule of SECURITY_PREFIX_PATTERNS) {
    if (secRule.pattern.test(line)) {
      results.push({ term: secRule.term, group: 'domain', level });
    }
  }

  for (const loadRule of LOAD_QUALIFIED_PATTERNS) {
    if (loadRule.pattern.test(line)) {
      results.push({ term: loadRule.term, group: loadRule.group, level });
    }
  }

  LOAD_ON_OBJECT_RE.lastIndex = 0;
  let loadMatch: RegExpExecArray | null;
  while ((loadMatch = LOAD_ON_OBJECT_RE.exec(line)) !== null) {
    const tail = line.slice(loadMatch.index + loadMatch[0].length);
    const objectPart = captureObjectAfterMatch(tail);
    if (objectPart) {
      results.push({
        term: `нагрузка на ${objectPart}`,
        group: 'domain',
        level,
      });
    }
  }

  return results;
}

/**
 * Extracts everyday/conversational ATS keywords, standalone working nouns, and metrics
 * that explicitly appear in a vacancy description, preserving required vs plus context.
 */
export function extractConversationalAtsKeywords(description: string): ExtractedKeyword[] {
  if (!description || !description.trim()) return [];

  const sanitized = stripEmailsAndUrls(description);
  const lines = sanitized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  let inPlusSection = false;
  const found = new Map<string, ExtractedKeyword>();

  const register = (item: ExtractedKeyword) => {
    const dedupKey = item.term.toLowerCase().replace(/ё/g, 'е');
    const existing = found.get(dedupKey);
    if (!existing) {
      found.set(dedupKey, item);
    } else if (existing.level === 'plus' && item.level === 'required') {
      existing.level = 'required';
    }
  };

  for (const line of lines) {
    // Track section headings (short lines ending with ":" or standalone headers)
    const isShortHeading = line.length <= 75;
    if (isShortHeading && PLUS_SECTION_HEADER_RE.test(line)) {
      inPlusSection = true;
    } else if (isShortHeading && REQUIRED_SECTION_HEADER_RE.test(line)) {
      inPlusSection = false;
    }

    const lineLevel: RequirementLevel =
      inPlusSection || PLUS_INLINE_RE.test(line) ? 'plus' : 'required';

    for (const rule of ATS_KEYWORD_RULES) {
      if (!rule.pattern.test(line)) continue;
      register({
        term: rule.term,
        group: rule.group,
        level: lineLevel,
      });
    }

    for (const boundItem of extractObjectBoundAtsKeywords(line, lineLevel)) {
      register(boundItem);
    }
  }

  return Array.from(found.values());
}

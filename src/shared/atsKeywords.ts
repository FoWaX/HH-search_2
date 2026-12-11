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
    term: 'ревью',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:ревью|code\s+review)(?![\p{L}\p{N}_-])/iu,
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
    term: 'интеграции',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])интеграци(?:я|и|ю|ей|й|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'нагрузка',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])(?:нагрузк(?:а|и|у|ой|е|ам|ами|ах)|нагрузочн[а-я]+)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'производительность',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])производительност(?:ь|и|ью)(?![\p{L}\p{N}_-])/iu,
  },
  {
    term: 'безопасность',
    group: 'domain',
    pattern: /(?<![\p{L}\p{N}_-])(?:безопасност(?:ь|и|ью)|инфобез(?:а|е|ом)?|кибербезопасност(?:ь|и|ью))(?![\p{L}\p{N}_-])/iu,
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
    term: 'оптимизация',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])оптимизаци(?:я|и|ю|ей)(?![\p{L}\p{N}_-])/iu,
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
    term: 'поддержка',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])(?:поддержк(?:а|и|у|ой|е)|саппорт(?:а|е|ом)?)(?![\p{L}\p{N}_-])/iu,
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
  {
    term: 'анализ',
    group: 'tasks',
    pattern: /(?<![\p{L}\p{N}_-])анализ(?:а|е|ом|у)?(?![\p{L}\p{N}_-])/iu,
  },
];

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
      const existing = found.get(rule.term);
      if (!existing) {
        found.set(rule.term, {
          term: rule.term,
          group: rule.group,
          level: lineLevel,
        });
      } else if (existing.level === 'plus' && lineLevel === 'required') {
        existing.level = 'required';
      }
    }
  }

  return Array.from(found.values());
}

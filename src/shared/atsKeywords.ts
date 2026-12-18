import { normalizeDashes, stripEmailsAndUrls } from './matcher';
import type { ExtractedKeyword, KeywordGroup, RequirementLevel } from './types';

interface BilingualAtsKeywordRule {
  group: KeywordGroup;
  ruTerm?: string;
  ruPattern?: RegExp;
  enTerm?: string;
  enPattern?: RegExp;
  /** Language-neutral acronyms (KPI, SLA, ROI, etc.) */
  neutralTerm?: string;
  neutralPattern?: RegExp;
}

const PLUS_SECTION_HEADER_RE =
  /(?:будет\s+плюсом|будет\s+преимуществом|как\s+плюс|желательно|приветствуется|дополнительным\s+преимуществом|плюсом\s+будет|nice\s+to\s+have|would\s+be\s+a?\s*plus|preferred(?:\s+qualifications?)?|bonus\s+points?)/i;

const REQUIRED_SECTION_HEADER_RE =
  /(?:ключевые\s+обязанности|обязанности|обязательные\s+требования|требования|что\s+нужно\s+делать|чем\s+предстоит\s+заниматься|наши\s+ожидания|мы\s+жд[её]м|стек|задачи|личностные\s+качества|личные\s+качества|условия(?:\s+работы)?|мы\s+предлагаем|responsibilities|requirements|qualifications|what\s+you(?:'ll|\s+will)\s+do)/i;

const PLUS_INLINE_RE =
  /(?:будет\s+плюсом|будет\s+преимуществом|желательно|приветствуется|как\s+плюс|не\s+обязательно|опционально|nice\s+to\s+have)/i;

const INLINE_SECTION_SPLIT_RE =
  /(?=(?:^|\s{2,}|[.!?;]\s+)(?:ключевые\s+обязанности|обязательные\s+требования|будет\s+плюсом|будет\s+преимуществом|дополнительным\s+преимуществом|плюсом\s+будет|личностные\s+качества|личные\s+качества|условия\s+работы|наши\s+ожидания|мы\s+предлагаем|чем\s+предстоит\s+заниматься|что\s+нужно\s+делать|обязанности|требования|условия|задачи|приветствуется|желательно|стек|responsibilities|requirements|qualifications|nice\s+to\s+have)\s*:)/giu;

/**
 * Curated everyday/conversational ATS keywords, standalone working nouns, conditions, and metrics/KPIs
 * commonly filtered by HR & AI resume screeners. Language-aware: English-only descriptions NEVER emit Russian terms.
 */
const ATS_KEYWORD_RULES: ReadonlyArray<BilingualAtsKeywordRule> = [
  // --- Everyday / conversational IT & workflow shorthand ---
  {
    group: 'domain',
    ruTerm: 'прод',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:прод(?:а|е|ом|у)?|продакш[еэ]?н(?:а|е|ом|у)?)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'production',
    enPattern: /(?<![\p{L}\p{N}_-])production(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'деплой',
    ruPattern: /(?<![\p{L}\p{N}_-])депло(?:й|я|ем|е|ить|ймент[а-я]*)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'deploy',
    enPattern: /(?<![\p{L}\p{N}_-])deploy(?:ment|ments|ed|ing)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'релизы',
    ruPattern: /(?<![\p{L}\p{N}_-])релиз(?:а|ы|ов|ам|ами|ах|е|ом|н[а-я]+|ить)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'releases',
    enPattern: /(?<![\p{L}\p{N}_-])releases?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'инциденты',
    ruPattern: /(?<![\p{L}\p{N}_-])инцидент(?:а|ы|ов|ам|ами|ах|е|ом)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'incidents',
    enPattern: /(?<![\p{L}\p{N}_-])incidents?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'technologies',
    ruTerm: 'алерты',
    ruPattern: /(?<![\p{L}\p{N}_-])алерт(?:а|ы|ов|ами|ах|инг[а-я]*)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'alerts',
    enPattern: /(?<![\p{L}\p{N}_-])(?:alerting|alerts?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'technologies',
    ruTerm: 'логи',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:лог(?:и|ов|ами|ах)|логирован(?:ие|ия|ием|ии))(?![\p{L}\p{N}_-])/iu,
    enTerm: 'logs',
    enPattern: /(?<![\p{L}\p{N}_-])(?:logs?|logging)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'бэкапы',
    ruPattern: /(?<![\p{L}\p{N}_-])б[эе]кап(?:а|ы|ов|ами|ах|ирован[а-я]*)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'backups',
    enPattern: /(?<![\p{L}\p{N}_-])backups?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'миграции',
    ruPattern: /(?<![\p{L}\p{N}_-])миграци(?:я|и|й|ю|ей|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'migrations',
    enPattern: /(?<![\p{L}\p{N}_-])migrations?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'легаси',
    ruPattern: /(?<![\p{L}\p{N}_-])легаси(?![\p{L}\p{N}_-])/iu,
    enTerm: 'legacy',
    enPattern: /(?<![\p{L}\p{N}_-])legacy(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'техдолг',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:техдолг(?:а|е|ом|у)?|техническ(?:ий|ого|им|ом|ому)\s+долг(?:а|е|ом|у)?)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'tech debt',
    enPattern: /(?<![\p{L}\p{N}_-])tech(?:nical)?\s+debt(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'фичи',
    ruPattern: /(?<![\p{L}\p{N}_-])фич(?:а|и|ей|у|ами|ах)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'features',
    enPattern: /(?<![\p{L}\p{N}_-])features?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'таски',
    ruPattern: /(?<![\p{L}\p{N}_-])таск(?:а|и|ок|ов|ами|ах|у|е)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'багфиксинг',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:багфикс(?:инг(?:а|е|ом)?)?|баг(?:и|ов|ами|ах))(?![\p{L}\p{N}_-])/iu,
    enTerm: 'bugfix',
    enPattern: /(?<![\p{L}\p{N}_-])bug[\s-]?fix(?:ing|es)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'хотфиксы',
    ruPattern: /(?<![\p{L}\p{N}_-])хотфикс(?:а|ы|ов|ами|ах)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'hotfixes',
    enPattern: /(?<![\p{L}\p{N}_-])hotfix(?:es)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'дежурства',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:дежурств(?:о|а|е|ами|ах)?|он-?колл(?:а|е|ы)?)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'on-call',
    enPattern: /(?<![\p{L}\p{N}_-])on-?call(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'Код-ревью',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:код[\s-]+ревью|ревью(?:\s+кода)?)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'Code Review',
    enPattern: /(?<![\p{L}\p{N}_-])code[\s-]+reviews?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'дейлики',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:дейлик(?:и|ов|ах|ами)?|стендап(?:ы|ов|ах)?)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'standups',
    enPattern: /(?<![\p{L}\p{N}_-])(?:daily\s+standups?|standups?)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'soft_skills',
    ruTerm: 'созвоны',
    ruPattern: /(?<![\p{L}\p{N}_-])созвон(?:а|ы|ов|ами|ах)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'спринты',
    ruPattern: /(?<![\p{L}\p{N}_-])спринт(?:а|ы|ов|ами|ах|е|ом)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'sprints',
    enPattern: /(?<![\p{L}\p{N}_-])sprints?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'бэклог',
    ruPattern: /(?<![\p{L}\p{N}_-])б[эе]клог(?:а|е|ом|у)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'backlog',
    enPattern: /(?<![\p{L}\p{N}_-])backlog(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'тикеты',
    ruPattern: /(?<![\p{L}\p{N}_-])тикет(?:а|ы|ов|ами|ах|е|ом)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'tickets',
    enPattern: /(?<![\p{L}\p{N}_-])tickets?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'админка',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:админк(?:а|и|у|е|ой)|админ-?панел(?:ь|и|ью))(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'хайлоад',
    ruPattern: /(?<![\p{L}\p{N}_-])хайлоад(?:а|е|ом)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'high-load',
    enPattern: /(?<![\p{L}\p{N}_-])high-?load(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'бэк',
    ruPattern: /(?<![\p{L}\p{N}_-])бэк(?:а|е|ом)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'фронт',
    ruPattern: /(?<![\p{L}\p{N}_-])фронт(?:а|е|ом)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'technologies',
    ruTerm: 'микросервисы',
    ruPattern: /(?<![\p{L}\p{N}_-])микросервис(?:а|ы|ов|ами|ах|н[а-я]+)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'microservices',
    enPattern: /(?<![\p{L}\p{N}_-])microservices?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'монолит',
    ruPattern: /(?<![\p{L}\p{N}_-])монолит(?:а|е|ом|н[а-я]+)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'monolith',
    enPattern: /(?<![\p{L}\p{N}_-])monolith(?:ic)?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'соцсети',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:соцсет(?:и|ей|ям|ями|ях)|социальн(?:ые|ых|ым|ыми)\s+сет(?:и|ей|ям|ями|ях))(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'мессенджеры',
    ruPattern: /(?<![\p{L}\p{N}_-])мессенджер(?:а|ы|ов|ами|ах|е)?(?![\p{L}\p{N}_-])/iu,
  },

  // --- Metrics, KPIs & Analytics ATS terms ---
  {
    group: 'domain',
    ruTerm: 'метрики',
    ruPattern: /(?<![\p{L}\p{N}_-])метрик(?:а|и|у|ой|ам|ами|ах)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'metrics',
    enPattern: /(?<![\p{L}\p{N}_-])metrics?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'аналитика',
    ruPattern: /(?<![\p{L}\p{N}_-])аналитик(?:а|и|у|ой|е)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'analytics',
    enPattern: /(?<![\p{L}\p{N}_-])analytics(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'гипотезы',
    ruPattern: /(?<![\p{L}\p{N}_-])гипотез(?:а|ы|у|ой|ам|ами|ах)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'hypotheses',
    enPattern: /(?<![\p{L}\p{N}_-])hypothes(?:is|es)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'ключевые показатели',
    ruPattern: /(?<![\p{L}\p{N}_-])ключев(?:ые|ых|ым|ыми)\s+показател(?:и|ей|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'показатели',
    ruPattern: /(?<![\p{L}\p{N}_-])показател(?:ь|я|ю|ем|е|и|ей|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'technologies',
    ruTerm: 'дашборды',
    ruPattern: /(?<![\p{L}\p{N}_-])дашборд(?:а|ы|ов|ами|ах|е|ом)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'dashboards',
    enPattern: /(?<![\p{L}\p{N}_-])dashboards?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'отчёты',
    ruPattern: /(?<![\p{L}\p{N}_-])отч[её]т(?:а|ы|ов|ами|ах|е|ом|ност[ьи])?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'reporting',
    enPattern: /(?<![\p{L}\p{N}_-])reporting(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'конверсия',
    ruPattern: /(?<![\p{L}\p{N}_-])конверси(?:я|и|ю|ей|й)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'conversion',
    enPattern: /(?<![\p{L}\p{N}_-])conversion(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'воронка',
    ruPattern: /(?<![\p{L}\p{N}_-])воронк(?:а|и|у|ой|е|ам|ами|ах)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'funnel',
    enPattern: /(?<![\p{L}\p{N}_-])funnel(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'конкуренты',
    ruPattern: /(?<![\p{L}\p{N}_-])конкурент(?:а|ы|ов|ам|ами|ах)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'кампании',
    ruPattern: /(?<![\p{L}\p{N}_-])кампани(?:я|и|ю|ей|й|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
  },
  { group: 'domain', neutralTerm: 'KPI', neutralPattern: /(?<![\p{L}\p{N}_+#.])kpi(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'SLA', neutralPattern: /(?<![\p{L}\p{N}_+#.])sla(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'SLO', neutralPattern: /(?<![\p{L}\p{N}_+#.])slo(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'SLI', neutralPattern: /(?<![\p{L}\p{N}_+#.])sli(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'ROI', neutralPattern: /(?<![\p{L}\p{N}_+#.])roi(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'ROMI', neutralPattern: /(?<![\p{L}\p{N}_+#.])romi(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'LTV', neutralPattern: /(?<![\p{L}\p{N}_+#.])ltv(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'CPA', neutralPattern: /(?<![\p{L}\p{N}_+#.])cpa(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'CPL', neutralPattern: /(?<![\p{L}\p{N}_+#.])cpl(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'MTTR', neutralPattern: /(?<![\p{L}\p{N}_+#.])mttr(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'RPO', neutralPattern: /(?<![\p{L}\p{N}_+#.])rpo(?![\p{L}\p{N}_+#])/iu },
  { group: 'domain', neutralTerm: 'RTO', neutralPattern: /(?<![\p{L}\p{N}_+#.])rto(?![\p{L}\p{N}_+#])/iu },

  // --- Core standalone ATS working nouns ---
  // Note: general nouns ("поддержка", "анализ", "нагрузка", "безопасность", "оптимизация")
  // are intentionally NOT listed here as standalone terms — they are extracted ONLY together
  // with their object/qualifier via extractObjectBoundAtsKeywords().
  {
    group: 'tasks',
    ruTerm: 'мониторинг',
    ruPattern: /(?<![\p{L}\p{N}_-])мониторинг(?:а|е|ом|у)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'monitoring',
    enPattern: /(?<![\p{L}\p{N}_-])monitoring(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'архитектура',
    ruPattern: /(?<![\p{L}\p{N}_-])архитектур(?:а|ы|у|ой|е)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'architecture',
    enPattern: /(?<![\p{L}\p{N}_-])architecture(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'интеграция',
    ruPattern: /(?<![\p{L}\p{N}_-])интеграци(?:я|и|ю|ей|й|ям|ями|ях)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'integrations',
    enPattern: /(?<![\p{L}\p{N}_-])integrations?(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'производительность',
    ruPattern: /(?<![\p{L}\p{N}_-])производительност(?:ь|и|ью)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'performance',
    enPattern: /(?<![\p{L}\p{N}_-])performance(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'автоматизация',
    ruPattern: /(?<![\p{L}\p{N}_-])автоматизаци(?:я|и|ю|ей)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'automation',
    enPattern: /(?<![\p{L}\p{N}_-])automation(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'документация',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:документаци(?:я|и|ю|ей)|документирован(?:ие|ия|ием|ии))(?![\p{L}\p{N}_-])/iu,
    enTerm: 'documentation',
    enPattern: /(?<![\p{L}\p{N}_-])documentation(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'масштабирование',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:масштабирован(?:ие|ия|ием|ии)|масштабируемост(?:ь|и|ью))(?![\p{L}\p{N}_-])/iu,
    enTerm: 'scalability',
    enPattern: /(?<![\p{L}\p{N}_-])(?:scalability|scaling)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'domain',
    ruTerm: 'отказоустойчивость',
    ruPattern: /(?<![\p{L}\p{N}_-])отказоустойчивост(?:ь|и|ью)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'fault tolerance',
    enPattern: /(?<![\p{L}\p{N}_-])fault[\s-]+tolerance(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'тестирование',
    ruPattern: /(?<![\p{L}\p{N}_-])тестирован(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'testing',
    enPattern: /(?<![\p{L}\p{N}_-])testing(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'рефакторинг',
    ruPattern: /(?<![\p{L}\p{N}_-])рефакторинг(?:а|е|ом|у)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'refactoring',
    enPattern: /(?<![\p{L}\p{N}_-])refactoring(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'траблшутинг',
    ruPattern: /(?<![\p{L}\p{N}_-])траблшутинг(?:а|е|ом)?(?![\p{L}\p{N}_-])/iu,
    enTerm: 'troubleshooting',
    enPattern: /(?<![\p{L}\p{N}_-])troubleshooting(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'профилирование',
    ruPattern: /(?<![\p{L}\p{N}_-])профилирован(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'profiling',
    enPattern: /(?<![\p{L}\p{N}_-])profiling(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'сопровождение',
    ruPattern: /(?<![\p{L}\p{N}_-])сопровожден(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'внедрение',
    ruPattern: /(?<![\p{L}\p{N}_-])внедрен(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'проектирование',
    ruPattern: /(?<![\p{L}\p{N}_-])проектирован(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'tasks',
    ruTerm: 'администрирование',
    ruPattern: /(?<![\p{L}\p{N}_-])администрирован(?:ие|ия|ием|ии)(?![\p{L}\p{N}_-])/iu,
  },

  // --- Work conditions (explicitly separated into 'conditions' group) ---
  {
    group: 'conditions',
    ruTerm: 'удалённая работа',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:удаленн(?:ая|ой|ую|ый)\s+(?:работа|формат)|удаленно|удаленка)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'remote work',
    enPattern: /(?<![\p{L}\p{N}_-])(?:remote\s+work|fully\s+remote|work\s+from\s+home)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'conditions',
    ruTerm: 'гибкий график',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:гибк(?:ий|ого|ом)\s+график|свободн(?:ый|ого)\s+график)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'flexible hours',
    enPattern: /(?<![\p{L}\p{N}_-])flexible\s+(?:hours|schedule|working\s+hours)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'conditions',
    ruTerm: 'гибридный формат',
    ruPattern: /(?<![\p{L}\p{N}_-])гибридн(?:ый|ого|ом)\s+(?:формат|график)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'hybrid work',
    enPattern: /(?<![\p{L}\p{N}_-])hybrid\s+(?:work|format|model)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'conditions',
    ruTerm: 'безлимитный отпуск',
    ruPattern: /(?<![\p{L}\p{N}_-])безлимитн(?:ый|ого)\s+отпуск(?![\p{L}\p{N}_-])/iu,
    enTerm: 'unlimited holidays',
    enPattern: /(?<![\p{L}\p{N}_-])unlimited\s+(?:holidays?|pto|vacation)(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'conditions',
    ruTerm: 'work-life balance',
    ruPattern: /(?<![\p{L}\p{N}_-])(?:work[\s-]+life\s+balance|баланс\s+работы\s+и\s+жизни)(?![\p{L}\p{N}_-])/iu,
    enTerm: 'work-life balance',
    enPattern: /(?<![\p{L}\p{N}_-])work[\s-]+life\s+balance(?![\p{L}\p{N}_-])/iu,
  },
  {
    group: 'conditions',
    ruTerm: 'ДМС',
    ruPattern: /(?<![\p{L}\p{N}_-])дмс(?![\p{L}\p{N}_-])/iu,
  },
];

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
  if (/[A-ZА-ЯЁ]{2,}/.test(token) || /[a-z][A-Z]/.test(token) || /\d/.test(token)) {
    return token;
  }
  return token.toLowerCase();
}

function captureObjectAfterMatch(tail: string): string | null {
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
          origin: 'ats',
        });
      }
    }
  }

  for (const secRule of SECURITY_PREFIX_PATTERNS) {
    if (secRule.pattern.test(line)) {
      results.push({ term: secRule.term, group: 'domain', level, origin: 'ats' });
    }
  }

  for (const loadRule of LOAD_QUALIFIED_PATTERNS) {
    if (loadRule.pattern.test(line)) {
      results.push({ term: loadRule.term, group: loadRule.group, level, origin: 'ats' });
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
        origin: 'ats',
      });
    }
  }

  return results;
}

/**
 * Extracts everyday/conversational ATS keywords, standalone working nouns, conditions, and metrics
 * that explicitly appear in a vacancy description, respecting vacancy language and required vs plus sections.
 */
export function extractConversationalAtsKeywords(description: string): ExtractedKeyword[] {
  if (!description || !description.trim()) return [];

  const sanitized = stripEmailsAndUrls(normalizeDashes(description));
  // Normalize "ё"->"е" for condition checks while preserving original characters inside lines if needed
  const hasCyrillicText = /[а-яё]{3,}/iu.test(sanitized);

  const rawLines = sanitized
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  // Split any inline section headings (e.g. "Docker, CI/CD, Git.  Личностные качества:") into sequential segments
  const segments: string[] = [];
  for (const rawLine of rawLines) {
    const parts = rawLine.split(INLINE_SECTION_SPLIT_RE).map((s) => s.trim()).filter(Boolean);
    if (parts.length > 1) {
      segments.push(...parts);
    } else {
      segments.push(rawLine);
    }
  }

  let inPlusSection = false;
  const found = new Map<string, ExtractedKeyword>();

  const register = (item: ExtractedKeyword) => {
    const dedupKey = item.term.toLowerCase().replace(/ё/g, 'е');
    const existing = found.get(dedupKey);
    if (!existing) {
      found.set(dedupKey, { ...item, origin: 'ats' });
    } else if (existing.level === 'plus' && item.level === 'required') {
      existing.level = 'required';
    }
  };

  for (const seg of segments) {
    const lineForMatch = seg.replace(/ё/g, 'е');
    const isShortHeading = seg.length <= 75;
    if (isShortHeading && PLUS_SECTION_HEADER_RE.test(lineForMatch)) {
      inPlusSection = true;
    } else if (isShortHeading && REQUIRED_SECTION_HEADER_RE.test(lineForMatch)) {
      inPlusSection = false;
    }

    const lineLevel: RequirementLevel =
      inPlusSection || PLUS_INLINE_RE.test(lineForMatch) ? 'plus' : 'required';

    for (const rule of ATS_KEYWORD_RULES) {
      if (rule.neutralTerm && rule.neutralPattern) {
        if (rule.neutralPattern.test(lineForMatch)) {
          register({ term: rule.neutralTerm, group: rule.group, level: lineLevel, origin: 'ats' });
        }
        continue;
      }

      if (!hasCyrillicText) {
        // English-only vacancy: NEVER emit Russian terms
        if (rule.enTerm && rule.enPattern && rule.enPattern.test(lineForMatch)) {
          register({ term: rule.enTerm, group: rule.group, level: lineLevel, origin: 'ats' });
        }
        continue;
      }

      // Russian / mixed-language vacancy: prefer Russian rule when Russian word matched; fallback to English variant if written in English
      if (rule.ruTerm && rule.ruPattern && rule.ruPattern.test(lineForMatch)) {
        register({ term: rule.ruTerm, group: rule.group, level: lineLevel, origin: 'ats' });
      } else if (rule.enTerm && rule.enPattern && rule.enPattern.test(lineForMatch)) {
        register({ term: rule.enTerm, group: rule.group, level: lineLevel, origin: 'ats' });
      }
    }

    if (hasCyrillicText) {
      for (const boundItem of extractObjectBoundAtsKeywords(seg, lineLevel)) {
        register(boundItem);
      }
    }
  }

  return Array.from(found.values());
}

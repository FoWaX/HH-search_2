import { getRussianInflectionBase, normalizeDashes, normalizeText, stemRussianWord, stripEmailsAndUrls } from './matcher';
import type { ExtractedKeyword, KeywordGroup, RequirementLevel } from './types';

const PLUS_SECTION_HEADER_RE =
  /(?:будет\s+плюсом|будет\s+преимуществом|как\s+плюс|желательно|приветствуется|дополнительным\s+преимуществом|плюсом\s+будет|nice\s+to\s+have|would\s+be\s+a?\s*plus|preferred(?:\s+qualifications?)?|bonus\s+points?)/i;

const REQUIRED_SECTION_HEADER_RE =
  /(?:ключевые\s+обязанности|обязанности|обязательные\s+требования|требования|что\s+нужно\s+делать|чем\s+предстоит\s+заниматься|наши\s+ожидания|мы\s+жд[её]м|стек|задачи|личностные\s+качества|личные\s+качества|условия(?:\s+работы)?|мы\s+предлагаем|responsibilities|requirements|qualifications|what\s+you(?:'ll|\s+will)\s+do|about\s+the\s+role)/i;

const PLUS_INLINE_RE =
  /(?:будет\s+плюсом|будет\s+преимуществом|желательно|приветствуется|как\s+плюс|не\s+обязательно|опционально|\(\s*плюсом\s*\)|nice\s+to\s+have)/i;

const SECTION_SPLIT_MARKER_RE =
  /(?:^|\n|[.!?;]\s{1,}|\s{2,})((?:ключевые\s+обязанности|обязательные\s+требования|будет\s+плюсом|будет\s+преимуществом|дополнительным\s+преимуществом|плюсом\s+будет|личностные\s+качества|личные\s+качества|условия\s+работы|наши\s+ожидания|мы\s+предлагаем|чем\s+предстоит\s+заниматься|что\s+нужно\s+делать|обязанности|требования|условия|задачи|приветствуется|желательно|стек|responsibilities|requirements|qualifications|nice\s+to\s+have|preferred(?:\s+qualifications?)?|what\s+you(?:'ll|\s+will)\s+do)\s*:)/giu;

const GROUNDING_STOP_WORDS = new Set([
  'и', 'в', 'на', 'с', 'со', 'по', 'для', 'к', 'ко', 'о', 'об', 'от', 'до', 'из',
  'за', 'при', 'без', 'или', 'во', 'а', 'но', 'the', 'and', 'for', 'with', 'in',
  'on', 'of', 'to', 'a', 'an',
]);

// Bidirectional RU <-> EN equivalent clusters strictly for text grounding
// (never infer unrelated words like "функция" for "фича").
const GROUNDING_EQUIVALENT_CLUSTERS: ReadonlyArray<ReadonlyArray<string>> = [
  ['деплой', 'деплоя', 'деплоить', 'деплоймент', 'deploy', 'deployment', 'deployments', 'deployed', 'deploying'],
  ['логи', 'логов', 'логами', 'логах', 'логирование', 'логирования', 'логированием', 'лог', 'log', 'logs', 'logging'],
  ['мониторинг', 'мониторинга', 'мониторингом', 'мониторить', 'monitoring', 'monitor', 'monitors'],
  ['техдолг', 'техдолга', 'техдолгом', 'технический долг', 'технического долга', 'tech debt', 'technical debt'],
  ['фича', 'фичи', 'фичей', 'фич', 'feature', 'features'],
  ['багфиксинг', 'багфикс', 'баги', 'багов', 'багами', 'баг', 'bugfix', 'bugfixes', 'bugfixing', 'bug fixing', 'bugs'],
  ['хотфиксы', 'хотфикс', 'хотфиксов', 'hotfix', 'hotfixes'],
  ['тесты', 'тест', 'тестов', 'тестами', 'тестирование', 'тестирования', 'написание тестов', 'тестирование кода', 'test', 'tests', 'testing'],
  ['интеграция', 'интеграции', 'интеграций', 'интеграциям', 'integration', 'integrations', 'integrate'],
  ['метрики', 'метрика', 'метрик', 'метриками', 'metric', 'metrics'],
  ['аналитика', 'аналитики', 'аналитикой', 'analytics'],
  ['код-ревью', 'код ревью', 'ревью кода', 'ревью', 'проведение код-ревью', 'code review', 'code-review'],
  ['релиз', 'релизы', 'релизов', 'релизами', 'релизный', 'release', 'releases'],
  ['бэкап', 'бэкапы', 'бэкапов', 'бэкапирование', 'backup', 'backups'],
  ['прод', 'продакшн', 'продакшен', 'production', 'prod'],
  ['легаси', 'legacy'],
  ['дежурства', 'дежурство', 'дежурств', 'он-колл', 'on-call', 'oncall'],
  ['хайлоад', 'высокая нагрузка', 'высоких нагрузок', 'высокие нагрузки', 'highload', 'high-load', 'high load'],
  ['документация', 'документации', 'документирование', 'документирования', 'документировать', 'documentation', 'docs'],
  ['рефакторинг', 'рефакторинга', 'рефакторить', 'refactoring', 'refactor'],
  ['автоматизация', 'автоматизации', 'автоматизировать', 'automation', 'automate'],
  ['оптимизация', 'оптимизации', 'оптимизировать', 'optimization', 'optimize'],
  ['микросервисы', 'микросервисная архитектура', 'микросервисной архитектуры', 'microservices', 'microservice'],
  ['масштабирование', 'масштабирования', 'масштабируемость', 'scaling', 'scalability'],
  ['отказоустойчивость', 'отказоустойчивости', 'fault tolerance', 'high availability', 'resilience'],
  ['траблшутинг', 'troubleshooting'],
  ['дашборды', 'дашбордов', 'дашборд', 'dashboard', 'dashboards'],
  ['алерты', 'алертинг', 'alert', 'alerts', 'alerting'],
  ['бэклог', 'бэклога', 'backlog'],
  ['спринт', 'спринты', 'спринтов', 'sprint', 'sprints'],
  ['конверсия', 'conversion'],
  ['воронка', 'funnel'],
  ['гипотезы', 'гипотеза', 'гипотез', 'hypothesis', 'hypotheses'],
  ['удаленная работа', 'удаленно', 'удаленка', 'удаленный формат', 'remote', 'remote work', 'fully remote'],
  ['гибкий график', 'свободный график', 'flexible schedule', 'flexible hours', 'flexible working hours'],
  ['гибридный график', 'гибридный формат', 'гибрид', 'hybrid', 'hybrid work'],
  ['безлимитный отпуск', 'unlimited holidays', 'unlimited pto', 'unlimited vacation'],
  ['баланс работы и жизни', 'work-life balance', 'work life balance'],
  ['коммуникабельность', 'communication', 'communication skills'],
  ['командная работа', 'работа в команде', 'teamwork', 'team player'],
  ['аналитическое мышление', 'analytical thinking'],
  ['многозадачность', 'многозадачности', 'multitasking'],
];

const GROUNDING_EQUIVALENT_LOOKUP: Map<string, ReadonlyArray<string>> = (() => {
  const map = new Map<string, ReadonlyArray<string>>();
  for (const cluster of GROUNDING_EQUIVALENT_CLUSTERS) {
    const normalizedCluster = cluster.map((item) => normalizeText(item));
    for (const item of normalizedCluster) {
      map.set(item, normalizedCluster);
    }
  }
  return map;
})();

const WORK_CONDITION_EXACT_TERMS = new Set([
  'удаленная работа',
  'удаленно',
  'удаленка',
  'удаленный формат',
  'удаленный график',
  'remote',
  'remote work',
  'fully remote',
  'remote-first',
  'work from home',
  'гибкий график',
  'свободный график',
  'гибкое начало дня',
  'flexible schedule',
  'flexible hours',
  'flexible working hours',
  'гибридный формат',
  'гибридный график',
  'гибрид',
  'hybrid',
  'hybrid work',
  'hybrid format',
  'работа в офисе',
  'офис',
  'полный день',
  'полная занятость',
  'full-time',
  'part-time',
  'дмс',
  'оформление по тк',
  'оформление по тк рф',
  'белая зарплата',
  'соцпакет',
  'оплата обучения',
  'компенсация спорта',
  'техника для работы',
  'корпоративный ноутбук',
  'релокация',
  'unlimited holidays',
  'unlimited pto',
  'unlimited vacation',
  'безлимитный отпуск',
  'work-life balance',
  'work life balance',
  'баланс работы и жизни',
  'командировки',
  'переработки',
]);

const WORK_CONDITION_RE =
  /^(?:удаленн[а-я\s-]*работ[а-я]*|удаленн[оая]|удаленк[аиу]|remote(?:\s+work)?|fully\s+remote|hybrid(?:\s+work|\s+format)?|гибридн[а-я\s-]+(?:формат|график)|гибк(?:ий|ое)\s+(?:график|начало)|свободный\s+график|flexible\s+(?:hours|schedule|working\s+hours)|work[\s-]+life\s+balance|unlimited\s+(?:holidays?|pto|vacation)|безлимитный\s+отпуск|дмс(?:\s+со\s+стоматологией)?|оформление\s+по\s+тк(?:\s+рф)?|соцпакет|оплата\s+обучения|компенсация\s+[а-я\s]+|белая\s+зарплата|работа\s+в\s+офисе)$/iu;

export function isWorkConditionTerm(term: string): boolean {
  const norm = normalizeText(term);
  if (!norm) return false;
  if (WORK_CONDITION_EXACT_TERMS.has(norm)) return true;
  return WORK_CONDITION_RE.test(norm);
}

const CANONICAL_GROUP_OVERRIDES = new Map<string, KeywordGroup>([
  ['техдолг', 'tasks'],
  ['технический долг', 'tasks'],
  ['tech debt', 'tasks'],
  ['technical debt', 'tasks'],
  ['код-ревью', 'tasks'],
  ['код ревью', 'tasks'],
  ['code review', 'tasks'],
  ['рефакторинг', 'tasks'],
  ['тестирование', 'tasks'],
  ['написание тестов', 'tasks'],
  ['документация', 'tasks'],
  ['документирование', 'tasks'],
  ['мониторинг', 'tasks'],
  ['интеграция', 'tasks'],
  ['интеграции', 'tasks'],
  ['деплой', 'tasks'],
  ['релизы', 'tasks'],
  ['бэкапы', 'tasks'],
  ['миграции', 'tasks'],
  ['проектирование', 'tasks'],
  ['оптимизация', 'tasks'],
]);

export function resolveCanonicalKeywordGroup(term: string, suggestedGroup: KeywordGroup): KeywordGroup {
  if (isWorkConditionTerm(term)) {
    return 'conditions';
  }
  const norm = normalizeText(term);
  const override = CANONICAL_GROUP_OVERRIDES.get(norm);
  if (override) {
    return override;
  }
  return suggestedGroup;
}

export function hasCProgrammingContext(description: string): boolean {
  const clean = stripEmailsAndUrls(normalizeDashes(description));
  if (/(?:\bC\s*\/\s*C\+\+|\bC99\b|\bC11\b|\bC17\b|\bANSI\s+C\b|\bEmbedded\s+C\b|\bC\s+programming\b)/i.test(clean)) {
    return true;
  }
  if (/(?:язык[аеу]?\s+C|на\s+(?:чистом\s+)?C|знани[ея]\s+C|опыт\s+(?:работы\s+)?(?:с|на)\s+C)(?![+#A-Za-zА-ЯЁа-яё])/i.test(clean)) {
    return true;
  }
  // Programming tech list with standalone Latin uppercase C (e.g. "C, C++, Python" or "Python, Go, C")
  if (/(?:\bC,\s*(?:C\+\+|Go|Python|Rust|Linux|Assembly)\b|\b(?:C\+\+|Python|Rust|Go|Linux),\s*C\b(?![+#]))/.test(clean)) {
    return true;
  }
  return false;
}

export function hasUiDesignContext(description: string): boolean {
  const clean = stripEmailsAndUrls(normalizeDashes(description));
  if (
    /(?:\bui\s*\/\s*ux\b|\bux\s*\/\s*ui\b|\bui-[a-zа-яё]+|\bui\s+kit\b|\bui\s+дизайн|\bui\s+компонент|\bui\s+тест|\bweb\s+ui\b|\bmaterial\s+ui\b|\bchakra\s+ui\b|\bant\s+design|\bfigma\b|\bдизайн\s+интерфейс|\bпользовательск(?:ий|ого|их)\s+интерфейс)/iu.test(
      clean,
    )
  ) {
    return true;
  }
  // Case-sensitive standalone uppercase "UI" (must be uppercase UI, not accidental "ui" inside words/ids)
  if (/(?<![A-Za-z0-9_])UI(?![A-Za-z0-9_])/.test(clean)) {
    return true;
  }
  return false;
}

export function isShortAmbiguousTermAllowed(term: string, description: string): boolean {
  const norm = normalizeText(term);
  if (norm === 'c') {
    return hasCProgrammingContext(description);
  }
  if (norm === 'ui') {
    return hasUiDesignContext(description);
  }
  return true;
}

interface TextToken {
  raw: string;
  inflection: string;
  root: string;
  isCyrillic: boolean;
  index: number;
  length: number;
}

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function tokenizeNormalizedText(text: string): TextToken[] {
  const tokens: TextToken[] = [];
  const re = /[a-zа-я0-9+#._/-]+/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[0].replace(/^[.,;:!?()[\]«»"']+|[.,;:!?()[\]«»"']+$/g, '');
    if (!raw) continue;
    const leadingTrim = m[0].length - m[0].replace(/^[.,;:!?()[\]«»"']+/, '').length;
    const baseIndex = m.index + leadingTrim;

    if (raw.includes('-') && /^[a-zа-я]{2,}(?:-[a-zа-я]{2,})+$/i.test(raw)) {
      let offset = 0;
      for (const part of raw.split('-')) {
        if (part) {
          const isCyr = /^[а-я]+$/.test(part);
          tokens.push({
            raw: part,
            inflection: isCyr ? getRussianInflectionBase(part) : part,
            root: isCyr ? stemRussianWord(part) : part,
            isCyrillic: isCyr,
            index: baseIndex + offset,
            length: part.length,
          });
        }
        offset += part.length + 1;
      }
      continue;
    }

    const isCyr = /^[а-я]+$/.test(raw);
    tokens.push({
      raw,
      inflection: isCyr ? getRussianInflectionBase(raw) : raw,
      root: isCyr ? stemRussianWord(raw) : raw,
      isCyrillic: isCyr,
      index: baseIndex,
      length: raw.length,
    });
  }
  return tokens;
}

function englishSingularStem(word: string): string {
  if (word.length < 4 || !/^[a-z]+$/.test(word)) return word;
  if (word.endsWith('ies') && word.length > 5) return `${word.slice(0, -3)}y`;
  if (word.endsWith('ing') && word.length > 6) return word.slice(0, -3);
  if (word.endsWith('es') && word.length > 4) return word.slice(0, -2);
  if (word.endsWith('s') && !word.endsWith('ss') && word.length > 4) return word.slice(0, -1);
  return word;
}

function tokensMatchGrounded(termTok: TextToken, descTok: TextToken): boolean {
  if (termTok.raw === descTok.raw) return true;

  if (termTok.isCyrillic && descTok.isCyrillic) {
    if (termTok.inflection === descTok.inflection && termTok.inflection.length >= 3) {
      return true;
    }
    if (termTok.root === descTok.root && termTok.root.length >= 5 && termTok.raw.length >= 5) {
      return true;
    }
    // Check explicit EN/RU cluster for single token
    const eqs = GROUNDING_EQUIVALENT_LOOKUP.get(termTok.raw) ?? GROUNDING_EQUIVALENT_LOOKUP.get(termTok.inflection);
    if (eqs && (eqs.includes(descTok.raw) || eqs.includes(descTok.inflection))) {
      return true;
    }
    return false;
  }

  if (!termTok.isCyrillic && !descTok.isCyrillic) {
    // Exact Latin match or versioned Python -> Python3
    if (/^[a-z][a-z0-9._-]*[a-z]$/.test(termTok.raw) && termTok.raw.length >= 2) {
      const re = new RegExp(`^${escapeRegExp(termTok.raw)}\\d+(?:\\.\\d+)*$`, 'i');
      if (re.test(descTok.raw)) return true;
    }
    // Dot-prefixed tech (".net" -> "asp.net")
    if (termTok.raw.startsWith('.')) {
      const re = new RegExp(`(^|[^.])${escapeRegExp(termTok.raw)}$`, 'i');
      if (re.test(descTok.raw)) return true;
    }
    // Plural/gerund English noun stem for >= 4 char pure-letter words (metrics <-> metric, logs <-> log)
    if (termTok.raw.length >= 4 && descTok.raw.length >= 4) {
      if (englishSingularStem(termTok.raw) === englishSingularStem(descTok.raw)) {
        return true;
      }
    }
    return false;
  }

  // Cross-script equivalence (single token): e.g. deploy <-> деплой, logs <-> логи
  const eqs = GROUNDING_EQUIVALENT_LOOKUP.get(termTok.raw) ?? GROUNDING_EQUIVALENT_LOOKUP.get(termTok.inflection);
  if (eqs && (eqs.includes(descTok.raw) || eqs.includes(descTok.inflection))) {
    return true;
  }
  return false;
}

function findLiteralPhraseMatchIndices(
  candidate: string,
  normDesc: string,
  descTokens: TextToken[],
): Array<{ index: number; length: number }> {
  const normCand = normalizeText(candidate);
  if (!normCand) return [];

  const matches: Array<{ index: number; length: number }> = [];

  // Exact boundary regex for literal phrase (handles punctuation like .NET, C++, C#, CI/CD, 44-ФЗ, REST API)
  let pattern = escapeRegExp(normCand).replace(/\\ /g, '[\\s\\u00A0]+');
  if (/^[a-z][a-z0-9._-]*[a-z]$/.test(normCand) && normCand.length >= 2) {
    pattern = `${pattern}(?:\\d+(?:\\.\\d+)*)?`;
  }
  const leftBoundary = normCand.startsWith('.') ? '(?<![.])' : '(?<![\\p{L}\\p{N}_+#.])';
  const rightBoundary = '(?![\\p{L}\\p{N}_+#]|\\.[\\p{L}\\p{N}])';
  const boundaryRe = new RegExp(`${leftBoundary}${pattern}${rightBoundary}`, 'giu');

  let bm: RegExpExecArray | null;
  while ((bm = boundaryRe.exec(normDesc)) !== null) {
    matches.push({ index: bm.index, length: bm[0].length });
  }
  if (matches.length > 0) {
    return matches;
  }

  // Token-based stem & inflection match (respecting sentence/line boundaries for multi-word terms)
  const candTokens = tokenizeNormalizedText(normCand).filter((t) => !GROUNDING_STOP_WORDS.has(t.raw));
  if (candTokens.length === 0) return [];

  // Single short (< 3 chars) Latin/Cyrillic word MUST match strictly via boundary regex above
  if (candTokens.length === 1 && candTokens[0].raw.length < 3) {
    return [];
  }

  if (candTokens.length === 1) {
    const single = candTokens[0];
    for (const dTok of descTokens) {
      if (tokensMatchGrounded(single, dTok)) {
        matches.push({ index: dTok.index, length: dTok.length });
      }
    }
    return matches;
  }

  // Multi-word phrase: every content word must appear in order within tight window on same sentence/line
  for (let i = 0; i < descTokens.length; i += 1) {
    if (!tokensMatchGrounded(candTokens[0], descTokens[i])) continue;
    let lastIdx = i;
    let ok = true;
    for (let k = 1; k < candTokens.length; k += 1) {
      let foundNext = -1;
      const maxLook = Math.min(descTokens.length - 1, lastIdx + 4);
      for (let j = lastIdx + 1; j <= maxLook; j += 1) {
        const between = normDesc.slice(descTokens[lastIdx].index + descTokens[lastIdx].length, descTokens[j].index);
        if (/[.!?;:\n]/.test(between)) break;
        if (tokensMatchGrounded(candTokens[k], descTokens[j])) {
          foundNext = j;
          break;
        }
      }
      if (foundNext === -1) {
        ok = false;
        break;
      }
      lastIdx = foundNext;
    }
    if (ok) {
      const start = descTokens[i].index;
      const end = descTokens[lastIdx].index + descTokens[lastIdx].length;
      matches.push({ index: start, length: end - start });
      i = lastIdx;
    }
  }

  return matches;
}

function findGroundedOccurrences(
  term: string,
  description: string,
): Array<{ index: number; length: number }> {
  const sanitized = stripEmailsAndUrls(normalizeDashes(description));
  const normDesc = sanitized.toLowerCase().replace(/ё/g, 'е');
  const normTerm = normalizeText(term);
  if (!normDesc || !normTerm) return [];

  const descTokens = tokenizeNormalizedText(normDesc);
  const candidates = new Set<string>([normTerm]);

  const eqs = GROUNDING_EQUIVALENT_LOOKUP.get(normTerm);
  if (eqs) {
    for (const eq of eqs) candidates.add(eq);
  }
  // Hyphen <-> space candidate for compounds like "код-ревью" / "AI-агенты"
  if (/[\p{L}]-[\p{L}]/u.test(normTerm)) {
    candidates.add(normTerm.replace(/(?<=[\p{L}])-(?=[\p{L}])/gu, ' '));
  }

  const allMatches: Array<{ index: number; length: number }> = [];
  const seenSpans = new Set<string>();

  for (const cand of candidates) {
    for (const m of findLiteralPhraseMatchIndices(cand, normDesc, descTokens)) {
      const spanKey = `${m.index}:${m.length}`;
      if (!seenSpans.has(spanKey)) {
        seenSpans.add(spanKey);
        allMatches.push(m);
      }
    }
  }

  allMatches.sort((a, b) => a.index - b.index);
  return allMatches;
}

/**
 * Checks whether an AI-extracted keyword/phrase is truly grounded in the vacancy description,
 * accounting for Unicode dashes, Russian case/stem inflections, and EN<->RU equivalents.
 */
export function isTermGroundedInDescription(term: string, description: string): boolean {
  if (!term.trim() || !description.trim()) return false;
  if (!isShortAmbiguousTermAllowed(term, description)) return false;
  return findGroundedOccurrences(term, description).length > 0;
}

type SectionKind = 'required_heading' | 'plus_heading' | 'neutral';

interface SectionSpan {
  start: number;
  end: number;
  section: SectionKind;
  text: string;
}

function segmentDescriptionSections(normDesc: string): SectionSpan[] {
  const markers: Array<{ index: number; kind: SectionKind }> = [];
  SECTION_SPLIT_MARKER_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SECTION_SPLIT_MARKER_RE.exec(normDesc)) !== null) {
    const headerText = m[1];
    const headerStart = m.index + m[0].indexOf(headerText);
    const kind: SectionKind = PLUS_SECTION_HEADER_RE.test(headerText)
      ? 'plus_heading'
      : REQUIRED_SECTION_HEADER_RE.test(headerText)
        ? 'required_heading'
        : 'neutral';
    markers.push({ index: headerStart, kind });
  }

  if (markers.length === 0) {
    return [{ start: 0, end: normDesc.length, section: 'neutral', text: normDesc }];
  }

  const spans: SectionSpan[] = [];
  if (markers[0].index > 0) {
    spans.push({
      start: 0,
      end: markers[0].index,
      section: 'neutral',
      text: normDesc.slice(0, markers[0].index),
    });
  }

  for (let i = 0; i < markers.length; i += 1) {
    const start = markers[i].index;
    const end = i + 1 < markers.length ? markers[i + 1].index : normDesc.length;
    spans.push({
      start,
      end,
      section: markers[i].kind,
      text: normDesc.slice(start, end),
    });
  }
  return spans;
}

function isIndexInsideParens(text: string, targetIdx: number): boolean {
  let depth = 0;
  let lineStart = text.lastIndexOf('\n', targetIdx);
  if (lineStart < 0) lineStart = 0;
  for (let i = lineStart; i < targetIdx; i += 1) {
    if (text[i] === '(') depth += 1;
    else if (text[i] === ')') depth = Math.max(0, depth - 1);
  }
  return depth > 0;
}

function extractClauseContainingIndex(text: string, index: number, length: number): string {
  const prevBreak = Math.max(text.lastIndexOf('\n', index), text.lastIndexOf('.', index), text.lastIndexOf(';', index));
  let nextBreak = text.length;
  for (const sep of ['\n', '.', ';']) {
    const found = text.indexOf(sep, index + length);
    if (found !== -1 && found < nextBreak) nextBreak = found;
  }
  return text.slice(prevBreak + 1, nextBreak);
}

/**
 * Verifies required vs plus level strictly against vacancy section headers and context:
 * - If ALL mentions are under Responsibilities / Requirements without plus-headers, returns 'required'.
 * - Returns 'plus' ONLY when mentions sit under a plus-header ("будет плюсом / преимуществом / желательно / приветствуется")
 *   without a bare required mention in Duties/Requirements (or if inline plus applies specifically and model marked plus).
 */
export function verifyTermLevelInDescription(
  term: string,
  suggestedLevel: RequirementLevel,
  description: string,
): RequirementLevel {
  const sanitized = stripEmailsAndUrls(normalizeDashes(description));
  const normDesc = sanitized.toLowerCase().replace(/ё/g, 'е');
  const occurrences = findGroundedOccurrences(term, description);
  if (occurrences.length === 0) {
    return suggestedLevel;
  }

  const sections = segmentDescriptionSections(normDesc);

  let hasPlusHeadingOccurrence = false;
  let hasBareRequiredHeadingOccurrence = false;
  let hasAnyRequiredHeadingOccurrence = false;
  let hasInlinePlusOccurrence = false;
  let hasBareNeutralOccurrence = false;

  for (const occ of occurrences) {
    const span =
      sections.find((s) => occ.index >= s.start && occ.index < s.end) ??
      sections[sections.length - 1];
    const section = span?.section ?? 'neutral';
    const inParens = isIndexInsideParens(normDesc, occ.index);
    const clause = extractClauseContainingIndex(normDesc, occ.index, occ.length);
    const inlinePlus = PLUS_INLINE_RE.test(clause);

    if (inlinePlus) {
      hasInlinePlusOccurrence = true;
    }

    if (section === 'plus_heading') {
      hasPlusHeadingOccurrence = true;
    } else if (section === 'required_heading') {
      hasAnyRequiredHeadingOccurrence = true;
      if (!inParens && !inlinePlus) {
        hasBareRequiredHeadingOccurrence = true;
      }
    } else {
      if (!inParens && !inlinePlus) {
        hasBareNeutralOccurrence = true;
      }
    }
  }

  // Rule 3: If there are NO mentions in a plus-heading section:
  if (!hasPlusHeadingOccurrence) {
    // If there's a bare mention in Duties/Requirements (or neutral), ALWAYS required
    if (hasBareRequiredHeadingOccurrence || hasBareNeutralOccurrence) {
      return 'required';
    }
    // Even if in Responsibilities/Requirements with inline cue unless the cue directly targets this single clause:
    // If all mentions are in required_heading and there's NO plus_heading, prefer required unless inlinePlus specifically applies
    if (hasAnyRequiredHeadingOccurrence && !hasInlinePlusOccurrence) {
      return 'required';
    }
    if (hasInlinePlusOccurrence) {
      return suggestedLevel === 'plus' || !hasBareRequiredHeadingOccurrence ? 'plus' : 'required';
    }
    return 'required';
  }

  // There IS a mention in a plus_heading section:
  // If there is ALSO a bare mention in Duties/Requirements, required wins ("интеграции" / "Python").
  if (hasBareRequiredHeadingOccurrence) {
    return 'required';
  }

  // Otherwise (all mentions in plus_heading, e.g. Docker/CI/CD/Git; or plus_heading + parenthetical example like "(ERPNext и кастомные приложения)"), it's 'plus'!
  return 'plus';
}

function normalizeTermForConsolidation(term: string): { display: string; groupOverride?: KeywordGroup } | null {
  const norm = normalizeText(term);
  if (!norm) return null;

  // Collapse testing generic variations -> тестирование (preserving нагрузочное тестирование, A/B-тестирование, автотесты, unit-тесты)
  if (
    /^(?:тест|тесты|тестов|тестам|тестирование|тестирование кода|написание тестов|проведение тестов|написание и проведение тестов|test|tests|testing)$/i.test(
      norm,
    )
  ) {
    const isEn = /^[a-z\s-]+$/.test(norm);
    return { display: isEn ? 'testing' : 'тестирование', groupOverride: 'tasks' };
  }

  // Collapse log-gathering variations -> логи (preserving "анализ логов")
  if (
    /^(?:лог|логи|логов|логами|логирование|логирование ошибок|сбор логов|log|logs|logging)$/i.test(norm)
  ) {
    const isEn = /^[a-z\s-]+$/.test(norm);
    return { display: isEn ? 'logs' : 'логи', groupOverride: 'technologies' };
  }

  // Collapse documentation variations -> документация
  if (
    /^(?:документация|документирование|документирование кода|ведение документации|написание документации|техническая документация|поддержание актуальности технической документации|поддержание технической документации)$/i.test(
      norm,
    )
  ) {
    return { display: 'документация', groupOverride: 'tasks' };
  }

  // Collapse code review variations -> Код-ревью
  if (/^(?:код-ревью|код ревью|участие в код-ревью|проведение код-ревью|ревью кода|ревью|code review|code-review)$/i.test(norm)) {
    return { display: 'Код-ревью', groupOverride: 'tasks' };
  }

  return null;
}

function mergeOrigins(a?: ExtractedKeyword['origin'], b?: ExtractedKeyword['origin']): ExtractedKeyword['origin'] {
  if (!a) return b;
  if (!b) return a;
  if (a === b) return a;
  return 'both';
}

function splitCompositeAndPhrase(item: ExtractedKeyword): ExtractedKeyword[] {
  const norm = normalizeText(item.term);
  // Collapse or split "A и B" patterns such as "мониторинг и сбор логов", "мониторинг и логирование",
  // "тестирование и приёмка", etc. ONLY when it's a 2-part coordination matching known ATS/canonical concepts
  const andMatch = norm.match(/^(.+?)\s+и\s+(.+)$/);
  if (!andMatch) return [item];

  const left = andMatch[1].trim();
  const right = andMatch[2].trim();
  if (!left || !right) return [item];

  const leftNorm = normalizeTermForConsolidation(left);
  const rightNorm = normalizeTermForConsolidation(right);
  const knownSingleHeads = new Set([
    'мониторинг',
    'логи',
    'сбор логов',
    'логирование',
    'деплой',
    'релизы',
    'тестирование',
    'тесты',
    'документация',
    'документирование',
    'рефакторинг',
    'отладка',
    'приемка',
    'приёмка',
    'запуск',
    'сопровождение',
    'проектирование',
    'поддержка',
  ]);

  if (leftNorm || rightNorm || (knownSingleHeads.has(left) && knownSingleHeads.has(right))) {
    return [
      { ...item, term: leftNorm?.display ?? left, group: leftNorm?.groupOverride ?? item.group },
      { ...item, term: rightNorm?.display ?? right, group: rightNorm?.groupOverride ?? item.group },
    ];
  }

  return [item];
}

/**
 * Consolidates synonyms, generic task variants ("тесты"/"написание тестов"/"тестирование"),
 * composite "мониторинг и сбор логов", redundant subset phrases inside ONE vacancy,
 * and strictly enforces a single group per term inside one vacancy.
 */
export function consolidateVacancyKeywords(items: ExtractedKeyword[]): ExtractedKeyword[] {
  const expanded: ExtractedKeyword[] = [];
  for (const raw of items) {
    if (!raw || !raw.term.trim()) continue;
    for (const part of splitCompositeAndPhrase(raw)) {
      const normalized = normalizeTermForConsolidation(part.term);
      const term = normalized?.display ?? part.term.trim();
      const group = resolveCanonicalKeywordGroup(term, normalized?.groupOverride ?? part.group);
      expanded.push({
        term,
        group,
        level: part.level,
        origin: part.origin,
      });
    }
  }

  // Deduplicate strictly ignoring group (1 term -> 1 group per vacancy)
  const deduped = new Map<string, ExtractedKeyword>();
  for (const item of expanded) {
    const key = normalizeText(item.term)
      .replace(/(?<=[\p{L}])-(?=[\p{L}])/gu, ' ')
      .split(' ')
      .map((tok) => (/^[а-я]+$/.test(tok) && tok.length >= 4 ? getRussianInflectionBase(tok) : tok))
      .join(' ');
    if (!key) continue;

    const existing = deduped.get(key);
    if (!existing) {
      deduped.set(key, { ...item });
    } else {
      if (existing.level === 'plus' && item.level === 'required') {
        existing.level = 'required';
      }
      existing.origin = mergeOrigins(existing.origin, item.origin);
      // Canonical overrides win group
      const canonicalGroup = resolveCanonicalKeywordGroup(existing.term, existing.group);
      existing.group = canonicalGroup;
    }
  }

  // Remove shorter multi-word subset prefix phrase when a strictly more specific phrase exists in the same vacancy
  // e.g. "поддержка backend" vs "поддержка backend-компонентов" -> keep "поддержка backend-компонентов"
  const list = Array.from(deduped.values());
  const normalizedWordsList = list.map((it) =>
    normalizeText(it.term).replace(/(?<=[\p{L}])-(?=[\p{L}])/gu, ' '),
  );

  return list.filter((item, idx) => {
    const normSelf = normalizedWordsList[idx];
    const wordCount = normSelf.split(/\s+/).filter(Boolean).length;
    if (wordCount < 2) return true;
    // Keep "показатели" / "ключевые показатели" as distinct ATS phrases if needed, only fold >= 2-word prefixes
    for (let j = 0; j < list.length; j += 1) {
      if (j === idx) continue;
      const other = normalizedWordsList[j];
      if (other.length > normSelf.length && (other.startsWith(`${normSelf} `) || other.startsWith(`${normSelf}-`))) {
        // Merge required level & origin into the more specific item
        if (item.level === 'required' && list[j].level === 'plus') {
          list[j].level = 'required';
        }
        list[j].origin = mergeOrigins(list[j].origin, item.origin);
        return false;
      }
    }
    return true;
  });
}

/**
 * Full post-AI grounding & verification pipeline:
 * 1. Drops AI terms not grounded in vacancy description (plus C/UI without context)
 * 2. Verifies required vs plus levels against vacancy section headers
 * 3. Merges conversational ATS keywords and tracks provenance ('ai' | 'ats' | 'both')
 * 4. Consolidates intra-vacancy variants and enforces single group per term
 */
export function groundAndVerifyVacancyKeywords(params: {
  aiKeywords: ExtractedKeyword[];
  atsKeywords: ExtractedKeyword[];
  description: string;
}): {
  keywords: ExtractedKeyword[];
  droppedTerms: string[];
} {
  const droppedTerms: string[] = [];
  const groundedAi: ExtractedKeyword[] = [];

  for (const item of params.aiKeywords) {
    const cleanTerm = normalizeDashes(item.term || '').trim();
    if (!cleanTerm) continue;

    if (!isTermGroundedInDescription(cleanTerm, params.description)) {
      droppedTerms.push(cleanTerm);
      continue;
    }

    const verifiedLevel = verifyTermLevelInDescription(cleanTerm, item.level, params.description);
    const verifiedGroup = resolveCanonicalKeywordGroup(cleanTerm, item.group);

    groundedAi.push({
      term: cleanTerm,
      group: verifiedGroup,
      level: verifiedLevel,
      origin: 'ai',
    });
  }

  const taggedAts: ExtractedKeyword[] = [];
  for (const atsItem of params.atsKeywords) {
    const cleanTerm = normalizeDashes(atsItem.term || '').trim();
    if (!cleanTerm) continue;
    if (!isShortAmbiguousTermAllowed(cleanTerm, params.description)) continue;
    const verifiedLevel = verifyTermLevelInDescription(cleanTerm, atsItem.level, params.description);
    const verifiedGroup = resolveCanonicalKeywordGroup(cleanTerm, atsItem.group);
    taggedAts.push({
      term: cleanTerm,
      group: verifiedGroup,
      level: verifiedLevel,
      origin: 'ats',
    });
  }

  const consolidated = consolidateVacancyKeywords([...groundedAi, ...taggedAts]);
  return {
    keywords: consolidated,
    droppedTerms: Array.from(new Set(droppedTerms)),
  };
}

import type { HhAreaNode, KeywordGroup, RequirementLevel, SynonymGroup } from './types';

export const CURRENT_PROMPT_VERSION = 'v3-ru-atomic-ats-4groups';
export const MAX_DESCRIPTION_CHARS = 18000;
export const MAX_BATCH_ITEMS = 12;
export const MAX_BATCH_CHARS = 55000;

export const KEYWORD_GROUP_LABELS: Record<KeywordGroup, string> = {
  technologies: 'Технологии',
  tasks: 'Задачи',
  domain: 'Предметная область',
  soft_skills: 'Личные качества',
};

export const KEYWORD_GROUP_ORDER: KeywordGroup[] = [
  'technologies',
  'tasks',
  'domain',
  'soft_skills',
];

export const REQUIREMENT_LEVEL_LABELS: Record<RequirementLevel, string> = {
  required: 'Обязательно',
  plus: 'Будет плюсом',
};

export const HH_AREA_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '113', label: 'Россия (вся)' },
  { value: '1', label: 'Москва' },
  { value: '2', label: 'Санкт-Петербург' },
  { value: '3', label: 'Екатеринбург' },
  { value: '4', label: 'Новосибирск' },
  { value: '88', label: 'Казань' },
  { value: '66', label: 'Нижний Новгород' },
  { value: '53', label: 'Краснодар' },
  { value: '78', label: 'Самара' },
  { value: '76', label: 'Ростов-на-Дону' },
];

export const HH_REGION_PRESETS: Array<{ label: string; ids: string[] }> = [
  { label: 'Москва + СПб', ids: ['1', '2'] },
  { label: 'Миллионники РФ', ids: ['1', '2', '3', '4', '88', '66', '53', '78', '76'] },
  { label: 'Вся Россия', ids: ['113'] },
];

export const FALLBACK_HH_AREAS_TREE: HhAreaNode[] = [
  {
    id: '113',
    parentId: null,
    name: 'Россия',
    areas: [
      { id: '1', parentId: '113', name: 'Москва', areas: [] },
      { id: '2', parentId: '113', name: 'Санкт-Петербург', areas: [] },
      {
        id: '2019',
        parentId: '113',
        name: 'Московская область',
        areas: [
          { id: '2077', parentId: '2019', name: 'Химки', areas: [] },
          { id: '2041', parentId: '2019', name: 'Мытищи', areas: [] },
          { id: '2061', parentId: '2019', name: 'Подольск', areas: [] },
        ],
      },
      {
        id: '145',
        parentId: '113',
        name: 'Ленинградская область',
        areas: [{ id: '2476', parentId: '145', name: 'Гатчина', areas: [] }],
      },
      {
        id: '1624',
        parentId: '113',
        name: 'Республика Татарстан',
        areas: [
          { id: '88', parentId: '1624', name: 'Казань', areas: [] },
          { id: '1641', parentId: '1624', name: 'Набережные Челны', areas: [] },
        ],
      },
      {
        id: '1261',
        parentId: '113',
        name: 'Свердловская область',
        areas: [{ id: '3', parentId: '1261', name: 'Екатеринбург', areas: [] }],
      },
      {
        id: '1202',
        parentId: '113',
        name: 'Новосибирская область',
        areas: [{ id: '4', parentId: '1202', name: 'Новосибирск', areas: [] }],
      },
      {
        id: '1679',
        parentId: '113',
        name: 'Нижегородская область',
        areas: [{ id: '66', parentId: '1679', name: 'Нижний Новгород', areas: [] }],
      },
      {
        id: '1438',
        parentId: '113',
        name: 'Краснодарский край',
        areas: [
          { id: '53', parentId: '1438', name: 'Краснодар', areas: [] },
          { id: '237', parentId: '1438', name: 'Сочи', areas: [] },
        ],
      },
      {
        id: '1586',
        parentId: '113',
        name: 'Самарская область',
        areas: [{ id: '78', parentId: '1586', name: 'Самара', areas: [] }],
      },
      {
        id: '1530',
        parentId: '113',
        name: 'Ростовская область',
        areas: [{ id: '76', parentId: '1530', name: 'Ростов-на-Дону', areas: [] }],
      },
    ],
  },
  {
    id: '16',
    parentId: null,
    name: 'Беларусь',
    areas: [{ id: '1002', parentId: '16', name: 'Минск', areas: [] }],
  },
  {
    id: '40',
    parentId: null,
    name: 'Казахстан',
    areas: [
      { id: '160', parentId: '40', name: 'Алматы', areas: [] },
      { id: '159', parentId: '40', name: 'Астана', areas: [] },
    ],
  },
  {
    id: '28',
    parentId: null,
    name: 'Грузия',
    areas: [{ id: '2758', parentId: '28', name: 'Тбилиси', areas: [] }],
  },
  {
    id: '97',
    parentId: null,
    name: 'Узбекистан',
    areas: [{ id: '2759', parentId: '97', name: 'Ташкент', areas: [] }],
  },
];

export const HH_EXPERIENCE_OPTIONS: Array<{ value: string; label: string }> = [
  { value: '', label: 'Любой опыт' },
  { value: 'noExperience', label: 'Нет опыта' },
  { value: 'between1And3', label: 'От 1 года до 3 лет' },
  { value: 'between3And6', label: 'От 3 до 6 лет' },
  { value: 'moreThan6', label: 'Более 6 лет' },
];

export const DEFAULT_STOP_WORDS: string[] = [
  'опыт работы',
  'высшее образование',
  'желание развиваться',
  'грамотная речь',
  'уверенный пользователь пк',
  'работа в офисе',
  'удаленная работа',
  'гибридный формат',
];

export const DEFAULT_SYNONYM_GROUPS: SynonymGroup[] = [
  {
    id: 'syn-js',
    canonical: 'JavaScript',
    aliases: ['JS', 'ECMAScript', 'ES6', 'ES6+'],
  },
  {
    id: 'syn-ts',
    canonical: 'TypeScript',
    aliases: ['TS'],
  },
  {
    id: 'syn-react',
    canonical: 'React',
    aliases: ['React.js', 'ReactJS'],
  },
  {
    id: 'syn-node',
    canonical: 'Node.js',
    aliases: ['NodeJS', 'Node'],
  },
  {
    id: 'syn-postgres',
    canonical: 'PostgreSQL',
    aliases: ['Postgres', 'Постгрес', 'Postgre'],
  },
  {
    id: 'syn-k8s',
    canonical: 'Kubernetes',
    aliases: ['K8s', 'Кубернетес'],
  },
  {
    id: 'syn-rest',
    canonical: 'REST API',
    aliases: ['REST', 'RESTful API', 'RESTful'],
  },
  {
    id: 'syn-cicd',
    canonical: 'CI/CD',
    aliases: ['CICD', 'CI / CD'],
  },
  {
    id: 'syn-vue',
    canonical: 'Vue.js',
    aliases: ['Vue', 'VueJS', 'Vue 3'],
  },
  {
    id: 'syn-next',
    canonical: 'Next.js',
    aliases: ['NextJS', 'Next'],
  },
  {
    id: 'syn-nest',
    canonical: 'Nest.js',
    aliases: ['NestJS', 'Nest'],
  },
  {
    id: 'syn-express',
    canonical: 'Express.js',
    aliases: ['ExpressJS'],
  },
  {
    id: 'syn-nuxt',
    canonical: 'Nuxt.js',
    aliases: ['NuxtJS'],
  },
  {
    id: 'syn-golang',
    canonical: 'Go',
    aliases: ['Golang'],
  },
  {
    id: 'syn-code-review',
    canonical: 'Код-ревью',
    aliases: ['Code Review', 'Code-Review', 'проведение код-ревью', 'ревью кода', 'код ревью', 'ревью'],
  },
];

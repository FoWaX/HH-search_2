import type { KeywordGroup, RequirementLevel, SynonymGroup } from './types';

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
    id: 'syn-golang',
    canonical: 'Go',
    aliases: ['Golang'],
  },
  {
    id: 'syn-code-review',
    canonical: 'Код-ревью',
    aliases: ['Code Review', 'проведение код-ревью', 'ревью кода'],
  },
];

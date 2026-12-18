export type KeywordGroup = 'technologies' | 'tasks' | 'domain' | 'soft_skills' | 'conditions';

export type KeywordOrigin = 'ai' | 'ats' | 'both';

export type RequirementLevel = 'required' | 'plus';

export type VacancySource = 'hh_search' | 'hh_url' | 'hh_similar' | 'manual' | 'demo';

export type AnalysisStatus = 'pending' | 'done' | 'failed';

export interface ExtractedKeyword {
  term: string;
  group: KeywordGroup;
  level: RequirementLevel;
  origin?: KeywordOrigin;
}

export interface Vacancy {
  id: string;
  hhId?: string;
  url?: string;
  title: string;
  company: string;
  area: string;
  experience: string;
  salary?: string;
  description: string;
  keySkills: string[];
  keySkillsStatus?: 'found' | 'empty_on_hh' | 'parse_unconfirmed';
  source: VacancySource;
  collectedAt: string;
  analysisStatus: AnalysisStatus;
  analysisError?: string;
  analyzedAt?: string;
  promptVersion?: string;
  descriptionTruncated?: boolean;
  truncatedFromChars?: number;
  extractedKeywords: ExtractedKeyword[];
  droppedHallucinatedCount?: number;
  droppedHallucinatedTerms?: string[];
  fromCache?: boolean;
  similarSourceId?: string;
  similarSourceTitle?: string;
  searchQuery?: string;
  searchExperience?: string;
  searchQueryLabel?: string;
  searchQueryIndex?: number;
}

export interface SynonymGroup {
  id: string;
  canonical: string;
  aliases: string[];
}

export type IncompleteReason =
  | 'captcha'
  | 'blocked'
  | 'rate_limit'
  | 'stopped_by_user'
  | 'network_error'
  | 'partial_urls'
  | 'ai_quota'
  | 'ai_location_blocked'
  | 'ai_error'
  | 'missing_api_key';

export interface RunNotice {
  id: string;
  kind: 'collection' | 'analysis';
  status: 'completed' | 'partial' | 'stopped' | 'error';
  reason?: IncompleteReason;
  message: string;
  completedCount: number;
  expectedCount: number;
  timestamp: string;
}

export type ResumeMatchStatus = 'present' | 'similar' | 'absent';

export type ResumeMatchOverride = 'present' | 'absent';

export interface ResumeMatchOverrideEntry {
  decision: ResumeMatchOverride;
  phrase: string;
}

export interface WorkspaceState {
  vacancies: Vacancy[];
  resumeText: string;
  stopWords: string[];
  synonymGroups: SynonymGroup[];
  resumeMatchOverrides?: Record<string, ResumeMatchOverrideEntry>;
  lastCollectionNotice: RunNotice | null;
  lastAnalysisNotice: RunNotice | null;
  corruptionWarning?: {
    backupFileName: string;
    message: string;
  } | null;
  updatedAt: string;
}

export type SearchQueryStatus = 'pending' | 'searching' | 'loading' | 'done' | 'error' | 'skipped';

export interface SearchQueryProgress {
  index: number;
  query: string;
  experience?: string;
  experienceLabel: string;
  label: string;
  status: SearchQueryStatus;
  foundCount: number;
  collectedCount: number;
  duplicatesSkipped: number;
  failedCount: number;
  error?: string;
}

export interface ActiveJobState {
  id: string;
  kind: 'collection' | 'analysis';
  status: 'running' | 'stopping' | 'completed' | 'partial' | 'stopped' | 'error';
  stage: string;
  completed: number;
  total: number;
  failed: number;
  fromCache: number;
  reason?: IncompleteReason;
  warningMessage?: string;
  queryProgress?: SearchQueryProgress[];
  startedAt: string;
  finishedAt?: string;
}

export interface AggregatedKeyword {
  key: string;
  term: string;
  group: KeywordGroup;
  groupBreakdown: Record<KeywordGroup, number>;
  requiredCount: number;
  plusCount: number;
  vacancyCount: number;
  vacancyShare: number;
  vacancyIds: string[];
  aliasesMatched: string[];
  origin?: KeywordOrigin;
  inResume: boolean;
  resumeStatus: ResumeMatchStatus;
  autoResumeStatus: ResumeMatchStatus;
  matchedByAlias?: string;
  resumeSnippet?: string;
  resumeMatchedText?: string;
  resumeOverride?: ResumeMatchOverride;
}

export interface AggregatedTag {
  key: string;
  tag: string;
  vacancyCount: number;
  vacancyShare: number;
  vacancyIds: string[];
  aliasesMatched: string[];
  inResume: boolean;
  resumeStatus: ResumeMatchStatus;
  autoResumeStatus: ResumeMatchStatus;
  matchedByAlias?: string;
  resumeSnippet?: string;
  resumeMatchedText?: string;
  resumeOverride?: ResumeMatchOverride;
}

export interface TitleStatRow {
  title: string;
  normalized: string;
  count: number;
  share: number;
  vacancyIds: string[];
}

export interface GradeStatRow {
  grade: string;
  count: number;
  share: number;
}

export interface TitlePatternRow {
  phrase: string;
  count: number;
  share: number;
}

export interface TitleStatistics {
  totalVacancies: number;
  exactTitles: TitleStatRow[];
  grades: GradeStatRow[];
  commonPatterns: TitlePatternRow[];
  recommendedHeadlines: string[];
}

export interface AnalyticsSummary {
  totalVacancies: number;
  analyzedVacancies: number;
  pendingVacancies: number;
  failedVacancies: number;
  vacanciesWithTags: number;
  totalDroppedHallucinated?: number;
  isIncomplete: boolean;
  textKeywords: AggregatedKeyword[];
  hhTags: AggregatedTag[];
  titleStats: TitleStatistics;
}

export interface HhAreaNode {
  id: string;
  parentId: string | null;
  name: string;
  areas: HhAreaNode[];
}

export interface HhSuggestion {
  text: string;
  kind: 'position' | 'query';
}

export interface CollectSearchQueryItem {
  id?: string;
  query: string;
  experience?: string;
  limit?: number;
  selectedHhIds?: string[];
}

export interface CollectRequestPayload {
  mode: 'search' | 'urls';
  query?: string;
  queries?: CollectSearchQueryItem[];
  area?: string;
  areas?: string[];
  experience?: string;
  limit?: number;
  urls?: string[];
  selectedHhIds?: string[];
  includeSimilar?: boolean;
  similarLimit?: number;
  similarPerVacancy?: number;
  replaceExisting?: boolean;
}

export interface ManualVacancyPayload {
  title: string;
  company?: string;
  area?: string;
  experience?: string;
  url?: string;
  description: string;
  keySkills: string[];
}

export type AiProvider = 'gemini' | 'groq';

export type AllowedGeminiModel =
  | 'gemini-4-hydrogen'
  | 'gemini-3.5-flash-lite'
  | 'openai/gpt-oss-120b'
  | 'qwen/qwen3.8-27b'
  | 'openai/gpt-oss-20b';

export type AllowedAiModel = AllowedGeminiModel;

export type GeminiModelHealth = 'unknown' | 'ok' | 'quota_exhausted' | 'rate_limited' | 'error';

export type GeminiQuotaScope = 'daily' | 'minute' | 'unknown';

export interface GeminiModelUsageState {
  model: AllowedGeminiModel;
  provider?: AiProvider;
  requestsToday: number;
  tokensToday: number;
  requestsLastMinute: number;
  dailyLimit: number;
  remainingEstimate: number;
  lastStatus: GeminiModelHealth;
  quotaScope?: GeminiQuotaScope;
  lastCheckedAt?: string;
  lastError?: string;
}

export interface GeminiUsageSnapshot {
  usageDateUtc: string;
  models: Record<AllowedGeminiModel, GeminiModelUsageState>;
}

export interface AnalysisEstimate {
  model: AllowedGeminiModel;
  provider?: AiProvider;
  batchSize: number;
  totalTarget: number;
  cachedCount: number;
  uncachedCount: number;
  requiredRequests: number;
  estimatedInputTokens: number;
  remainingEstimate: number;
  dailyLimit: number;
  modelStatus: GeminiModelHealth;
  willExceedLimit: boolean;
  shortfallRequests: number;
  maxVacanciesWithinLimit: number;
}

export interface AnalyzeRequestPayload {
  onlyFailedOrPending?: boolean;
  vacancyIds?: string[];
  batchSize?: number;
  delayMs?: number;
  forceReanalyze?: boolean;
  model?: AllowedGeminiModel;
  maxRequests?: number;
}

export type ActivityLogLevel = 'info' | 'warn' | 'error';
export type ActivityLogSource = 'server' | 'client';
export type ActivityLogCategory =
  | 'ui'
  | 'hh'
  | 'gemini'
  | 'workspace'
  | 'export'
  | 'job'
  | 'system';

export interface ActivityLogEntry {
  id: string;
  ts: string;
  source: ActivityLogSource;
  level: ActivityLogLevel;
  category: ActivityLogCategory;
  action: string;
  message: string;
  details?: Record<string, unknown>;
}


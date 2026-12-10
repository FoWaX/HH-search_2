import type {
  ActiveJobState,
  AllowedGeminiModel,
  AnalysisEstimate,
  AnalyzeRequestPayload,
  CollectRequestPayload,
  GeminiModelHealth,
  GeminiQuotaScope,
  GeminiUsageSnapshot,
  ManualVacancyPayload,
  SynonymGroup,
  WorkspaceState,
} from '../shared/types';

export interface WorkspaceBootstrapResponse {
  workspace: WorkspaceState;
  activeJob: ActiveJobState | null;
  aiCacheCount: number;
  geminiConfigured: boolean;
  geminiModel: string;
  geminiUsage: GeminiUsageSnapshot;
}

export interface JobStatusResponse {
  activeJob: ActiveJobState | null;
  workspace: WorkspaceState;
  aiCacheCount: number;
  geminiUsage: GeminiUsageSnapshot;
}

export interface ProbeGeminiResponse {
  ok: boolean;
  model: AllowedGeminiModel;
  health: GeminiModelHealth;
  quotaScope?: GeminiQuotaScope;
  message: string;
  geminiUsage: GeminiUsageSnapshot;
}

async function handleJson<T>(res: Response): Promise<T> {
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = typeof (data as { error?: unknown }).error === 'string'
      ? (data as { error: string }).error
      : `Ошибка сервера (HTTP ${res.status})`;
    throw new Error(errMsg);
  }
  return data as T;
}

export async function fetchWorkspace(): Promise<WorkspaceBootstrapResponse> {
  const res = await fetch('/api/workspace');
  return handleJson<WorkspaceBootstrapResponse>(res);
}

export async function fetchJobStatus(): Promise<JobStatusResponse> {
  const res = await fetch('/api/jobs/status');
  return handleJson<JobStatusResponse>(res);
}

export async function stopActiveJob(): Promise<{ ok: boolean; activeJob: ActiveJobState | null }> {
  const res = await fetch('/api/jobs/stop', { method: 'POST' });
  return handleJson(res);
}

export async function startHhCollection(
  payload: CollectRequestPayload,
): Promise<{ ok: boolean; activeJob: ActiveJobState }> {
  const res = await fetch('/api/hh/collect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return handleJson(res);
}

export async function addManualVacancy(
  payload: ManualVacancyPayload,
): Promise<{ ok: boolean; workspace: WorkspaceState }> {
  const res = await fetch('/api/vacancies/manual', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return handleJson(res);
}

export async function deleteVacancy(id: string): Promise<{ ok: boolean; workspace: WorkspaceState }> {
  const res = await fetch(`/api/vacancies/${encodeURIComponent(id)}`, { method: 'DELETE' });
  return handleJson(res);
}

export async function clearAllVacancies(): Promise<{ ok: boolean; workspace: WorkspaceState }> {
  const res = await fetch('/api/vacancies/clear', { method: 'POST' });
  return handleJson(res);
}

export async function loadDemoDataset(): Promise<{ ok: boolean; workspace: WorkspaceState }> {
  const res = await fetch('/api/vacancies/demo', { method: 'POST' });
  return handleJson(res);
}

export async function saveWorkspaceSettings(payload: {
  resumeText?: string;
  stopWords?: string[];
  synonymGroups?: SynonymGroup[];
}): Promise<{ ok: boolean; workspace: WorkspaceState }> {
  const res = await fetch('/api/workspace/settings', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return handleJson(res);
}

export async function startAiAnalysis(
  payload: AnalyzeRequestPayload,
): Promise<{ ok: boolean; activeJob: ActiveJobState }> {
  const res = await fetch('/api/analyze/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return handleJson(res);
}

export async function fetchAnalysisEstimate(
  payload: AnalyzeRequestPayload,
): Promise<{ ok: boolean; estimate: AnalysisEstimate; geminiUsage: GeminiUsageSnapshot }> {
  const res = await fetch('/api/analyze/estimate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return handleJson(res);
}

export async function probeGeminiModelApi(model: AllowedGeminiModel): Promise<ProbeGeminiResponse> {
  const res = await fetch('/api/gemini/probe', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model }),
  });
  return handleJson(res);
}

export async function updateGeminiLimitsApi(
  limits: Partial<Record<AllowedGeminiModel, number>>,
): Promise<{ ok: boolean; geminiUsage: GeminiUsageSnapshot }> {
  const res = await fetch('/api/gemini/limits', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ limits }),
  });
  return handleJson(res);
}

export async function resetGeminiUsageApi(
  model?: AllowedGeminiModel,
): Promise<{ ok: boolean; geminiUsage: GeminiUsageSnapshot }> {
  const res = await fetch('/api/gemini/usage/reset', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(model ? { model } : {}),
  });
  return handleJson(res);
}

export async function clearAiCacheApi(): Promise<{ ok: boolean; aiCacheCount: number }> {
  const res = await fetch('/api/cache/clear', { method: 'POST' });
  return handleJson(res);
}

export function triggerFileDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

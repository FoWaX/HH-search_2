import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createEmptyWorkspace,
  getCurrentPacificDateString,
  getGeminiUsageSnapshot,
  loadWorkspace,
  recordGeminiCallOutcome,
  saveWorkspace,
} from './storage';

test('Item 9: loadWorkspace backs up corrupted workspace.json and reports backup filename in corruptionWarning', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-corrupt-ws-'));
  try {
    const wsPath = path.join(tempDir, 'workspace.json');
    const brokenContent = '{"vacancies": [{"id": "v1", "title": "Broken JSON...';
    fs.writeFileSync(wsPath, brokenContent, 'utf8');

    const ws = loadWorkspace(wsPath);

    assert.ok(ws.corruptionWarning, 'Expected corruptionWarning to be set');
    assert.match(ws.corruptionWarning.backupFileName, /^workspace\.corrupted-.*\.json$/);
    assert.equal(ws.corruptionWarning.message.includes(ws.corruptionWarning.backupFileName), true);

    const backupPath = path.join(tempDir, ws.corruptionWarning.backupFileName);
    assert.equal(fs.existsSync(backupPath), true, 'Expected corrupted backup file to exist');
    assert.equal(fs.readFileSync(backupPath, 'utf8'), brokenContent, 'Backup must preserve original corrupted content');

    // Reloading workspace afterwards should read clean JSON and preserve the warning until dismissed
    const reloaded = loadWorkspace(wsPath);
    assert.equal(reloaded.vacancies.length, 0);
    assert.equal(reloaded.corruptionWarning?.backupFileName, ws.corruptionWarning.backupFileName);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('Item 10: Gemini daily counter resets at midnight Pacific Time and counts failed requests', () => {
  // 2026-01-15T07:59:00Z is 2026-01-14 23:59 PST (America/Los_Angeles, UTC-8)
  // 2026-01-15T08:01:00Z is 2026-01-15 00:01 PST
  const beforePtMidnight = new Date('2026-01-15T07:59:00.000Z');
  const afterPtMidnight = new Date('2026-01-15T08:01:00.000Z');

  assert.equal(getCurrentPacificDateString(beforePtMidnight), '2026-01-14');
  assert.equal(getCurrentPacificDateString(afterPtMidnight), '2026-01-15');

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-usage-pt-'));
  try {
    const usagePath = path.join(tempDir, 'gemini-usage.json');

    // Record 1 ok request and 1 failed request before PT midnight
    recordGeminiCallOutcome({
      model: 'gemini-4-hydrogen',
      status: 'ok',
      tokensUsed: 500,
      consumeRequest: true,
      now: beforePtMidnight,
      usageFilePath: usagePath,
    });
    const afterFailed = recordGeminiCallOutcome({
      model: 'gemini-4-hydrogen',
      status: 'error',
      errorMessage: '503 UNAVAILABLE',
      consumeRequest: true,
      now: beforePtMidnight,
      usageFilePath: usagePath,
    });

    assert.equal(afterFailed.usageDateUtc, '2026-01-14');
    assert.equal(afterFailed.models['gemini-4-hydrogen'].requestsToday, 2);

    // 2 minutes later (past 00:00 PT) counter MUST reset to 0 automatically
    const nextDay = getGeminiUsageSnapshot(afterPtMidnight, usagePath);
    assert.equal(nextDay.usageDateUtc, '2026-01-15');
    assert.equal(nextDay.models['gemini-4-hydrogen'].requestsToday, 0);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('saveWorkspace and loadWorkspace persist phrase-bound resumeMatchOverrides and prune stale ones when resume changes', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-override-ws-'));
  try {
    const wsPath = path.join(tempDir, 'workspace.json');
    const ws = createEmptyWorkspace();
    ws.resumeText = 'Администрировал серверы Linux в проде и участвовал в проекте миграции.';
    ws.resumeMatchOverrides = {
      администрирование: {
        decision: 'present',
        phrase: 'Администрировал серверы Linux в проде',
      },
      проектирование: {
        decision: 'absent',
        phrase: 'участвовал в проекте миграции',
      },
    };

    const saved = saveWorkspace(ws, wsPath);
    assert.deepEqual(saved.resumeMatchOverrides, {
      администрирование: {
        decision: 'present',
        phrase: 'Администрировал серверы Linux в проде',
      },
      проектирование: {
        decision: 'absent',
        phrase: 'участвовал в проекте миграции',
      },
    });

    // Reload keeps both while phrases exist in resumeText
    const loaded1 = loadWorkspace(wsPath);
    assert.equal(Object.keys(loaded1.resumeMatchOverrides ?? {}).length, 2);

    // Updating resumeText to remove the first phrase prunes ONLY that stale override
    loaded1.resumeText = 'Участвовал в проекте миграции на Python и Docker.';
    const saved2 = saveWorkspace(loaded1, wsPath);
    assert.deepEqual(saved2.resumeMatchOverrides, {
      проектирование: {
        decision: 'absent',
        phrase: 'участвовал в проекте миграции',
      },
    });

    const loaded2 = loadWorkspace(wsPath);
    assert.equal(loaded2.resumeMatchOverrides?.['администрирование'], undefined);
    assert.equal(loaded2.resumeMatchOverrides?.['проектирование']?.decision, 'absent');
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

test('getGeminiUsageSnapshot initializes all 5 models (including Groq defaults) when upgrading from legacy 2-model usage file', () => {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vr-legacy-usage-'));
  try {
    const usagePath = path.join(tempDir, 'gemini-usage.json');
    const now = new Date('2026-01-15T12:00:00.000Z');
    const ptDate = getCurrentPacificDateString(now);

    fs.writeFileSync(
      usagePath,
      JSON.stringify({
        usageDateUtc: ptDate,
        models: {
          'gemini-4-hydrogen': {
            requestsToday: 4,
            tokensToday: 1200,
            dailyLimit: 20,
            recentRequestTimestamps: [],
            lastStatus: 'ok',
          },
          'gemini-3.5-flash-lite': {
            requestsToday: 1,
            tokensToday: 200,
            dailyLimit: 20,
            recentRequestTimestamps: [],
            lastStatus: 'ok',
          },
        },
      }),
      'utf8',
    );

    const snapshot = getGeminiUsageSnapshot(now, usagePath);
    assert.equal(snapshot.models['gemini-4-hydrogen'].requestsToday, 4);
    assert.equal(snapshot.models['gemini-4-hydrogen'].provider, 'gemini');
    assert.equal(snapshot.models['openai/gpt-oss-120b'].provider, 'groq');
    assert.equal(snapshot.models['openai/gpt-oss-120b'].dailyLimit, 100);
    assert.equal(snapshot.models['openai/gpt-oss-120b'].remainingEstimate, 100);
    assert.equal(snapshot.models['qwen/qwen3.8-27b'].provider, 'groq');
    assert.equal(snapshot.models['openai/gpt-oss-20b'].provider, 'groq');

    const afterGroqCall = recordGeminiCallOutcome({
      model: 'openai/gpt-oss-120b',
      status: 'ok',
      tokensUsed: 650,
      consumeRequest: true,
      now,
      usageFilePath: usagePath,
    });
    assert.equal(afterGroqCall.models['openai/gpt-oss-120b'].requestsToday, 1);
    assert.equal(afterGroqCall.models['openai/gpt-oss-120b'].tokensToday, 650);
    assert.equal(afterGroqCall.models['openai/gpt-oss-120b'].remainingEstimate, 99);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

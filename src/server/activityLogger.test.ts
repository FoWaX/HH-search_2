import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  appendActivityLog,
  clearActivityLogs,
  formatActivityLogsAsText,
  queryActivityLogs,
  redactSecrets,
  sanitizeLogDetails,
} from './activityLogger';

test('redactSecrets and sanitizeLogDetails strip API keys, bearer tokens, and oversized blobs', () => {
  const redacted = redactSecrets(
    'Failed calling https://api.example.com?key=AIzaSyAbCdEfGhIjKlMnOpQrStUvWxYz12345 with Bearer supersecrettoken123456',
  );
  assert.equal(redacted.includes('AIzaSy'), false);
  assert.equal(redacted.includes('supersecrettoken'), false);

  const details = sanitizeLogDetails({
    apiKey: 'secret-value',
    model: 'gemini-4-hydrogen',
    longText: 'x'.repeat(1000),
  }) as Record<string, unknown>;
  assert.equal(details.apiKey, '[REDACTED]');
  assert.equal(details.model, 'gemini-4-hydrogen');
  assert.equal(typeof details.longText, 'string');
  assert.equal((details.longText as string).length <= 600, true);
});

test('appendActivityLog, queryActivityLogs, formatActivityLogsAsText, and clearActivityLogs work end-to-end', () => {
  const tmpFile = path.join(os.tmpdir(), `vr-log-test-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
  try {
    appendActivityLog(
      {
        source: 'server',
        level: 'info',
        category: 'hh',
        action: 'hh.collect.start',
        message: 'Запуск поиска Python',
        details: { areas: ['1', '2'] },
      },
      tmpFile,
    );
    appendActivityLog(
      {
        source: 'server',
        level: 'error',
        category: 'gemini',
        action: 'gemini.batch.error',
        message: 'Ошибка 429 per minute',
        details: { httpStatus: 429, quotaScope: 'minute' },
      },
      tmpFile,
    );
    appendActivityLog(
      {
        source: 'client',
        level: 'info',
        category: 'ui',
        action: 'ui.section.change',
        message: 'Переход в раздел Таблица',
      },
      tmpFile,
    );

    const all = queryActivityLogs({}, tmpFile);
    assert.equal(all.total, 3);
    assert.equal(all.errorCount, 1);
    assert.equal(all.entries[0].action, 'ui.section.change'); // newest first

    const onlyErrors = queryActivityLogs({ level: 'error' }, tmpFile);
    assert.equal(onlyErrors.total, 1);
    assert.equal(onlyErrors.entries[0].action, 'gemini.batch.error');

    const bySearch = queryActivityLogs({ q: 'Python' }, tmpFile);
    assert.equal(bySearch.total, 1);
    assert.equal(bySearch.entries[0].action, 'hh.collect.start');

    const text = formatActivityLogsAsText(tmpFile);
    assert.equal(text.includes('gemini.batch.error'), true);
    assert.equal(text.includes('hh.collect.start'), true);

    clearActivityLogs(tmpFile);
    const afterClear = queryActivityLogs({}, tmpFile);
    assert.equal(afterClear.total, 1);
    assert.equal(afterClear.entries[0].action, 'logs.cleared');
  } finally {
    if (fs.existsSync(tmpFile)) fs.unlinkSync(tmpFile);
  }
});

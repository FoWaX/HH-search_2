import { useState, type FormEvent } from 'react';
import { Download, FileSpreadsheet, Plus, RotateCcw, Trash2 } from 'lucide-react';
import { DEFAULT_STOP_WORDS, DEFAULT_SYNONYM_GROUPS } from '../shared/constants';
import {
  buildExcelWorkbookBytes,
  buildMissingResumeCsv,
  buildTwoColumnCsv,
} from '../shared/exportUtils';
import type { AnalyticsSummary, RunNotice, SynonymGroup, Vacancy } from '../shared/types';
import { triggerFileDownload } from '../lib/api';

interface ExportAndDictionariesViewProps {
  analytics: AnalyticsSummary;
  vacancies: Vacancy[];
  stopWords: string[];
  synonymGroups: SynonymGroup[];
  lastCollectionNotice: RunNotice | null;
  lastAnalysisNotice: RunNotice | null;
  onSaveStopWords: (next: string[]) => Promise<void>;
  onSaveSynonyms: (next: SynonymGroup[]) => Promise<void>;
}

export function ExportAndDictionariesView({
  analytics,
  vacancies,
  stopWords,
  synonymGroups,
  lastCollectionNotice,
  lastAnalysisNotice,
  onSaveStopWords,
  onSaveSynonyms,
}: ExportAndDictionariesViewProps) {
  const [newStopWord, setNewStopWord] = useState('');
  const [newCanonical, setNewCanonical] = useState('');
  const [newAliases, setNewAliases] = useState('');
  const [exportStatus, setExportStatus] = useState<string | null>(null);

  function dateStamp(): string {
    return new Date().toISOString().slice(0, 10);
  }

  function handleExportXlsx() {
    const bytes = buildExcelWorkbookBytes({
      analytics,
      vacancies,
      stopWords,
      synonymGroups,
      lastCollectionNotice,
      lastAnalysisNotice,
    });
    const blob = new Blob([bytes.buffer as ArrayBuffer], {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    });
    triggerFileDownload(blob, `hh-analiz-${dateStamp()}.xlsx`);
    setExportStatus('Файл Excel (.xlsx) из 6 листов сформирован и передан на скачивание.');
  }

  function handleExportTwoColCsv() {
    const csv = buildTwoColumnCsv(analytics);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    triggerFileDownload(blob, `hh-dva-stolbtsa-${dateStamp()}.csv`);
    setExportStatus('CSV для русского Excel (UTF-8 BOM, разделитель «;») сформирован.');
  }

  function handleExportMissingCsv() {
    const csv = buildMissingResumeCsv(analytics);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    triggerFileDownload(blob, `hh-nedostayushie-navyki-${dateStamp()}.csv`);
    setExportStatus('CSV с недостающими навыками для русского Excel сформирован.');
  }

  async function handleAddStopWord(e: FormEvent) {
    e.preventDefault();
    const parts = newStopWord
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length === 0) return;
    const merged = Array.from(new Set([...stopWords, ...parts]));
    await onSaveStopWords(merged);
    setNewStopWord('');
  }

  async function handleRemoveStopWord(word: string) {
    await onSaveStopWords(stopWords.filter((w) => w !== word));
  }

  async function handleAddSynonymGroup(e: FormEvent) {
    e.preventDefault();
    const canonical = newCanonical.trim();
    const aliases = newAliases
      .split(/[,;\n]+/)
      .map((s) => s.trim())
      .filter((s) => s.length > 0 && s.toLowerCase() !== canonical.toLowerCase());
    if (!canonical || aliases.length === 0) return;

    const existing = synonymGroups.find(
      (g) => g.canonical.toLowerCase() === canonical.toLowerCase(),
    );
    let next: SynonymGroup[];
    if (existing) {
      next = synonymGroups.map((g) =>
        g.id === existing.id
          ? { ...g, aliases: Array.from(new Set([...g.aliases, ...aliases])) }
          : g,
      );
    } else {
      next = [
        { id: `syn-${Date.now()}`, canonical, aliases: Array.from(new Set(aliases)) },
        ...synonymGroups,
      ];
    }
    await onSaveSynonyms(next);
    setNewCanonical('');
    setNewAliases('');
  }

  async function handleDeleteSynonymGroup(id: string) {
    await onSaveSynonyms(synonymGroups.filter((g) => g.id !== id));
  }

  return (
    <div className="space-y-8">
      {/* Export Section */}
      <section className="rounded-lg border border-slate-200 bg-white p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h2 className="text-base font-semibold text-slate-900">
              Выгрузка в Excel и CSV для русского Excel
            </h2>
            <p className="mt-1 text-xs leading-relaxed text-slate-500 max-w-2xl">
              Все CSV-файлы сохраняются в кодировке UTF-8 с BOM и точкой с запятой («;») в качестве разделителя — русский Excel открывает кириллицу и столбцы корректно двойным кликом без мастера импорта. Каждое ключевое слово записывается строго в отдельную ячейку.
            </p>
          </div>
        </div>

        {exportStatus && (
          <p role="status" className="mt-4 rounded-md border border-emerald-200 bg-emerald-50 px-3.5 py-2 text-xs text-emerald-800">
            {exportStatus}
          </p>
        )}

        <div className="mt-5 grid grid-cols-1 gap-4 md:grid-cols-3">
          <div className="flex flex-col justify-between rounded-md border border-slate-200 p-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">Полный отчёт Excel (.xlsx)</h3>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                6 листов: «Два столбца», «Слова из описаний», «Теги hh.ru», «Названия должностей», «Вакансии» и «Отчёт и полнота».
              </p>
            </div>
            <button
              type="button"
              disabled={vacancies.length === 0}
              onClick={handleExportXlsx}
              className="mt-4 inline-flex items-center justify-center gap-2 rounded-md bg-blue-700 px-3.5 py-2 text-xs font-medium text-white hover:bg-blue-800 disabled:opacity-40 cursor-pointer"
            >
              <FileSpreadsheet className="h-4 w-4" />
              Скачать Excel (.xlsx)
            </button>
          </div>

          <div className="flex flex-col justify-between rounded-md border border-slate-200 p-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">CSV: Два столбца (текст + теги hh)</h3>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                Сравнительная таблица извлечённых слов и тегов hh.ru с частотами, долями и отметками наличия в резюме.
              </p>
            </div>
            <button
              type="button"
              disabled={vacancies.length === 0}
              onClick={handleExportTwoColCsv}
              className="mt-4 inline-flex items-center justify-center gap-2 rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              <Download className="h-4 w-4" />
              Скачать CSV (русский Excel)
            </button>
          </div>

          <div className="flex flex-col justify-between rounded-md border border-slate-200 p-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-900">CSV: Чего не хватает в резюме</h3>
              <p className="mt-1 text-xs leading-relaxed text-slate-500">
                Список отсутствующих в резюме навыков и фраз из описаний и тегов hh.ru для доработки резюме.
              </p>
            </div>
            <button
              type="button"
              disabled={vacancies.length === 0}
              onClick={handleExportMissingCsv}
              className="mt-4 inline-flex items-center justify-center gap-2 rounded-md border border-slate-300 bg-white px-3.5 py-2 text-xs font-medium text-slate-800 hover:bg-slate-50 disabled:opacity-40 cursor-pointer"
            >
              <Download className="h-4 w-4" />
              Скачать недостающие (.csv)
            </button>
          </div>
        </div>
      </section>

      {/* Dictionaries: Stop-Words & Synonyms */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-12 items-start">
        {/* Stop-words */}
        <section className="lg:col-span-5 rounded-lg border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Стоп-слова ({stopWords.length})
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Исключаются из обоих столбцов таблицы, сравнения с резюме и экспорта.
              </p>
            </div>
            <button
              type="button"
              onClick={() => onSaveStopWords([...DEFAULT_STOP_WORDS])}
              className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
              title="Вернуть стандартные стоп-слова"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Сброс
            </button>
          </div>

          <form onSubmit={handleAddStopWord} className="mt-4 flex gap-2">
            <input
              type="text"
              aria-label="Новое стоп-слово"
              value={newStopWord}
              onChange={(e) => setNewStopWord(e.target.value)}
              placeholder="Добавить стоп-слово (можно через запятую)…"
              className="flex-1 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              Добавить
            </button>
          </form>

          <ul className="mt-4 divide-y divide-slate-100 border-t border-slate-100 text-xs max-h-80 overflow-y-auto">
            {stopWords.length === 0 ? (
              <li className="py-4 text-slate-500">Список стоп-слов пуст.</li>
            ) : (
              stopWords.map((word) => (
                <li key={word} className="flex items-center justify-between py-2">
                  <span className="text-slate-800">{word}</span>
                  <button
                    type="button"
                    aria-label={`Удалить стоп-слово «${word}»`}
                    onClick={() => handleRemoveStopWord(word)}
                    className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-700 cursor-pointer"
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </li>
              ))
            )}
          </ul>
        </section>

        {/* Synonym Groups */}
        <section className="lg:col-span-7 rounded-lg border border-slate-200 bg-white p-5">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-semibold text-slate-900">
                Склейка синонимов ({synonymGroups.length})
              </h2>
              <p className="mt-0.5 text-xs text-slate-500">
                Объединяет варианты написания в один термин без двойного подсчёта в рамках одной вакансии.
              </p>
            </div>
            <button
              type="button"
              onClick={() =>
                onSaveSynonyms(DEFAULT_SYNONYM_GROUPS.map((g) => ({ ...g, aliases: [...g.aliases] })))
              }
              className="inline-flex items-center gap-1 text-xs text-slate-500 hover:text-slate-900 cursor-pointer"
              title="Вернуть стандартные группы синонимов"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              Сброс
            </button>
          </div>

          <form onSubmit={handleAddSynonymGroup} className="mt-4 grid grid-cols-1 gap-2 sm:grid-cols-12">
            <input
              type="text"
              aria-label="Основной термин"
              value={newCanonical}
              onChange={(e) => setNewCanonical(e.target.value)}
              placeholder="Основной: PostgreSQL"
              className="sm:col-span-4 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <input
              type="text"
              aria-label="Синонимы через запятую"
              value={newAliases}
              onChange={(e) => setNewAliases(e.target.value)}
              placeholder="Синонимы через запятую: Postgres, Постгрес"
              className="sm:col-span-6 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs text-slate-900 focus:border-blue-600 focus:outline-none"
            />
            <button
              type="submit"
              className="sm:col-span-2 inline-flex items-center justify-center gap-1 rounded-md bg-slate-900 px-3 py-1.5 text-xs font-medium text-white hover:bg-slate-800 whitespace-nowrap cursor-pointer"
            >
              <Plus className="h-3.5 w-3.5" />
              Склеить
            </button>
          </form>

          <ul className="mt-4 divide-y divide-slate-100 border-t border-slate-100 text-xs max-h-80 overflow-y-auto">
            {synonymGroups.map((group) => (
              <li key={group.id} className="flex items-start justify-between gap-3 py-2.5">
                <div className="min-w-0">
                  <span className="font-semibold text-slate-900">{group.canonical}</span>
                  <span className="mx-2 text-slate-400">←</span>
                  <span className="text-slate-600">{group.aliases.join(', ')}</span>
                </div>
                <button
                  type="button"
                  aria-label={`Удалить группу синонимов «${group.canonical}»`}
                  onClick={() => handleDeleteSynonymGroup(group.id)}
                  className="rounded p-1 text-slate-400 hover:bg-red-50 hover:text-red-700 shrink-0 cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      </div>
    </div>
  );
}

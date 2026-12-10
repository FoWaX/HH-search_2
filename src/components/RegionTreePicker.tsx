import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, MapPin, Search, X } from 'lucide-react';
import { FALLBACK_HH_AREAS_TREE, HH_REGION_PRESETS } from '../shared/constants';
import type { HhAreaNode } from '../shared/types';

interface RegionTreePickerProps {
  areasTree: HhAreaNode[];
  selectedIds: string[];
  loading?: boolean;
  onChange: (nextIds: string[]) => void;
}

interface FilteredTreeNode {
  node: HhAreaNode;
  children: FilteredTreeNode[];
  directMatch: boolean;
}

function buildNameMap(nodes: HhAreaNode[], map = new Map<string, string>()): Map<string, string> {
  for (const n of nodes) {
    map.set(n.id, n.name);
    if (n.areas.length > 0) {
      buildNameMap(n.areas, map);
    }
  }
  return map;
}

function filterTree(nodes: HhAreaNode[], queryLower: string): FilteredTreeNode[] {
  const out: FilteredTreeNode[] = [];
  for (const node of nodes) {
    const directMatch = node.name.toLowerCase().includes(queryLower);
    const filteredChildren = filterTree(node.areas, queryLower);
    if (directMatch || filteredChildren.length > 0) {
      out.push({
        node,
        // If parent matched directly and no child matched specifically, keep top children accessible
        children:
          directMatch && filteredChildren.length === 0
            ? node.areas.map((c) => ({
                node: c,
                children: c.areas.map((gc) => ({ node: gc, children: [], directMatch: false })),
                directMatch: false,
              }))
            : filteredChildren,
        directMatch,
      });
    }
  }
  return out;
}

export function RegionTreePicker({
  areasTree,
  selectedIds,
  loading = false,
  onChange,
}: RegionTreePickerProps) {
  const tree = areasTree.length > 0 ? areasTree : FALLBACK_HH_AREAS_TREE;
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({ '113': true });
  const containerRef = useRef<HTMLDivElement | null>(null);

  const nameById = useMemo(() => buildNameMap(tree), [tree]);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  useEffect(() => {
    if (!open) return;
    function handleClickOutside(e: MouseEvent) {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    }
    function handleKeyDown(e: KeyboardEvent) {
      if (e.key === 'Escape') setOpen(false);
    }
    document.addEventListener('mousedown', handleClickOutside);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleClickOutside);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [open]);

  const queryLower = search.trim().toLowerCase();
  const visibleTree = useMemo<FilteredTreeNode[]>(() => {
    if (!queryLower) {
      return tree.map((country) => ({
        node: country,
        directMatch: false,
        children: country.areas.map((region) => ({
          node: region,
          directMatch: false,
          children: region.areas.map((city) => ({
            node: city,
            directMatch: false,
            children: [],
          })),
        })),
      }));
    }
    return filterTree(tree, queryLower);
  }, [tree, queryLower]);

  function toggleId(id: string) {
    if (selectedSet.has(id)) {
      onChange(selectedIds.filter((item) => item !== id));
    } else {
      onChange([...selectedIds, id]);
    }
  }

  function toggleExpand(id: string) {
    setExpanded((prev) => ({ ...prev, [id]: !prev[id] }));
  }

  const summaryLabel = useMemo(() => {
    if (selectedIds.length === 0) return 'Все регионы (без фильтра)';
    const names = selectedIds.map((id) => nameById.get(id) || `#${id}`);
    if (names.length <= 2) return names.join(', ');
    return `${names.slice(0, 2).join(', ')} + ещё ${names.length - 2}`;
  }, [selectedIds, nameById]);

  function renderNode(entry: FilteredTreeNode, depth: number) {
    const { node, children } = entry;
    const hasChildren = children.length > 0;
    const isExpanded = queryLower.length > 0 ? true : Boolean(expanded[node.id]);
    const isChecked = selectedSet.has(node.id);

    // Limit huge country child list when not searching to keep scrolling super responsive
    const visibleChildren =
      hasChildren && isExpanded
        ? queryLower.length > 0
          ? children.slice(0, 80)
          : children
        : [];

    return (
      <div key={node.id}>
        <div
          className="flex items-center gap-1.5 rounded px-1.5 py-1 hover:bg-slate-100/80 text-xs"
          style={{ paddingLeft: `${depth * 16 + 6}px` }}
        >
          {hasChildren ? (
            <button
              type="button"
              aria-label={`${isExpanded ? 'Свернуть' : 'Развернуть'} «${node.name}»`}
              aria-expanded={isExpanded}
              onClick={() => toggleExpand(node.id)}
              className="rounded p-0.5 text-slate-400 hover:bg-slate-200/70 hover:text-slate-700 shrink-0 cursor-pointer"
            >
              {isExpanded ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            </button>
          ) : (
            <span className="w-4 shrink-0" aria-hidden="true" />
          )}

          <label className="flex flex-1 items-center gap-2 min-w-0 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={isChecked}
              onChange={() => toggleId(node.id)}
              className="h-3.5 w-3.5 rounded border-slate-300 text-blue-700 focus:ring-blue-600 shrink-0"
            />
            <span
              className={`truncate ${
                depth === 0
                  ? 'font-semibold text-slate-900'
                  : isChecked
                    ? 'font-medium text-blue-800'
                    : 'text-slate-700'
              }`}
            >
              {node.name}
            </span>
            {hasChildren && (
              <span className="font-mono text-[10px] tabular-nums text-slate-400 shrink-0">
                ({node.areas.length})
              </span>
            )}
          </label>
        </div>

        {visibleChildren.length > 0 && (
          <div>{visibleChildren.map((child) => renderNode(child, depth + 1))}</div>
        )}
      </div>
    );
  }

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Выбрать регионы, области и города"
        onClick={() => setOpen((v) => !v)}
        className="flex w-full items-center justify-between gap-2 rounded-md border border-slate-300 bg-white px-3 py-2 text-left text-sm text-slate-900 hover:border-slate-400 focus:border-blue-600 focus:outline-none cursor-pointer"
      >
        <span className="flex items-center gap-2 min-w-0">
          <MapPin className="h-3.5 w-3.5 shrink-0 text-slate-400" />
          <span className="truncate">{summaryLabel}</span>
        </span>
        <ChevronDown className={`h-4 w-4 shrink-0 text-slate-400 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>

      {open && (
        <div
          role="dialog"
          aria-label="Выбор стран, областей и городов hh.ru"
          className="absolute left-0 right-0 sm:right-auto sm:w-[400px] z-30 mt-1.5 rounded-lg border border-slate-200 bg-white shadow-lg"
        >
          {/* Search input */}
          <div className="border-b border-slate-200 p-2.5 space-y-2">
            <div className="relative">
              <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-slate-400" />
              <input
                type="text"
                autoFocus
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Поиск страны, области или города…"
                aria-label="Поиск региона, области или города"
                className="w-full rounded-md border border-slate-300 bg-white py-1.5 pl-8 pr-7 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-600 focus:outline-none"
              />
              {search && (
                <button
                  type="button"
                  aria-label="Очистить поиск региона"
                  onClick={() => setSearch('')}
                  className="absolute right-2 top-2 rounded p-0.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {/* Quick presets */}
            <div className="flex flex-wrap items-center gap-1.5">
              {HH_REGION_PRESETS.map((preset) => (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => onChange([...preset.ids])}
                  className="rounded border border-slate-200 bg-slate-50 px-2 py-0.5 text-[11px] font-medium text-slate-700 hover:border-blue-300 hover:bg-blue-50 hover:text-blue-800 cursor-pointer"
                >
                  {preset.label}
                </button>
              ))}
              {selectedIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => onChange([])}
                  className="rounded border border-slate-200 bg-white px-2 py-0.5 text-[11px] text-slate-500 hover:border-red-200 hover:text-red-700 cursor-pointer"
                >
                  Сбросить
                </button>
              )}
            </div>
          </div>

          {/* Selected tags strip */}
          {selectedIds.length > 0 && (
            <div className="flex flex-wrap gap-1 border-b border-slate-100 bg-slate-50/70 px-2.5 py-2 max-h-20 overflow-y-auto">
              {selectedIds.map((id) => (
                <span
                  key={id}
                  className="inline-flex items-center gap-1 rounded border border-blue-200 bg-blue-50 px-1.5 py-0.5 text-[11px] font-medium text-blue-800"
                >
                  <span>{nameById.get(id) || `#${id}`}</span>
                  <button
                    type="button"
                    aria-label={`Убрать регион ${nameById.get(id) || id}`}
                    onClick={() => toggleId(id)}
                    className="rounded hover:bg-blue-100 p-0.5 cursor-pointer"
                  >
                    <X className="h-2.5 w-2.5" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Checkbox hierarchy tree */}
          <div className="max-h-72 overflow-y-auto p-2">
            {loading && areasTree.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">Загружаем справочник регионов hh.ru…</p>
            ) : visibleTree.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">
                По запросу «{search}» регионы не найдены.
              </p>
            ) : (
              visibleTree.map((entry) => renderNode(entry, 0))
            )}
          </div>

          <div className="flex items-center justify-between border-t border-slate-100 px-3 py-2 text-[11px] text-slate-500">
            <span className="tabular-nums">Выбрано: {selectedIds.length}</span>
            <button
              type="button"
              onClick={() => setOpen(false)}
              className="rounded bg-slate-900 px-3 py-1 text-xs font-medium text-white hover:bg-slate-800 cursor-pointer"
            >
              Готово
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

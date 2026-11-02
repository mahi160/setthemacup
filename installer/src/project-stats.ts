import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const icons = new Map(Object.entries({
  typescript: '', javascript: '', python: '', rust: '', go: '', java: '',
  c: '', cpp: '', 'c++': '', csharp: '', 'c#': '', ruby: '', php: '',
  swift: '', kotlin: '', dart: '', scala: '', lua: '',
  bash: '', sh: '', shell: '', fish: '', zsh: '',
  json: '', markdown: '', yaml: '', html: '', css: '', sass: '',
  sql: '', toml: '', xml: '󰗀', vue: '', svelte: '', dockerfile: '', makefile: '',
}));

// onefetch reports these separately; show them with their base language's icon
const aliases = new Map([['tsx', 'typescript'], ['jsx', 'javascript']]);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('Invalid Onefetch count');
  }
  return value;
}

export function parseProjectStats(data: unknown): { lines: number; bytes: number; icons: string } {
  if (!record(data) || !Array.isArray(data.infoFields)) throw new Error('Invalid Onefetch response');
  let lines: number | undefined;
  let bytes: number | undefined;
  let languages: { language: string; percentage: number }[] | undefined;
  for (const field of data.infoFields) {
    if (!record(field)) throw new Error('Invalid Onefetch field');
    if ('LocInfo' in field) {
      if (!record(field.LocInfo)) throw new Error('Invalid Onefetch LoC');
      lines = count(field.LocInfo.linesOfCode);
    }
    if ('SizeInfo' in field) {
      if (!record(field.SizeInfo)) throw new Error('Invalid Onefetch size');
      bytes = count(field.SizeInfo.repoSize);
    }
    if ('LanguagesInfo' in field) {
      if (!record(field.LanguagesInfo) || !Array.isArray(field.LanguagesInfo.languagesWithPercentage)) {
        throw new Error('Invalid Onefetch languages');
      }
      languages = field.LanguagesInfo.languagesWithPercentage.map((entry: unknown) => {
        if (!record(entry) || typeof entry.language !== 'string' || !entry.language ||
            typeof entry.percentage !== 'number' || !Number.isFinite(entry.percentage) ||
            entry.percentage < 0 || entry.percentage > 100) throw new Error('Invalid Onefetch language');
        return { language: entry.language, percentage: entry.percentage };
      });
    }
  }
  if (lines === undefined || bytes === undefined || languages === undefined) {
    throw new Error('Missing Onefetch statistics');
  }
  // sum split languages (ts + tsx) under one name; ties rank alphabetically so output is stable
  const totals = new Map<string, number>();
  for (const { language, percentage } of languages) {
    const key = language.toLowerCase();
    const name = aliases.get(key) ?? key;
    totals.set(name, (totals.get(name) ?? 0) + percentage);
  }
  const ranked = [...totals].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => {
    return icons.get(name) ?? '󰅩';
  });
  return { lines, bytes, icons: [...new Set(ranked)].slice(0, 5).join(' ') || '—' };
}

function compact(value: number, base: number, suffixes: string[]): string {
  let unit = 0;
  while (value >= base && unit < suffixes.length - 1) {
    value /= base;
    unit++;
  }
  return `${unit === 0 ? value : Number(value.toFixed(1))}${suffixes[unit]}`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  try {
    const result = parseProjectStats(JSON.parse(readFileSync(0, 'utf8')));
    process.stdout.write(`${compact(result.bytes, 1024, ['B', 'K', 'M', 'G', 'T', 'P', 'E'])}\n${result.icons}\n${compact(result.lines, 1000, ['', 'k', 'm', 'b', 't'])}\n`);
  } catch {
    process.stdout.write('?\n—\n?\n');
  }
}

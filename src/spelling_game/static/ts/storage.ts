// Browser-local practice stats.
export function read(key: string, fallback: unknown): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null') ?? fallback;
  } catch {
    return fallback;
  }
}

export function stats(): { rounds: number; correct: number; total: number } {
  const stored = read('spelling.stats', {});
  const result = { rounds: 0, correct: 0, total: 0 };
  for (const key of ['rounds', 'correct', 'total'] as const) {
    const value = stored && typeof stored === 'object' && key in stored
      ? (stored as Record<string, unknown>)[key] : undefined;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) {
      result[key] = value;
    }
  }
  return result;
}

export function save(key: string, value: unknown): void {
  localStorage.setItem(key, JSON.stringify(value));
}

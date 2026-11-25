/**
 * File-backed TomTom daily budget for the Node route service.
 * Lives outside src/ so the Atlas graph stays free of Node builtins.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export function createFileBudgetStore(
  cacheDir = path.join(process.cwd(), '.gev-cache', 'tomtom'),
) {
  const budgetPath = path.join(cacheDir, 'budget.json');
  return {
    async load() {
      try {
        const parsed = JSON.parse(await readFile(budgetPath, 'utf8'));
        if (
          parsed &&
          typeof parsed.date === 'string' &&
          Number.isFinite(parsed.count)
        )
          return parsed;
      } catch {
        /* no budget file yet */
      }
      return null;
    },
    async save(state) {
      try {
        await mkdir(cacheDir, { recursive: true });
        await writeFile(budgetPath, JSON.stringify(state), 'utf8');
      } catch {
        /* directory may be read-only */
      }
    },
  };
}

/** CLI arguments and run labels for scripts/smoke.ts. Pure, so it is unit-tested. */

export const ORIGINS = ['mac', 'box'] as const;
export type Origin = (typeof ORIGINS)[number] | 'unset';

export interface SmokeArgs {
  date: string;
  /** Source ids to run; empty means all. */
  ids: string[];
}

/**
 * Accepts bare ids (`ao3 royalroad`), `--only ao3,royalroad` (repeatable, also `--only=…`)
 * and `--date YYYY-MM-DD`. Ids from both forms are merged and de-duplicated.
 */
export function parseArgs(argv: string[], today = new Date().toISOString().slice(0, 10)): SmokeArgs {
  let date = today;
  const ids: string[] = [];
  const addList = (flag: string, value: string | undefined) => {
    const parts = (value ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (parts.length === 0) {
      throw new Error(`${flag} needs a comma-separated list of source ids`);
    }
    ids.push(...parts);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--date') {
      date = argv[++i] ?? '';
    } else if (a.startsWith('--date=')) {
      date = a.slice('--date='.length);
    } else if (a === '--only') {
      const v = argv[i + 1];
      addList('--only', v !== undefined && !v.startsWith('--') ? argv[++i] : undefined);
    } else if (a.startsWith('--only=')) {
      addList('--only', a.slice('--only='.length));
    } else if (a.startsWith('--')) {
      throw new Error(`unknown flag ${a}`);
    } else {
      ids.push(a);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    throw new Error(`--date must be YYYY-MM-DD, got "${date}"`);
  }
  return { date, ids: [...new Set(ids)] };
}

/** SMOKE_ORIGIN labels where the run came from (bot checks depend on the IP). Unset is allowed. */
export function parseOrigin(value: string | undefined): Origin {
  if (value === undefined || value.trim() === '') {
    return 'unset';
  }
  const v = value.trim().toLowerCase();
  if ((ORIGINS as readonly string[]).includes(v)) {
    return v as Origin;
  }
  throw new Error(`SMOKE_ORIGIN must be one of ${ORIGINS.join('|')}, got "${value}"`);
}

/** Ids asked for that have no sources/<id>.json. */
export function unknownIds(ids: string[], available: string[]): string[] {
  const have = new Set(available);
  return ids.filter((id) => !have.has(id));
}

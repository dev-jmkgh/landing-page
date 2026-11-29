/**
 * Which admin pages this browser opens, for Home's "Frequently used" cards.
 *
 * A count and a last-visit time per page (`area:section`), in localStorage — a per-person
 * convenience, not a record: nothing is sent anywhere, a private window simply starts
 * empty, and Home falls back to a sensible set for the person's permissions.
 */

const USAGE_KEY = 'jmk.adminHome.usage';
/** Enough pages to rank; older, rarely used ones fall off. */
const MAX_ENTRIES = 40;

export type UsageEntry = { count: number; last: number };
export type Usage = Record<string, UsageEntry>;

export function readUsage(): Usage {
  try {
    const raw = window.localStorage.getItem(USAGE_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : {};
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const usage: Usage = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const entry = value as Partial<UsageEntry> | null;
      if (entry && typeof entry.count === 'number' && typeof entry.last === 'number') usage[key] = { count: entry.count, last: entry.last };
    }
    return usage;
  } catch {
    return {};
  }
}

/** One visit to a page. Called by the admin shell as the person moves around. */
export function recordVisit(area: string, section: string): void {
  if (!section) return;
  try {
    const usage = readUsage();
    const id = `${area}:${section}`;
    const entry = usage[id] ?? { count: 0, last: 0 };
    usage[id] = { count: entry.count + 1, last: Date.now() };
    const kept = Object.entries(usage)
      .sort((a, b) => b[1].count - a[1].count || b[1].last - a[1].last)
      .slice(0, MAX_ENTRIES);
    window.localStorage.setItem(USAGE_KEY, JSON.stringify(Object.fromEntries(kept)));
  } catch {
    // Private window or blocked storage: Home shows its defaults instead.
  }
}

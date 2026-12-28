import { activeMembers, db } from "./_lib.mts";

export const STATS_DAYS = 90;

export type CleanerStats = {
  name: string;
  recent_count: number;
  recent_percent: number;
  total_count: number;
  total_percent: number;
  last_cleaned_at: string | null;
};

export type CleaningStats = {
  days: number;
  recent_total: number;
  total: number;
  cleaners: CleanerStats[];
};

// Whole percentages that always add up to 100 (largest-remainder rounding).
export function wholePercents(counts: number[]): number[] {
  const total = counts.reduce((sum, n) => sum + n, 0);
  if (total === 0) return counts.map(() => 0);
  const exact = counts.map((n) => (n * 100) / total);
  const result = exact.map(Math.floor);
  const leftover = 100 - result.reduce((sum, n) => sum + n, 0);
  exact
    .map((value, index) => ({ index, remainder: value - Math.floor(value) }))
    .sort((a, b) => b.remainder - a.remainder)
    .slice(0, leftover)
    .forEach(({ index }) => { result[index] += 1; });
  return result;
}

// First names keep texts short; fall back to full names if two people share one.
function displayNames(names: string[]): Map<string, string> {
  const first = (name: string) => name.split(/\s+/)[0];
  return new Map(names.map((name) => {
    const shared = names.filter((other) => first(other).toLowerCase() === first(name).toLowerCase()).length > 1;
    return [name, shared ? name : first(name)];
  }));
}

export async function cleaningStats(now = new Date()): Promise<CleaningStats> {
  const since = new Date(now.getTime() - STATS_DAYS * 24 * 60 * 60 * 1000);
  // Button presses have been logged as both "button" and "Button Press", and
  // the earliest SMS confirmations as "user", before senders were identified.
  const rows = await db().sql`
    SELECT
      CASE
        WHEN LOWER(TRIM(confirmed_by)) IN (${"button"}, ${"button press"}) THEN ${"Button"}
        WHEN COALESCE(LOWER(TRIM(confirmed_by)), '') IN ('', ${"user"}) THEN ${"Unknown"}
        ELSE TRIM(confirmed_by)
      END AS name,
      COUNT(*) FILTER (WHERE cleaned_at >= ${since})::int AS recent_count,
      COUNT(*)::int AS total_count,
      MAX(cleaned_at) AS last_cleaned_at
    FROM cleaning_events
    GROUP BY 1
  ` as any[];

  const people = rows.map((row) => ({
    name: String(row.name),
    recent_count: Number(row.recent_count),
    total_count: Number(row.total_count),
    last_cleaned_at: row.last_cleaned_at ? new Date(row.last_cleaned_at).toISOString() : null
  }));
  // Members who have not cleaned yet still belong on the scoreboard.
  for (const member of await activeMembers()) {
    const name = member.name.trim();
    if (!people.some((person) => person.name === name)) {
      people.push({ name, recent_count: 0, total_count: 0, last_cleaned_at: null });
    }
  }
  people.sort((a, b) =>
    b.recent_count - a.recent_count || b.total_count - a.total_count || a.name.localeCompare(b.name));

  const labels = displayNames(people.map((person) => person.name));
  const recentPercents = wholePercents(people.map((person) => person.recent_count));
  const totalPercents = wholePercents(people.map((person) => person.total_count));

  return {
    days: STATS_DAYS,
    recent_total: people.reduce((sum, person) => sum + person.recent_count, 0),
    total: people.reduce((sum, person) => sum + person.total_count, 0),
    cleaners: people.map((person, i) => ({
      ...person,
      name: labels.get(person.name) ?? person.name,
      recent_percent: recentPercents[i],
      total_percent: totalPercents[i]
    }))
  };
}

// Text appended to the confirmation SMS. A stats problem must never stop the
// confirmation itself, so failures are logged and the stats are left out.
export async function statsSmsSuffix(): Promise<string> {
  try {
    const stats = await cleaningStats();
    const shares = stats.cleaners
      .filter((person) => person.recent_count > 0)
      .map((person) => `${person.name} ${person.recent_percent}%`);
    return shares.length ? ` Last ${stats.days} days: ${shares.join(", ")}.` : "";
  } catch (error) {
    console.error("stats: could not calculate cleaning stats for SMS", error);
    return "";
  }
}

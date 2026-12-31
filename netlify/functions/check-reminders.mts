import type { Config } from "@netlify/functions";
import { activeRecipients, db, PACIFIC_TZ, twilioClient, twilioNumber } from "./_lib.mts";

// v1.2.0 — Fixed Pacific household reminder times, chosen from the actual due time.
// The 48-hour due timestamp stays unchanged for the app and ESP32.
type LocalDate = { year: number; month: number; day: number };
type Slot = { at: Date; kind: "advance" | "cleaning" };

function pacificParts(date: Date): LocalDate & { hour: number; minute: number } {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_TZ, year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(date);
  const value = (type: string) => Number(parts.find(p => p.type === type)?.value ?? "0");
  return { year: value("year"), month: value("month"), day: value("day"), hour: value("hour"), minute: value("minute") };
}

function localDay(date: Date): LocalDate {
  const { year, month, day } = pacificParts(date);
  return { year, month, day };
}

function dayOffset(date: LocalDate, days: number): LocalDate {
  const d = new Date(Date.UTC(date.year, date.month - 1, date.day + days, 12));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function dayNumber(date: LocalDate): number {
  return Date.UTC(date.year, date.month - 1, date.day) / 86400000;
}

// Resolve wall-clock Pacific times, including both DST transitions.
function pacificInstant(day: LocalDate, hour: number, minute: number): Date {
  const expected = Date.UTC(day.year, day.month - 1, day.day, hour, minute);
  let timestamp = expected;
  for (let i = 0; i < 4; i++) {
    const p = pacificParts(new Date(timestamp));
    const represented = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    timestamp += expected - represented;
  }
  return new Date(timestamp);
}

export function currentSlot(now: Date, due: Date): Slot | null {
  const today = localDay(now);
  const offset = dayNumber(today) - dayNumber(localDay(due));
  const dueBeforeNoon = pacificParts(due).hour < 12;
  const possible: Slot[] = [];

  // One advance message: the night before a morning deadline, otherwise the same morning.
  if (dueBeforeNoon && offset === -1) {
    possible.push({ at: pacificInstant(today, 21, 0), kind: "advance" });
  }
  if (!dueBeforeNoon && offset === 0) {
    possible.push({ at: pacificInstant(today, 7, 45), kind: "advance" });
  }
  // Once the deadline has passed, and on each subsequent day until someone confirms cleaning.
  if (offset >= 0) {
    for (const [hour, minute] of [[7, 45], [8, 15], [9, 0], [18, 0], [19, 0], [20, 0]]) {
      const at = pacificInstant(today, hour, minute);
      if (at.getTime() >= due.getTime()) possible.push({ at, kind: "cleaning" });
    }
  }

  // The scheduled function runs every 15 minutes; never make up missed reminders.
  return possible.find(s => now.getTime() >= s.at.getTime() && now.getTime() < s.at.getTime() + 15 * 60000) ?? null;
}

export function reminderBody(slot: Slot, due: Date): string {
  if (slot.kind === "cleaning") {
    return "Cat box reminder: please clean the cat box. Reply DONE after it has been cleaned.";
  }
  const day = dayNumber(localDay(slot.at)) === dayNumber(localDay(due)) ? "today" : "tomorrow";
  const time = due.toLocaleTimeString("en-US", { timeZone: PACIFIC_TZ, hour: "numeric", minute: "2-digit" });
  return `Cat box reminder: cleaning is due ${day} at ${time} Pacific. Reply DONE after it has been cleaned.`;
}

export default async () => {
  const now = new Date();
  const database = db();
  const rows = await database.sql`
    SELECT last_cleaned_at, next_due_at, last_reminder_at
    FROM cat_box_state WHERE id = 1
  `;
  const state = rows[0] as {
    last_cleaned_at?: Date | string | null;
    next_due_at?: Date | string | null;
    last_reminder_at?: Date | string | null;
  } | undefined;
  if (!state?.last_cleaned_at || !state.next_due_at) return;

  const due = new Date(state.next_due_at);
  const slot = currentSlot(now, due);
  if (!slot) return;

  // Each slot is sent once. waiting_for_reply is deliberately not checked: a run
  // interrupted mid-send leaves it set, which must not silence later slots.
  if (state.last_reminder_at && new Date(state.last_reminder_at) >= slot.at) return;

  const people = await activeRecipients();
  if (people.length === 0) return;

  // Atomic claim prevents parallel scheduled executions from duplicating a slot.
  const claimed = await database.sql`
    UPDATE cat_box_state
    SET waiting_for_reply = TRUE, last_reminder_at = ${now}, updated_at = NOW()
    WHERE id = 1
      AND next_due_at = ${due}
      AND (last_reminder_at IS NULL OR last_reminder_at < ${slot.at})
    RETURNING id
  `;
  if (claimed.length === 0) return;

  try {
    const client = twilioClient();
    const from = twilioNumber();
    const body = reminderBody(slot, due);
    let failed = 0;
    for (const to of people) {
      // A cleaning confirmation arriving during delivery cancels remaining sends.
      const fresh = await database.sql`SELECT next_due_at FROM cat_box_state WHERE id = 1`;
      if (!fresh[0] || new Date(fresh[0].next_due_at as string).getTime() !== due.getTime()) break;
      try {
        const msg = await client.messages.create({ from, to, body });
        await database.sql`INSERT INTO reminder_events (sent_at, recipient, twilio_sid) VALUES (${now}, ${to}, ${msg.sid})`;
      } catch (err) {
        // One failed delivery must not stop the remaining household members.
        failed += 1;
        console.error("check-reminders: SMS failed for one recipient", err);
      }
    }
    if (failed > 0) throw new Error(`${failed} of ${people.length} reminder SMS deliveries failed`);
  } catch (err) {
    // Do not retry between fixed slots: a failed delivery must not cause bursts.
    console.error("check-reminders: scheduled SMS send failed", err);
    throw err;
  } finally {
    await database.sql`
      UPDATE cat_box_state SET waiting_for_reply = FALSE, updated_at = NOW()
      WHERE id = 1 AND next_due_at = ${due} AND last_reminder_at = ${now}
    `;
  }
};

export const config: Config = { schedule: "*/15 * * * *" };

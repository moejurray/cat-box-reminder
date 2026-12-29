import type { Config } from "@netlify/functions";
import { activeRecipients, db, PACIFIC_TZ, twilioClient, twilioNumber } from "./_lib.mts";

export function fountainSlot(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PACIFIC_TZ,
    year: "numeric", month: "2-digit", day: "2-digit", weekday: "short",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23"
  }).formatToParts(now);
  const value = (type: string) => parts.find(part => part.type === type)?.value;
  if (value("weekday") !== "Sat" || value("hour") !== "11" || Number(value("minute")) >= 15) return null;

  const year = value("year");
  const month = value("month");
  const day = value("day");
  const nextSaturday = new Date(Date.UTC(Number(year), Number(month) - 1, Number(day) + 7));
  return {
    date: [year, month, day].join("-"),
    changeFilter: nextSaturday.getUTCMonth() !== Number(month) - 1
  };
}

export default async () => {
  const slot = fountainSlot(new Date());
  if (!slot) return;

  const recipients = await activeRecipients();
  if (recipients.length === 0) return;

  const database = db();
  const client = twilioClient();
  const from = twilioNumber();
  const reminders = [
    { task: "clean", body: "Water fountain reminder: please clean the water fountain." }
  ];
  if (slot.changeFilter) {
    reminders.push({ task: "filter", body: "Water fountain reminder: please change the fountain filter." });
  }

  let failed = false;
  for (const { task, body } of reminders) {
    const claimed = await database.sql`
      INSERT INTO fountain_reminder_slots (task, local_date)
      VALUES (${task}, ${slot.date}::date)
      ON CONFLICT DO NOTHING
      RETURNING task
    `;
    if (claimed.length === 0) continue;

    // Attempt every recipient and both tasks even if a delivery fails.
    for (const to of recipients) {
      try {
        await client.messages.create({ from, to, body });
      } catch {
        failed = true;
      }
    }
  }
  if (failed) throw new Error("One or more fountain reminder SMS deliveries failed");
};

// 11 AM Pacific is 18:00 UTC in summer and 19:00 UTC in winter.
export const config: Config = { schedule: "0 18,19 * * 6" };

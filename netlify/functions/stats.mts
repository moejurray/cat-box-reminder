import type { Config } from "@netlify/functions";
import { json } from "./_lib.mts";
import { cleaningStats } from "./_stats.mts";

export default async () => json(await cleaningStats());

export const config: Config = { path: "/api/stats", method: "GET" };

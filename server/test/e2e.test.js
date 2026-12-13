// Test całości: paczka w formacie HC Webhook -> /ingest -> klient MCP -> narzędzia.
import { test, before, after } from "node:test";
import assert from "node:assert";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const SECRET = "test-secret-0123456789abcdef";
const PORT = 18787;
const BASE = `http://127.0.0.1:${PORT}`;
let proc, dir;

// daty lokalne w strefie Europe/Warsaw (+01:00 zimą)
const day = (n) => new Date(Date.now() - n * 86400000).toLocaleDateString("en-CA", { timeZone: "Europe/Warsaw" });
const at = (n, hhmm) => `${day(n)}T${hhmm}:00+01:00`;
const md = (id) => ({ data_origin: "com.sec.android.app.shealth", id, recording_method: "automatically_recorded" });

const payload = {
  timestamp: new Date().toISOString(),
  app_version: "2.4.0",
  timezone: "Europe/Warsaw",
  weight: [
    { kilograms: 122.7, time: at(5, "07:00"), metadata: md("w-old") },
    { kilograms: 122.2, time: at(0, "07:05"), metadata: md("w-new") },
  ],
  body_fat: [{ percentage: 38.4, time: at(0, "07:05"), metadata: md("bf1") }],
  basal_metabolic_rate: [{ watts: 105, time: at(0, "07:05"), metadata: md("bmr1") }],
  steps: [
    { count: 8000, start_time: at(1, "00:00"), end_time: at(0, "00:00") },
    { count: 5000, start_time: at(0, "00:00"), end_time: at(0, "12:00") },
    { count: 4029, start_time: at(0, "12:00"), end_time: at(0, "22:00") },
  ],
  distance: [{ meters: 6800, start_time: at(0, "00:00"), end_time: at(0, "22:00") }],
  active_calories: [{ calories: 420.4, start_time: at(0, "00:00"), end_time: at(0, "22:00") }],
  heart_rate: [
    { time: at(0, "08:00"), avg: 70, min: 60, max: 85, bpm: 70 },
    { time: at(0, "18:00"), avg: 90, min: 75, max: 131, bpm: 90 },
  ],
  resting_heart_rate: [{ bpm: 62, time: at(0, "06:00"), metadata: md("rhr1") }],
  exercise: [
    { type: "79", start_time: at(1, "17:00"), end_time: at(1, "17:45"), duration_seconds: 2700,
      distance_meters: 3900, steps: 5100, avg_heart_rate_bpm: 112, max_heart_rate_bpm: 131, metadata: md("ex1") },
    { type: "8", start_time: at(2, "17:00"), end_time: at(2, "18:00"), duration_seconds: 3600, metadata: md("ex2") },
  ],
  sleep: [{
    session_end_time: at(0, "06:30"), duration_seconds: 7.5 * 3600, metadata: md("sl1"),
    stages: [
      { stage: "4", start_time: at(1, "23:00"), end_time: at(0, "02:00"), duration_seconds: 3 * 3600 },
      { stage: "5", start_time: at(0, "02:00"), end_time: at(0, "03:30"), duration_seconds: 1.5 * 3600 },
      { stage: "6", start_time: at(0, "03:30"), end_time: at(0, "06:00"), duration_seconds: 2.5 * 3600 },
      { stage: "1", start_time: at(0, "06:00"), end_time: at(0, "06:30"), duration_seconds: 1800 },
    ],
  }],
  nutrition: [{ calories: 650, protein_grams: 40, carbs_grams: 60, fat_grams: 25, meal_type: "lunch", name: "Obiad",
    start_time: at(0, "13:00"), end_time: at(0, "13:00"), metadata: md("n1") }],
  hydration: [{ liters: 0.5, start_time: at(0, "10:00"), end_time: at(0, "10:00"), metadata: md("h1") }],
};

before(async () => {
  // lokalny symulator Cloudflare (workerd) z lokalną, pustą bazą D1
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "hb-"));
  proc = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--ip", "127.0.0.1", "--persist-to", dir, "--show-interactive-dev-session=false"], {
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
    stdio: "ignore",
    detached: true,
  });
  for (let i = 0; i < 600; i++) {
    try { if ((await fetch(`${BASE}/health`)).ok) return; } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("server did not start");
});
after(() => process.kill(-proc.pid, "SIGTERM"));

const post = (p, body, headers = {}) =>
  fetch(`${BASE}${p}`, { method: "POST", headers: { "Content-Type": "application/json; charset=utf-8", ...headers }, body: JSON.stringify(body) });

test("auth", async () => {
  assert.equal((await post("/ingest", payload, { Authorization: "Bearer nope" })).status, 401);
  assert.equal((await post("/ingest/wrong", payload)).status, 401);
  assert.equal((await post("/mcp/wrong", {})).status, 404);
});

test("HC Webhook payload -> MCP tools", async () => {
  assert.equal((await post("/ingest", payload, { Authorization: `Bearer ${SECRET}` })).status, 200);
  // ponowne wysłanie tych samych danych (token w URL) nie dubluje rekordów
  assert.equal((await post(`/ingest/${SECRET}`, payload)).status, 200);

  const client = new Client({ name: "t", version: "1" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${BASE}/mcp/${SECRET}`)));
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);

  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ["get_body_composition", "get_daily_activity", "get_health_overview", "get_nutrition", "get_raw_records", "get_sleep", "get_vitals", "get_workouts"]);

  const ov = await call("get_health_overview", { days: 7 });
  console.log("overview:", JSON.stringify(ov));
  assert.equal(ov.weight.latestKg, 122.2);
  assert.equal(ov.weight.changeKg, -0.5);
  assert.equal(ov.bodyFat.percent, 38.4);
  assert.equal(ov.workouts.count, 2);
  assert.deepEqual(ov.workouts.byType, { walking: 1, biking: 1 });
  assert.equal(ov.sleep.avgAsleepHours, 7);

  const act = await call("get_daily_activity", { from: day(0), to: day(0) });
  assert.equal(act.days.length, 1);
  assert.equal(act.days[0].steps, 9029);
  assert.equal(act.days[0].distanceKm, 6.8);
  assert.deepEqual(act.days[0].heartRate, { avg: 80, min: 60, max: 131 });
  assert.equal(act.days[0].restingHeartRate, 62);

  const sl = await call("get_sleep");
  assert.deepEqual(sl.sleep[0].stagesMin, { light: 180, deep: 90, rem: 150, awake: 30 });

  const bc = await call("get_body_composition");
  assert.equal(bc.basalMetabolicRate[0].kcalPerDay, 2168);

  const nu = await call("get_nutrition");
  assert.equal(nu.days[0].kcal, 650);
  assert.equal(nu.days[0].waterL, 0.5);

  // usunięcie rekordu w Health Connect
  await post("/ingest", { timestamp: "x", app_version: "2.4.0", timezone: "Europe/Warsaw", deleted: [{ type: "weight", id: "w-new" }] }, { Authorization: `Bearer ${SECRET}` });
  const ov2 = await call("get_health_overview", { days: 7 });
  assert.equal(ov2.weight.latestKg, 122.7);

  // narastające sumy dnia z kolejnych synchronizacji (ten sam start, coraz późniejszy koniec)
  const sync = (count, meters, kcal, hhmm) => post("/ingest", {
    timestamp: "x", app_version: "2.4.0", timezone: "Europe/Warsaw",
    steps: [{ count, start_time: at(3, "00:00"), end_time: at(3, hhmm) }],
    distance: [{ meters, start_time: at(3, "00:00"), end_time: at(3, hhmm) }],
    active_calories: [{ calories: kcal, start_time: at(3, "00:00"), end_time: at(3, hhmm) }],
  }, { Authorization: `Bearer ${SECRET}` });
  await sync(25, 41, 2, "09:19");
  await sync(1951, 2188, 150, "14:21");
  await sync(2425, 2239, 180, "17:24");
  let cum = await call("get_daily_activity", { from: day(3), to: day(3) });
  assert.equal(cum.days[0].steps, 2425);
  assert.equal(cum.days[0].distanceKm, 2.24);
  assert.equal(cum.days[0].activeKcal, 180);
  // po północy przychodzi pełna suma dnia (00:00 → 00:00 następnego dnia)
  await post("/ingest", { timestamp: "x", app_version: "2.4.0", timezone: "Europe/Warsaw",
    steps: [{ count: 8100, start_time: at(3, "00:00"), end_time: at(2, "00:00") }] }, { Authorization: `Bearer ${SECRET}` });
  cum = await call("get_daily_activity", { from: day(3), to: day(3) });
  assert.equal(cum.days[0].steps, 8100);
  // starsze zapisy z osobnymi kluczami (sprzed poprawki) też nie są sumowane
  const { latestPerStart } = await import("../src/tools.js");
  assert.deepEqual(latestPerStart([
    { count: 25, start_time: "2026-12-13T00:00:00+01:00", end_time: "2026-12-13T09:19:58+01:00" },
    { count: 2425, start_time: "2026-12-13T00:00:00+01:00", end_time: "2026-12-13T17:24:46+01:00" },
    { count: 2129, start_time: "2026-12-13T00:00:00+01:00", end_time: "2026-12-13T15:24:23+01:00" },
  ]).map((x) => x.count), [2425]);

  const raw = await call("get_raw_records", { type: "exercise" });
  assert.equal(raw.total, 2);
  await client.close();
});

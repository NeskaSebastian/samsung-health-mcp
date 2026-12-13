// Narzędzia MCP, które Claude widzi po podłączeniu konektora.
import { z } from "zod";
import { recordDate, recordTime } from "./store.js";

// Typy treningów Health Connect (ExerciseSessionRecord.EXERCISE_TYPE_*), HC Webhook wysyła liczbę.
const EXERCISE_TYPES = {
  0: "other_workout", 2: "badminton", 4: "baseball", 5: "basketball", 8: "biking",
  9: "biking_stationary", 10: "boot_camp", 11: "boxing", 13: "calisthenics", 14: "cricket",
  16: "dancing", 25: "elliptical", 26: "exercise_class", 27: "fencing", 28: "football_american",
  29: "football_australian", 31: "frisbee_disc", 32: "golf", 33: "guided_breathing",
  34: "gymnastics", 35: "handball", 36: "high_intensity_interval_training", 37: "hiking",
  38: "ice_hockey", 39: "ice_skating", 44: "martial_arts", 46: "paddling", 47: "paragliding",
  48: "pilates", 50: "racquetball", 51: "rock_climbing", 52: "roller_hockey", 53: "rowing",
  54: "rowing_machine", 55: "rugby", 56: "running", 57: "running_treadmill", 58: "sailing",
  59: "scuba_diving", 60: "skating", 61: "skiing", 62: "snowboarding", 63: "snowshoeing",
  64: "soccer", 65: "softball", 66: "squash", 68: "stair_climbing", 69: "stair_climbing_machine",
  70: "strength_training", 71: "stretching", 72: "surfing", 73: "swimming_open_water",
  74: "swimming_pool", 75: "table_tennis", 76: "tennis", 78: "volleyball", 79: "walking",
  80: "water_polo", 81: "weightlifting", 82: "wheelchair", 83: "yoga",
};

// Fazy snu Health Connect (SleepSessionRecord.STAGE_TYPE_*)
const SLEEP_STAGES = {
  0: "unknown", 1: "awake", 2: "sleeping", 3: "out_of_bed", 4: "light", 5: "deep", 6: "rem", 7: "awake_in_bed",
};

const exerciseName = (t) => EXERCISE_TYPES[t] ?? (/^\d+$/.test(String(t)) ? `type_${t}` : String(t).toLowerCase());
const stageName = (s) => SLEEP_STAGES[s] ?? String(s).toLowerCase().replace(/^stage_type_/, "");

const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Format YYYY-MM-DD").optional();
const rangeShape = {
  from: dateSchema.describe("Data początkowa YYYY-MM-DD (domyślnie 30 dni temu)"),
  to: dateSchema.describe("Data końcowa YYYY-MM-DD, włącznie (domyślnie dziś)"),
};

function today(tz) {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: tz || "UTC" }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function range(m, { from, to }, defaultDays) {
  const end = to ?? today(m.timezone);
  const start = from ?? new Date(Date.parse(`${end}T00:00:00Z`) - (defaultDays - 1) * 86400000).toISOString().slice(0, 10);
  return { from: start, to: end };
}

const round = (x, n = 1) => (x == null || !Number.isFinite(x) ? null : Math.round(x * 10 ** n) / 10 ** n);
const nums = (xs) => xs.filter((x) => typeof x === "number" && Number.isFinite(x));
const avg = (xs) => (nums(xs).length ? nums(xs).reduce((a, b) => a + b, 0) / nums(xs).length : null);
const sum = (xs) => nums(xs).reduce((a, b) => a + b, 0);

const out = (obj) => ({ content: [{ type: "text", text: JSON.stringify(obj) }] });
const meta = (m, r) => ({ range: r, lastSync: m.lastSync, timezone: m.timezone });

function groupByDate(records) {
  const m = new Map();
  for (const r of records) {
    const d = recordDate(r);
    if (!m.has(d)) m.set(d, []);
    m.get(d).push(r);
  }
  return m;
}

/** Z rekordów o tym samym początku przedziału zostawia ten z najpóźniejszym końcem.
 *  HC Webhook wysyła w ciągu dnia narastające sumy (00:00 → chwila synchronizacji); starsze
 *  zapisy w bazie mają osobne klucze, więc bez tego kroki z każdej synchronizacji by się sumowały.
 *  Rozłączne przedziały (np. godzinowe) mają różne początki i dalej się sumują. */
export function latestPerStart(records) {
  const best = new Map();
  for (const r of records) {
    const k = recordTime(r) ?? "";
    const cur = best.get(k);
    if (!cur || String(r.end_time ?? "") > String(cur.end_time ?? "")) best.set(k, r);
  }
  return [...best.values()];
}

// ---- przetwarzanie poszczególnych typów ----

async function dailyActivity(store, r) {
  const steps = groupByDate(latestPerStart(await store.list("steps", r.from, r.to)));
  const dist = groupByDate(latestPerStart(await store.list("distance", r.from, r.to)));
  const active = groupByDate(latestPerStart(await store.list("active_calories", r.from, r.to)));
  const total = groupByDate(latestPerStart(await store.list("total_calories", r.from, r.to)));
  const hr = groupByDate((await store.list("heart_rate", r.from, r.to)));
  const rhr = groupByDate((await store.list("resting_heart_rate", r.from, r.to)));
  const dates = [...new Set([...steps.keys(), ...dist.keys(), ...active.keys(), ...total.keys(), ...hr.keys()])].sort();
  return dates.map((d) => {
    const h = hr.get(d) ?? [];
    return {
      date: d,
      steps: steps.has(d) ? sum(steps.get(d).map((x) => x.count)) : null,
      distanceKm: dist.has(d) ? round(sum(dist.get(d).map((x) => x.meters)) / 1000, 2) : null,
      activeKcal: active.has(d) ? round(sum(active.get(d).map((x) => x.calories)), 0) : null,
      totalKcal: total.has(d) ? round(sum(total.get(d).map((x) => x.calories)), 0) : null,
      heartRate: h.length
        ? {
            avg: round(avg(h.map((x) => x.avg ?? x.bpm)), 0),
            min: Math.min(...nums(h.map((x) => x.min ?? x.bpm))),
            max: Math.max(...nums(h.map((x) => x.max ?? x.bpm))),
          }
        : null,
      restingHeartRate: rhr.has(d) ? round(avg(rhr.get(d).map((x) => x.bpm)), 0) : null,
    };
  });
}

async function workouts(store, r) {
  return (await store.list("exercise", r.from, r.to)).map((w) => ({
    date: recordDate(w),
    type: exerciseName(w.type),
    start: w.start_time,
    end: w.end_time,
    durationMin: round((w.duration_seconds ?? 0) / 60, 0),
    distanceKm: w.distance_meters != null ? round(w.distance_meters / 1000, 2) : undefined,
    steps: w.steps,
    avgHeartRate: w.avg_heart_rate_bpm,
    maxHeartRate: w.max_heart_rate_bpm,
    source: w.source,
  }));
}

async function sleepSessions(store, r) {
  return (await store.list("sleep", r.from, r.to)).map((s) => {
    const stagesMin = {};
    for (const st of s.stages ?? []) {
      const n = stageName(st.stage);
      stagesMin[n] = round((stagesMin[n] ?? 0) + (st.duration_seconds ?? 0) / 60, 0);
    }
    const asleepMin = ["light", "deep", "rem", "sleeping"].reduce((a, k) => a + (stagesMin[k] ?? 0), 0);
    return {
      date: recordDate(s),
      start: s.stages?.[0]?.start_time ?? null,
      end: s.session_end_time,
      inBedHours: round((s.duration_seconds ?? 0) / 3600, 2),
      asleepHours: asleepMin ? round(asleepMin / 60, 2) : null,
      stagesMin,
      source: s.source,
    };
  });
}

async function measurements(store, type, r, map) {
  return (await store.list(type, r.from, r.to)).map((x) => ({ time: recordTime(x), ...map(x) }));
}

async function dailyStat(store, type, r, valueOf) {
  return [...groupByDate((await store.list(type, r.from, r.to)))].map(([date, xs]) => ({
    date,
    avg: round(avg(xs.map((x) => x.avg ?? valueOf(x)))),
    min: round(Math.min(...nums(xs.map((x) => x.min ?? valueOf(x))))),
    max: round(Math.max(...nums(xs.map((x) => x.max ?? valueOf(x))))),
  }));
}

const wattsToKcalPerDay = (w) => round((w * 86400) / 4184, 0);

export function registerTools(server, store) {
  const ro = { readOnlyHint: true };

  server.registerTool(
    "get_health_overview",
    {
      title: "Podsumowanie zdrowia",
      description:
        "Podsumowanie danych z Samsung Health (przez Health Connect) za ostatnie N dni: aktualna waga i jej zmiana, " +
        "tkanka tłuszczowa, średnie kroki, treningi, sen, tętno spoczynkowe oraz czas ostatniej synchronizacji. Zacznij od tego narzędzia.",
      inputSchema: { days: z.number().int().min(1).max(365).optional().describe("Liczba dni (domyślnie 7)") },
      annotations: ro,
    },
    async ({ days = 7 }) => {
      const m = await store.meta();
      const r = range(m, {}, days);
      const weights = (await store.list("weight", "0000-01-01", r.to));
      const latest = weights.at(-1);
      const baseline = weights.filter((w) => recordDate(w) < r.from).at(-1) ?? weights.find((w) => recordDate(w) >= r.from);
      const act = (await dailyActivity(store, r));
      const wk = (await workouts(store, r));
      const sl = (await sleepSessions(store, r));
      const bf = (await store.latest("body_fat"));
      return out({
        ...meta(m, r),
        weight: latest
          ? {
              latestKg: round(latest.kilograms, 1),
              measuredAt: latest.time,
              changeKg: baseline && baseline !== latest ? round(latest.kilograms - baseline.kilograms, 1) : null,
            }
          : null,
        bodyFat: bf ? { percent: round(bf.percentage, 1), measuredAt: bf.time } : null,
        steps: {
          daysWithData: act.filter((d) => d.steps != null).length,
          avgPerDay: round(avg(act.map((d) => d.steps)), 0),
          total: sum(act.map((d) => d.steps)),
        },
        workouts: {
          count: wk.length,
          totalMin: sum(wk.map((w) => w.durationMin)),
          byType: wk.reduce((a, w) => ((a[w.type] = (a[w.type] ?? 0) + 1), a), {}),
        },
        sleep: { nights: sl.length, avgAsleepHours: round(avg(sl.map((s) => s.asleepHours ?? s.inBedHours)), 2) },
        restingHeartRateAvg: round(avg(act.map((d) => d.restingHeartRate)), 0),
        dataTypesStored: (await store.types()),
      });
    },
  );

  server.registerTool(
    "get_body_composition",
    {
      title: "Skład ciała",
      description:
        "Pomiary: waga (kg), tkanka tłuszczowa (%), beztłuszczowa masa ciała (kg), masa kości (kg), wzrost (m) " +
        "i podstawowa przemiana materii (kcal/dzień). Domyślnie ostatnie 90 dni.",
      inputSchema: rangeShape,
      annotations: ro,
    },
    async (args) => {
      const m = await store.meta();
      const r = range(m, args, 90);
      return out({
        ...meta(m, r),
        weightKg: (await measurements(store, "weight", r, (x) => ({ kg: round(x.kilograms, 2) }))),
        bodyFatPercent: (await measurements(store, "body_fat", r, (x) => ({ percent: round(x.percentage, 1) }))),
        leanBodyMassKg: (await measurements(store, "lean_body_mass", r, (x) => ({ kg: round(x.kilograms, 2) }))),
        boneMassKg: (await measurements(store, "bone_mass", r, (x) => ({ kg: round(x.kilograms, 2) }))),
        basalMetabolicRate: (await measurements(store, "basal_metabolic_rate", r, (x) => ({ kcalPerDay: wattsToKcalPerDay(x.watts) }))),
        heightM: (await store.latest("height"))?.meters ?? null,
      });
    },
  );

  server.registerTool(
    "get_daily_activity",
    {
      title: "Aktywność dzienna",
      description:
        "Dla każdego dnia: kroki, dystans (km), aktywne i całkowite kalorie, tętno (średnie/min/maks) i tętno spoczynkowe. Domyślnie 30 dni.",
      inputSchema: rangeShape,
      annotations: ro,
    },
    async (args) => {
      const m = await store.meta();
      const r = range(m, args, 30);
      return out({ ...meta(m, r), days: (await dailyActivity(store, r)) });
    },
  );

  server.registerTool(
    "get_workouts",
    {
      title: "Treningi",
      description: "Lista treningów: typ, początek, koniec, czas (min), dystans (km), kroki, średnie i maksymalne tętno. Domyślnie 30 dni.",
      inputSchema: rangeShape,
      annotations: ro,
    },
    async (args) => {
      const m = await store.meta();
      const r = range(m, args, 30);
      return out({ ...meta(m, r), workouts: (await workouts(store, r)) });
    },
  );

  server.registerTool(
    "get_sleep",
    {
      title: "Sen",
      description:
        "Sesje snu (data = dzień przebudzenia): początek, koniec, czas w łóżku i snu (h), minuty w fazach (light, deep, rem, awake). Domyślnie 30 dni.",
      inputSchema: rangeShape,
      annotations: ro,
    },
    async (args) => {
      const m = await store.meta();
      const r = range(m, args, 30);
      return out({ ...meta(m, r), sleep: (await sleepSessions(store, r)) });
    },
  );

  server.registerTool(
    "get_vitals",
    {
      title: "Parametry życiowe",
      description:
        "Tętno spoczynkowe, HRV (RMSSD ms, dziennie), ciśnienie krwi, saturacja SpO2 (% dziennie), oddechy/min, glukoza (mmol/l), " +
        "temperatura ciała i VO2max. Domyślnie 30 dni.",
      inputSchema: rangeShape,
      annotations: ro,
    },
    async (args) => {
      const m = await store.meta();
      const r = range(m, args, 30);
      return out({
        ...meta(m, r),
        restingHeartRate: (await measurements(store, "resting_heart_rate", r, (x) => ({ bpm: x.bpm }))),
        hrvDaily: (await dailyStat(store, "heart_rate_variability", r, (x) => x.rmssd_millis)),
        bloodPressure: (await measurements(store, "blood_pressure", r, (x) => ({ systolic: x.systolic, diastolic: x.diastolic }))),
        oxygenSaturationDaily: (await dailyStat(store, "oxygen_saturation", r, (x) => x.percentage)),
        respiratoryRateDaily: (await dailyStat(store, "respiratory_rate", r, (x) => x.rate)),
        bloodGlucose: (await measurements(store, "blood_glucose", r, (x) => ({ mmolPerL: x.mmol_per_liter }))),
        bodyTemperature: (await measurements(store, "body_temperature", r, (x) => ({ celsius: x.temperature_celsius ?? x.celsius }))),
        vo2Max: (await measurements(store, "vo2_max", r, (x) => ({ mlPerKgPerMin: x.ml_per_kg_per_min }))),
      });
    },
  );

  server.registerTool(
    "get_nutrition",
    {
      title: "Odżywianie",
      description: "Dzienne sumy: kalorie, białko, węglowodany, tłuszcz, cukier, błonnik (g) i woda (l) oraz lista posiłków. Domyślnie 30 dni.",
      inputSchema: rangeShape,
      annotations: ro,
    },
    async (args) => {
      const m = await store.meta();
      const r = range(m, args, 30);
      const food = groupByDate((await store.list("nutrition", r.from, r.to)));
      const water = groupByDate((await store.list("hydration", r.from, r.to)));
      const dates = [...new Set([...food.keys(), ...water.keys()])].sort();
      return out({
        ...meta(m, r),
        days: dates.map((d) => {
          const f = food.get(d) ?? [];
          return {
            date: d,
            kcal: f.length ? round(sum(f.map((x) => x.calories)), 0) : null,
            proteinG: f.length ? round(sum(f.map((x) => x.protein_grams))) : null,
            carbsG: f.length ? round(sum(f.map((x) => x.carbs_grams))) : null,
            fatG: f.length ? round(sum(f.map((x) => x.fat_grams))) : null,
            sugarG: f.length ? round(sum(f.map((x) => x.sugar_grams))) : null,
            fiberG: f.length ? round(sum(f.map((x) => x.dietary_fiber_grams))) : null,
            waterL: water.has(d) ? round(sum(water.get(d).map((x) => x.liters)), 2) : null,
            meals: f
              .filter((x) => x.name || x.meal_type)
              .map((x) => ({ time: x.start_time, meal: x.meal_type, name: x.name, kcal: round(x.calories, 0) })),
          };
        }),
      });
    },
  );

  server.registerTool(
    "get_raw_records",
    {
      title: "Surowe rekordy",
      description:
        "Surowe rekordy jednego typu danych w formacie HC Webhook (np. heart_rate, steps, menstruation_period, mindfulness). " +
        "Użyj, gdy inne narzędzia nie wystarczą. Listę zapisanych typów zwraca get_health_overview (dataTypesStored).",
      inputSchema: {
        type: z.string().regex(/^[a-z0-9_]+$/).describe("Typ danych, np. heart_rate"),
        ...rangeShape,
        limit: z.number().int().min(1).max(5000).optional().describe("Maks. liczba rekordów (domyślnie 500, najnowsze)"),
      },
      annotations: ro,
    },
    async ({ type, limit = 500, ...args }) => {
      const m = await store.meta();
      const r = range(m, args, 7);
      const all = (await store.list(type, r.from, r.to));
      return out({ ...meta(m, r), type, total: all.length, records: all.slice(-limit) });
    },
  );
}

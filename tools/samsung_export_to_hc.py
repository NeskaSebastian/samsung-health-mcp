# Usage: python3 tools/samsung_export_to_hc.py <folder with extracted Samsung Health CSV files named csv_*.csv> <out.json>
# Then POST each type in chunks of 500 to https://<server>/ingest (header Authorization: Bearer <SECRET>).
# Samsung Health CSV export -> HC Webhook JSON payload records
import csv, glob, json, sys
from zoneinfo import ZoneInfo
WAW = ZoneInfo("Europe/Warsaw")
def midnight(day):
    return datetime.strptime(day, "%Y-%m-%d").replace(tzinfo=WAW).isoformat(timespec="milliseconds")
from datetime import datetime, timedelta
D = sys.argv[1]
def rows(pat):
    f = glob.glob(f"{D}/csv_*{pat}*.csv")[0]
    with open(f, encoding="utf-8") as fh:
        fh.readline(); return list(csv.DictReader(fh))
def iso(ts, off):
    t = datetime.strptime(ts[:23] if "." in ts else ts[:19], "%Y-%m-%d %H:%M:%S.%f" if "." in ts else "%Y-%m-%d %H:%M:%S")
    off = off or "UTC+0000"; sign = 1 if off[3] == "+" else -1
    delta = timedelta(hours=int(off[4:6]), minutes=int(off[6:8]))
    loc = t + sign * delta
    return loc.strftime("%Y-%m-%dT%H:%M:%S.") + f"{loc.microsecond//1000:03d}" + f"{off[3]}{off[4:6]}:{off[6:8]}"
def f(x):
    try: return float(x) if x not in ("", None) else None
    except ValueError: return None
md = lambda uid: {"data_origin": "com.sec.android.app.shealth", "id": f"export:{uid}"}
out = {"weight": [], "body_fat": [], "lean_body_mass": [], "basal_metabolic_rate": [], "height": [],
       "steps": [], "distance": [], "active_calories": [], "exercise": [], "sleep": []}
for r in rows("health.weight"):
    t = iso(r["start_time"], r["time_offset"])
    if t[:10] >= "2026-12-12": continue  # already delivered by Health Connect
    if f(r["weight"]): out["weight"].append({"kilograms": f(r["weight"]), "time": t, "metadata": md(r["datauuid"])})
    if f(r["body_fat"]): out["body_fat"].append({"percentage": f(r["body_fat"]), "time": t, "metadata": md(r["datauuid"] + ":bf")})
    if f(r["fat_free_mass"]): out["lean_body_mass"].append({"kilograms": f(r["fat_free_mass"]), "time": t, "metadata": md(r["datauuid"] + ":ffm")})
    if f(r["basal_metabolic_rate"]): out["basal_metabolic_rate"].append({"watts": f(r["basal_metabolic_rate"]) * 4184 / 86400, "time": t, "metadata": md(r["datauuid"] + ":bmr")})
for r in rows("health.height"):
    if f(r["height"]): out["height"].append({"meters": f(r["height"]) / 100, "time": iso(r["start_time"], r["time_offset"]), "metadata": md(r["datauuid"])})
for r in rows("step_daily_trend"):
    if r["source_type"] != "-2": continue  # -2 = all devices merged by Samsung Health
    day = r["day_time"][:10]
    nxt = (datetime.strptime(day, "%Y-%m-%d") + timedelta(days=1)).strftime("%Y-%m-%d")
    s, e = midnight(day), midnight(nxt)
    if f(r["count"]) is not None: out["steps"].append({"count": int(f(r["count"])), "start_time": s, "end_time": e})
    if f(r["distance"]): out["distance"].append({"meters": f(r["distance"]), "start_time": s, "end_time": e})
    if f(r["calorie"]): out["active_calories"].append({"calories": f(r["calorie"]), "start_time": s, "end_time": e})
P = "com.samsung.health.exercise."
TYPES = {"1001": "walking", "1002": "running", "15003": "biking_stationary"}  # 1001/1002 per Samsung docs; 15003 confirmed by user; others kept as code
for r in rows("shealth.exercise.2"):
    off = r[P + "time_offset"]; code = r[P + "exercise_type"]
    rec = {"type": TYPES.get(code, f"samsung_{code}"),
           "start_time": iso(r[P + "start_time"], off), "end_time": iso(r[P + "end_time"], off),
           "duration_seconds": int(f(r[P + "duration"]) or 0) // 1000, "metadata": md(r[P + "datauuid"])}
    if f(r[P + "distance"]): rec["distance_meters"] = f(r[P + "distance"])
    if f(r[P + "count"]) and code in TYPES: rec["steps"] = int(f(r[P + "count"]))
    if f(r[P + "calorie"]): rec["calories"] = round(f(r[P + "calorie"]), 1)
    if f(r[P + "mean_heart_rate"]): rec["avg_heart_rate_bpm"] = round(f(r[P + "mean_heart_rate"]))
    if f(r[P + "max_heart_rate"]): rec["max_heart_rate_bpm"] = round(f(r[P + "max_heart_rate"]))
    out["exercise"].append(rec)
S = "com.samsung.health.sleep."
for r in rows("shealth.sleep.2"):
    st, en = iso(r[S + "start_time"], r[S + "time_offset"]), iso(r[S + "end_time"], r[S + "time_offset"])
    dur = int((datetime.fromisoformat(en) - datetime.fromisoformat(st)).total_seconds())
    out["sleep"].append({"session_end_time": en, "duration_seconds": dur, "stages": [], "metadata": md(r[S + "datauuid"])})
json.dump(out, open(sys.argv[2], "w"))
print({k: len(v) for k, v in out.items()})
print("last steps:", out["steps"][-2:]); print("last exercise:", out["exercise"][-1]); print("last weight:", out["weight"][-1])

"""Loads one day's lead file from the "outreach by date" folder into the outreach system.

Claude Cowork writes  leads by date\\YYYY-MM-DD.md  each morning (08:00 to 10:00 IST),
with the table from _TEMPLATE.md. A Windows task runs this at 10:40 IST; at 10:45 the day's plan is built and emailed
to the owner for approval (build-plan). Rows go to the database function import_leads(), which checks every one
(email, fields, already a lead, blocked company...) and adds the good ones as queued leads for that date.

Usage:
  python scripts/load-outreach.py               today's file, plus any file of the last 14 days that was never
                                                loaded (written after 10:40, or the PC was off) or changed since
  python scripts/load-outreach.py 2026-10-23    the file(s) for that date, loaded again
  python scripts/load-outreach.py --check       read today's file and show the rows, add nothing
A file counts when its name starts with the date (2026-10-23.md, "2026-10-23 leads.md"); names starting with _ never.
The result is written next to the file as <name>.result.md, a line goes to _load-log.md, and a summary goes to the
database (heartbeat "load-outreach") so the 10:45 plan email can say what was loaded, or that nothing was.
Loading the same file twice is safe: leads already added are skipped as "already a lead".
"""
import datetime as dt
import json
import os
import re
import sys
import urllib.error
import urllib.request

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FOLDER = os.environ.get("LEADS_FOLDER") or os.path.join(REPO, "leads by date")   # one .md file of leads per day
DATED = re.compile(r"^(\d{4}-\d{2}-\d{2})(?![\d-]).*\.md$", re.I)
CATCH_UP_DAYS = 14

# The country's main time zone, used when the file leaves "Time zone" empty.
COUNTRY_TZ = {
    "india": "Asia/Kolkata", "united kingdom": "Europe/London", "uk": "Europe/London", "england": "Europe/London",
    "ireland": "Europe/Dublin", "germany": "Europe/Berlin", "france": "Europe/Paris", "italy": "Europe/Rome",
    "spain": "Europe/Madrid", "portugal": "Europe/Lisbon", "netherlands": "Europe/Amsterdam", "belgium": "Europe/Brussels",
    "luxembourg": "Europe/Luxembourg", "switzerland": "Europe/Zurich", "austria": "Europe/Vienna", "denmark": "Europe/Copenhagen",
    "sweden": "Europe/Stockholm", "norway": "Europe/Oslo", "finland": "Europe/Helsinki", "iceland": "Atlantic/Reykjavik",
    "poland": "Europe/Warsaw", "czech republic": "Europe/Prague", "czechia": "Europe/Prague", "slovakia": "Europe/Bratislava",
    "hungary": "Europe/Budapest", "romania": "Europe/Bucharest", "bulgaria": "Europe/Sofia", "greece": "Europe/Athens",
    "croatia": "Europe/Zagreb", "slovenia": "Europe/Ljubljana", "serbia": "Europe/Belgrade", "estonia": "Europe/Tallinn",
    "latvia": "Europe/Riga", "lithuania": "Europe/Vilnius", "ukraine": "Europe/Kyiv", "turkey": "Europe/Istanbul",
    "turkiye": "Europe/Istanbul", "cyprus": "Asia/Nicosia", "malta": "Europe/Malta",
    "united arab emirates": "Asia/Dubai", "uae": "Asia/Dubai", "saudi arabia": "Asia/Riyadh", "qatar": "Asia/Qatar",
    "kuwait": "Asia/Kuwait", "bahrain": "Asia/Bahrain", "oman": "Asia/Muscat", "israel": "Asia/Jerusalem",
    "jordan": "Asia/Amman", "lebanon": "Asia/Beirut", "egypt": "Africa/Cairo", "morocco": "Africa/Casablanca",
    "south africa": "Africa/Johannesburg", "nigeria": "Africa/Lagos", "kenya": "Africa/Nairobi",
    "singapore": "Asia/Singapore", "malaysia": "Asia/Kuala_Lumpur", "thailand": "Asia/Bangkok", "vietnam": "Asia/Ho_Chi_Minh",
    "indonesia": "Asia/Jakarta", "philippines": "Asia/Manila", "japan": "Asia/Tokyo", "south korea": "Asia/Seoul",
    "korea": "Asia/Seoul", "china": "Asia/Shanghai", "hong kong": "Asia/Hong_Kong", "taiwan": "Asia/Taipei",
    "pakistan": "Asia/Karachi", "bangladesh": "Asia/Dhaka", "sri lanka": "Asia/Colombo", "nepal": "Asia/Kathmandu",
    "australia": "Australia/Sydney", "new zealand": "Pacific/Auckland",
    "united states": "America/New_York", "usa": "America/New_York", "us": "America/New_York", "canada": "America/Toronto",
    "mexico": "America/Mexico_City", "brazil": "America/Sao_Paulo", "argentina": "America/Argentina/Buenos_Aires",
    "chile": "America/Santiago", "colombia": "America/Bogota", "peru": "America/Lima", "paraguay": "America/Asuncion",
    "uruguay": "America/Montevideo", "panama": "America/Panama", "costa rica": "America/Costa_Rica",
    "guatemala": "America/Guatemala", "ecuador": "America/Guayaquil", "dominican republic": "America/Santo_Domingo",
}

COLUMNS = {  # header in the file (lower case, anything but letters and digits made one space) -> field
    "first name": "first_name", "firstname": "first_name", "given name": "first_name",
    "email": "email", "e mail": "email", "email address": "email", "work email": "email",
    "company": "company", "company name": "company", "brand": "brand", "model": "model",
    "month": "month", "launch month": "month", "variant": "variant", "country": "country",
    "time zone": "time_zone", "timezone": "time_zone", "tz": "time_zone",
    "full name": "full_name", "name": "full_name", "title": "title", "job title": "title",
    "note": "note", "notes": "note",
}


def load_env():
    env = {}
    with open(os.path.join(REPO, ".env"), encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, v = line.split("=", 1)
                env[k.strip()] = v.strip().strip('"').strip("'")
    return env


def india_today():
    return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=5, minutes=30)).date()


def cells(line):
    """The cells of one table row; a pipe written as \| stays inside its cell."""
    s = line.strip()
    if s.startswith("|"):
        s = s[1:]
    if s.endswith("|") and not s.endswith("\\|"):
        s = s[:-1]
    parts = [c.replace("\\|", "|").strip() for c in re.split(r"(?<!\\)\|", s)]
    return [re.sub(r"^\*\*(.*)\*\*$", r"\1", c).strip() for c in parts]


def clean_email(v):
    v = re.sub(r"\[[^\]]*\]\((?:mailto:)?([^)]*)\)", r"\1", v)        # [name](mailto:x@y.com)
    v = re.sub(r"^\s*mailto:", "", v, flags=re.I)
    return re.sub(r"[\s<>\u200b-\u200d\ufeff]", "", v).lower()


def parse(text):
    """The first Markdown table in the file whose header has an Email column becomes rows (a second table, say a
    list of companies left out, is never loaded). Returns the rows and the lines that could not be read."""
    rows, problems, header, done = [], [], None, False
    for line in text.lstrip("\ufeff").splitlines():
        if not line.strip().startswith("|"):
            if header is not None:
                done = True          # the table ended
            header = None
            continue
        if done:
            continue
        c = cells(line)
        if all(re.fullmatch(r":?-{2,}:?", x) for x in c if x):
            continue
        if header is None:
            keys = [COLUMNS.get(re.sub(r"[^a-z0-9]+", " ", x.lower()).strip()) for x in c]
            header = keys if "email" in keys else None
            continue
        if len(c) != len(header):
            problems.append(f"a row with {len(c)} cells under a header of {len(header)}: {line.strip()[:90]}")
            continue
        row = {k: v for k, v in zip(header, c) if k and v}
        if row.get("email"):
            rows.append(row)
    for r in rows:
        r["email"] = clean_email(r["email"])
        r.setdefault("variant", "standard")
        if not r.get("time_zone") and r.get("country"):
            tz = COUNTRY_TZ.get(r["country"].strip().lower())
            if tz:
                r["time_zone"] = tz
    return rows, problems


def call_import(env, rows, day):
    req = urllib.request.Request(
        env["SUPABASE_URL"] + "/rest/v1/rpc/import_leads", method="POST",
        data=json.dumps({"p_rows": rows, "p_file_date": day, "p_source": "cowork"}).encode("utf-8"),
        headers={"apikey": env["SUPABASE_SECRET_KEY"], "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            return json.loads(res.read())
    except urllib.error.HTTPError as e:   # say what the database answered, not just the status code
        raise RuntimeError(f"import_leads answered {e.code}: {e.read().decode('utf-8', 'replace')[:500]}") from None


def heartbeat(env, detail):
    """What was loaded, for the 10:45 plan email. Failing to write it never stops the load."""
    try:
        req = urllib.request.Request(
            env["SUPABASE_URL"] + "/rest/v1/heartbeats?on_conflict=worker", method="POST",
            data=json.dumps({"worker": "load-outreach", "last_seen_at": dt.datetime.now(dt.timezone.utc).isoformat(),
                             "detail": detail}).encode("utf-8"),
            headers={"apikey": env["SUPABASE_SECRET_KEY"], "Content-Type": "application/json",
                     "Prefer": "resolution=merge-duplicates,return=minimal"})
        urllib.request.urlopen(req, timeout=30).close()
    except Exception as e:
        print(f"(could not record the result in the database: {e})")


def log(line):
    with open(os.path.join(FOLDER, "_load-log.md"), "a", encoding="utf-8") as f:
        f.write(line + "\n")


def stamp():
    return (dt.datetime.now(dt.timezone.utc) + dt.timedelta(hours=5, minutes=30)).strftime("%d %b %H:%M IST")


def dated_files(day=None):
    """(date, path) of every lead file in the folder, oldest first; only `day` when given."""
    out = []
    for name in sorted(os.listdir(FOLDER)):
        m = DATED.match(name)
        if not m or name.startswith("_") or name.lower().endswith(".result.md"):
            continue
        try:
            d = dt.date.fromisoformat(m.group(1))
        except ValueError:
            continue
        if day is None or d == day:
            out.append((d, os.path.join(FOLDER, name)))
    return out


def result_path(path):
    return path[:-3] + ".result.md"


def not_loaded_yet(path):
    res = result_path(path)
    return not os.path.exists(res) or os.path.getmtime(path) > os.path.getmtime(res)


def load_file(env, day, path):
    name = os.path.basename(path)
    rows, problems = parse(open(path, encoding="utf-8").read())
    result = call_import(env, rows, day.isoformat())
    skipped = result.get("skipped") or []
    lines = [f"# Loaded {name} at {stamp()}", "",
             f"{len(rows)} rows read · **{result.get('added', 0)} added** · {len(skipped)} left out", ""]
    if not rows:
        lines += ["No rows were read: the file needs a table with an Email column, like _TEMPLATE.md.", ""]
    if problems:
        lines += ["## Lines that could not be read", ""] + [f"- {p}" for p in problems] + [""]
    if result.get("added_leads"):
        lines += ["## Added", ""] + [f"- {a['email']} ({a.get('company') or ''})" for a in result["added_leads"]] + [""]
    if skipped:
        lines += ["## Left out", ""] + [f"- {s.get('email')} ({s.get('company') or ''}): {s.get('reason')}" for s in skipped] + [""]
    lines += ["The plan for the day is built at 10:45 IST and emailed to you for approval."]
    with open(result_path(path), "w", encoding="utf-8") as f:
        f.write("\n".join(lines) + "\n")
    log(f"- {stamp()}: {name}, {len(rows)} rows, {result.get('added', 0)} added, {len(skipped)} left out")
    print("\n".join(lines))
    reasons = {}
    for s in skipped:
        key = str(s.get("reason") or "").split(":")[0]
        reasons[key] = reasons.get(key, 0) + 1
    if problems:
        reasons["line could not be read"] = len(problems)
    return {"file": name, "date": day.isoformat(), "rows": len(rows), "added": result.get("added", 0),
            "left_out": len(skipped) + len(problems), "reasons": reasons}


def main():
    try:   # names like Škoda print as they are, even in the Windows task's console
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    check = "--check" in sys.argv
    today = india_today()
    if args:
        day = dt.date.fromisoformat(args[0])
        files = dated_files(day)
    else:
        oldest = today - dt.timedelta(days=CATCH_UP_DAYS)
        files = [(d, p) for d, p in dated_files() if oldest <= d <= today and not_loaded_yet(p)]
    if check:
        for d, p in (files or dated_files(today)):
            rows, problems = parse(open(p, encoding="utf-8").read())
            print(f"{len(rows)} rows in {os.path.basename(p)}")
            for r in rows:
                print(" ", json.dumps(r, ensure_ascii=False))
            for pr in problems:
                print("  could not read:", pr)
        if not files and not dated_files(today):
            print(f"No file for {today}")
        return 0

    env = load_env()
    loaded = [load_file(env, d, p) for d, p in files]
    has_today = bool(dated_files(today))
    if not has_today:
        print(f"No file for {today}")
        log(f"- {stamp()}: no file for {today}")
    heartbeat(env, {"today": today.isoformat(), "today_file": has_today, "files": loaded,
                    "added": sum(f["added"] for f in loaded), "left_out": sum(f["left_out"] for f in loaded)})
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # the task log shows it; the plan still runs with follow-ups and the email says so
        try:
            log(f"- {stamp()}: FAILED: {e}")
            heartbeat(load_env(), {"today": india_today().isoformat(), "error": str(e)[:500]})
        except Exception:
            pass
        print(f"FAILED: {e}")
        sys.exit(1)

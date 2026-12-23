"""Event-weighted time and total-variance interpolation between vol marks.

Day weights for a pair, as in the desk's Excel weight files and in Fenics:

    day weight = weekday weight x holiday factor(ccy1) x holiday factor(ccy2) + events

  * weekday weights: one per weekday (Mon..Sun), e.g. 1.05, 1, 1, 1, 1, 0, 0;
  * a holiday factor applies on a holiday of that currency (e.g. 0.4), so a
    holiday in both currencies gives 0.4 x 0.4;
  * event weights are additive on top (FOMC 0.8 -> 1.8 on a normal day).

Total variance  w(T) = vol(T)^2 * T_cal  is interpolated linearly in
weighted time between the marked tenors.

Pair weight config (stored on the pair's state under "weights"):

    {"weekdays": [1, 1, 1, 1, 1, 0, 0], "holiday1": 0.4, "holiday2": 0.4,
     "use_defaults": true,
     "events": [{"date": "2026-10-29", "desc": "FOMC", "weight": 1.2, "ccy": "USD"}]}

Older records with weekend1/weekend2 are read as weekday weights (see
normalise_weights).

Events come from the event calendar (Bloomberg imports plus manual events,
see store.load_calendar) and the desk's list of relevant events
(calendar/event_defaults.csv: ccy, event, weight, ticker). A calendar event in
one of the pair's currencies that is on the list (same ticker, or same name)
gets the listed weight on its OPTION EXPIRY date: the first good business day
whose expiry cut (e.g. 10:00 New York; a cut can have another time on some
weekdays, e.g. ILS 15:00 Tel Aviv but 12:00 on Fridays) comes after the release. FOMC at 14:00
New York on the 28th therefore weighs on the 29th's expiry. Events without a
release time weigh on their own date.

Several events on one expiry add up; the biggest names the day. An event the
pair has on the same date replaces the default (manual or calibrated to the
dailies); weight 0 switches it off. "use_defaults": false ignores the list.
"""

from __future__ import annotations

import calendar as _cal
import math
from datetime import date, datetime, time, timedelta

from .conventions import TENORS, split_pair
from .tz import localize, to_local

WEEKDAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"]
DEFAULT_WEIGHTS = {"weekdays": [1.0, 1.0, 1.0, 1.0, 1.0, 0.0, 0.0],
                   "holiday1": 0.4, "holiday2": 0.4, "events": [], "use_defaults": True}
DEFAULT_CUT = {"tz": "America/New_York", "time": "10:00"}
CUT_DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"]


def cut_time(cut: dict, day: date) -> str:
    """The cut on that weekday: "times" overrides "time" on some days, e.g. {"Fri": "12:00"} for ILS."""
    return (cut.get("times") or {}).get(CUT_DAYS[day.weekday()]) or cut["time"]


def normalise_weights(weights: dict | None, keep_deleted: bool = False) -> dict:
    """Fill defaults; convert the old weekend1/weekend2 factors to weekday weights."""
    w = dict(DEFAULT_WEIGHTS)
    w.update(weights or {})
    if not (weights or {}).get("weekdays") and ("weekend1" in w or "weekend2" in w):
        we = min(float(w.get("weekend1", 0)), float(w.get("weekend2", 0)))
        w["weekdays"] = [1.0] * 5 + [we, we]
    w["weekdays"] = [float(x) for x in w["weekdays"]]
    if len(w["weekdays"]) != 7:
        raise ValueError("weekday weights: 7 values, Monday to Sunday")
    for k in ("weekend1", "weekend2"):
        w.pop(k, None)
    # a new event still being typed (no date or weight yet) doesn't count; a deleted event is
    # kept, with its weight, as {"date", "ccy", "desc", "weight", "deleted": true, "of": "default"|"own"}
    w["events"] = [e for e in (w.get("events") or []) if event_complete(e) and not e.get("deleted")
                   or keep_deleted and e.get("deleted")]
    return w


def event_complete(e: dict) -> bool:
    try:
        date.fromisoformat(str(e.get("date") or ""))
        return e.get("weight") not in (None, "") and float(e["weight"]) == float(e["weight"])
    except (TypeError, ValueError):
        return False

WEEKEND = {5, 6}  # Saturday, Sunday


def _add_months(d: date, months: int) -> date:
    m = d.month - 1 + months
    y, m = d.year + m // 12, m % 12 + 1
    return date(y, m, min(d.day, _cal.monthrange(y, m)[1]))


def is_good_day(d: date, ccys: tuple[str, str], holidays: dict[str, set]) -> bool:
    return d.weekday() not in WEEKEND and not any(d in holidays.get(c, ()) for c in ccys)


def is_expiry_day(d: date) -> bool:
    """Options expire on any weekday, holidays included (the spot market is open; only
    the settlement date must avoid holidays): just Saturdays and Sundays are not."""
    return d.weekday() not in WEEKEND


# ---- FX value and expiry dates (market convention) -------------------------
#
#   spot     trade date + 2 spot days (1 for USDCAD, USDTRY, USDRUB). A spot day is a
#            weekday that is no holiday of the pair's currencies other than USD and
#            ILS; a USD or ILS holiday only matters on the value date itself, which
#            must be a good value day: a weekday and no holiday of either currency
#            or of USD (crosses settle through USD).
#   D, W     expiry = today + 1 weekday (1D on a Friday expires Monday), and
#            today + 7 x N calendar days; holidays don't move them.
#   M, Y     delivery = spot + the period, as for FX forwards: modified following
#            on good value days, and end of month: spot on the month's last good
#            value day gives the last good value day of the target month. The
#            expiry is the delivery stepped back by the spot days (it may be a holiday).
#   metals   settle on the calendar of their loco: gold and silver loco London (GBP),
#            platinum and palladium loco Zurich (CHF). XAUUSD therefore counts
#            spot days on the GBP calendar and settles on a day good for GBP and USD.

SPOT_T1 = {"USDCAD", "USDTRY", "USDRUB"}
VALUE_DATE_ONLY = {"USD", "ILS"}         # their holidays only move a value date that falls on them
SETTLE_CCY = {"XAU": "GBP", "XAG": "GBP", "XPT": "CHF", "XPD": "CHF"}


def _settle(ccys) -> set[str]:
    """The calendars a pair settles on: metals on their loco's."""
    return {SETTLE_CCY.get(c, c) for c in ccys}


def spot_days(pair: str) -> int:
    c1, c2 = split_pair(pair)
    return 1 if c1 + c2 in SPOT_T1 or c2 + c1 in SPOT_T1 else 2


def _is_spot_day(d: date, ccys: tuple[str, str], holidays: dict[str, set]) -> bool:
    return d.weekday() not in WEEKEND and not any(
        d in holidays.get(c, ()) for c in _settle(ccys) if c not in VALUE_DATE_ONLY)


def is_value_day(d: date, ccys: tuple[str, str], holidays: dict[str, set]) -> bool:
    return d.weekday() not in WEEKEND and not any(d in holidays.get(c, ()) for c in _settle(ccys) | {"USD"})


def _step(d: date, n: int, ccys: tuple[str, str], holidays: dict[str, set]) -> date:
    """n spot days on from d (back if n < 0)."""
    one = timedelta(days=1 if n > 0 else -1)
    for _ in range(abs(n)):
        d += one
        while not _is_spot_day(d, ccys, holidays):
            d += one
    return d


def spot_date(pair: str, trade: date, holidays: dict[str, set]) -> date:
    ccys = split_pair(pair)
    d = _step(trade, spot_days(pair), ccys, holidays)
    while not is_value_day(d, ccys, holidays):
        d += timedelta(days=1)
    return d


def _last_value_day(y: int, m: int, ccys: tuple[str, str], holidays: dict[str, set]) -> date:
    d = date(y, m, _cal.monthrange(y, m)[1])
    while not is_value_day(d, ccys, holidays):
        d -= timedelta(days=1)
    return d


def forward_date(pair: str, spot: date, months: int, holidays: dict[str, set]) -> date:
    """Value date of an N-month forward from spot (modified following, end of month)."""
    ccys = split_pair(pair)
    d = _add_months(spot, months)
    if spot == _last_value_day(spot.year, spot.month, ccys, holidays):
        return _last_value_day(d.year, d.month, ccys, holidays)
    f = d
    while not is_value_day(f, ccys, holidays):
        f += timedelta(days=1)
    if f.month != d.month:                  # modified following: stay in the month
        f = d
        while not is_value_day(f, ccys, holidays):
            f -= timedelta(days=1)
    return f


def tenor_dates(pair: str, today: date, holidays: dict[str, set],
                tenors: list[str] | None = None) -> dict[str, date]:
    """Expiry date per tenor (the standard ones, or `tenors`, e.g. with a pair's extra
    3W or 4M), by the market convention above."""
    ccys = split_pair(pair)
    spot = spot_date(pair, today, holidays)
    out = {}
    for t in tenors or TENORS:
        n, unit = (1, "D") if t == "ON" else (int(t[:-1]), t[-1])
        if unit == "D":
            d = today
            for _ in range(n):
                d += timedelta(days=1)
                while d.weekday() in WEEKEND:
                    d += timedelta(days=1)
        elif unit == "W":
            d = today + timedelta(days=7 * n)
        else:
            delivery = forward_date(pair, spot, n * (12 if unit == "Y" else 1), holidays)
            d = _step(delivery, -spot_days(pair), ccys, holidays)
        out[t] = d
    return out


def day_weight(d: date, ccys: tuple[str, str], weights: dict, holidays: dict[str, set],
               events_by_date: dict[date, float]) -> float:
    """weights must be normalised (see normalise_weights)."""
    base = weights["weekdays"][d.weekday()]
    for i, c in enumerate(ccys, start=1):
        if d in holidays.get(c, ()):
            base *= weights[f"holiday{i}"]
    return base + events_by_date.get(d, 0.0)


def expiry_for(ev: dict, ccys: tuple[str, str], holidays: dict[str, set], cut: dict | None,
               why: list[str] | None = None) -> date:
    """The option expiry an event weighs on: the first weekday whose cut is after
    the release (events without a time: their own date, off a weekend). Holidays
    don't move it: options expire on them too.
    why, if given, gets the steps in words (24-hour times, in the cut's zone)."""
    cut = cut or DEFAULT_CUT
    day = lambda d: d.strftime("%a %d %b")
    if ev.get("ts"):
        local = to_local(datetime.fromisoformat(ev["ts"]), cut["tz"])
        ct = cut_time(cut, local.date())
        h, m = (int(x) for x in ct.split(":"))
        after = local.time() >= time(h, m)
        d = local.date() + timedelta(days=1 if after else 0)
        if why is not None:
            zone = cut["tz"].split("/")[-1].replace("_", " ")
            why.append(f"{day(local)} {local:%H:%M} {zone} time, {'after' if after else 'before'} the {ct} cut"
                       + (f": next day {day(d)}" if after else ""))
    else:
        d = date.fromisoformat(ev["date"])
        if why is not None:
            why.append(f"No release time: its own date {day(d)}")
    while not is_expiry_day(d):
        if why is not None:
            why.append(f"{day(d)}: weekend, no expiry")
        d += timedelta(days=1)
    if why is not None:
        why.append(f"expiry {day(d)}")
    return d


# ---- events moved for a whole currency (calendar/event_moves.json) ----------
#
# The desk moves a calendar event, e.g. an election brought forward from 17 to 11
# April, or a release whose time changed: every pair in that currency then has it
# on the new date. A move names the event by currency, name and the date the
# calendar has it on; a new time is in calendar_tz (empty: the release keeps its
# time). When the calendar itself moves it later (a new Bloomberg import), the
# move no longer finds the event and simply does nothing.

def move_key(ccy: str, desc: str, day: str) -> tuple[str, str, str]:
    return (ccy or "").upper(), " ".join((desc or "").split()).lower(), day or ""


def apply_event_moves(events: list[dict], moves: list[dict], tz: str) -> list[dict]:
    """The calendar events with the desk's moves applied (new date and maybe a new
    release time, "moved_from" saying where the calendar has it)."""
    by_key = {move_key(m["ccy"], m["desc"], m["date"]): m for m in moves or []}
    if not by_key:
        return events
    out = []
    for ev in events:
        m = by_key.get(move_key(ev["ccy"], ev["desc"], ev["date"]))
        if not m:
            out.append(ev)
            continue
        new = dict(ev, date=m.get("new_date") or ev["date"])
        t = (m.get("new_time") or "").strip() or ev.get("time")
        new.pop("ts", None)
        new.pop("time", None)
        if t:
            h, mi = (int(x) for x in t.split(":"))
            local = localize(datetime.combine(date.fromisoformat(new["date"]), time(h, mi)), tz)
            new["time"] = f"{h:02d}:{mi:02d}"
            new["ts"] = to_local(local, tz).isoformat(timespec="minutes")
        new["moved_from"] = {"date": ev["date"], "time": ev.get("time") or "",
                             "user": m.get("user"), "ts": m.get("ts")}
        out.append(new)
    return out


def plan_override_moves(before: list[dict], after: list[dict], moved: set[str]) -> list[dict]:
    """What a pair's own weights on an expiry should do when desk-moved events leave it.

    before / after: the pair's default_events without and with the move; moved:
    the parts' names ("EUR French election"). An expiry whose events of that
    currency all moved: its overrides follow them ({"from", "ccy", "to", "rest"}:
    rest = the defaults already on the new expiry, [desc, weight] or None). One
    that keeps other events of the currency: {"from", "ccy", "check": names}, as
    its override can't be split."""
    where = {}
    for r in after:
        for p in r.get("parts") or []:
            where[(p["desc"], r["ccy"])] = r
    plans = []
    for r in before:
        names = [p["desc"] for p in r.get("parts") or []]
        gone = [n for n in names if n in moved and (where.get((n, r["ccy"])) or {}).get("date") != r["date"]]
        if not gone:
            continue
        if len(gone) < len(names) or len({where[(n, r["ccy"])]["date"] for n in gone if (n, r["ccy"]) in where}) > 1:
            plans.append({"from": r["date"], "ccy": r["ccy"], "check": gone})
            continue
        dest = where.get((gone[0], r["ccy"]))
        if dest is None:                      # moved before today: nothing to follow
            continue
        rest = [p for p in dest["parts"] if p["desc"] not in gone]
        plans.append({"from": r["date"], "ccy": r["ccy"], "to": dest["date"], "names": gone,
                      "rest": [", ".join(p["desc"] for p in rest), round(sum(p["weight"] for p in rest), 6)] if rest else None})
    return plans


def apply_override_moves(events: list[dict], plans: list[dict]) -> tuple[list[dict], list[str]]:
    """A pair's own events after the plans of plan_override_moves; and notes, in words."""
    evs = [dict(e) for e in events or []]
    notes = []
    for pl in plans:
        at = lambda e, d: e.get("date") == d and (e.get("ccy") or None) == pl["ccy"]
        here = [e for e in evs if at(e, pl["from"])]
        if not here:
            continue
        if pl.get("check"):
            notes.append(f"{pl['from']} {pl['ccy']}: its own weight also covers {', '.join(pl['check'])}, "
                         f"which moved; check it")
            continue
        live = [e for e in here if not e.get("deleted")]
        dels = [e for e in here if e.get("deleted") and e.get("of") != "own"]
        there = [e for e in evs if at(e, pl["to"])]
        own_there = any(not e.get("deleted") for e in there)
        rest = pl.get("rest")
        if live:
            for e in live:
                e["date"] = pl["to"]
            if not own_there and rest and rest[1]:
                # an own weight replaces the currency's defaults on its expiry: keep the ones already there
                evs.append({"date": pl["to"], "ccy": pl["ccy"], "desc": rest[0], "weight": rest[1]})
            notes.append(f"{pl['ccy']} own weight moved {pl['from']} → {pl['to']}")
        for e in dels:                        # the moved event was deleted for the pair: still deleted
            if live or own_there:
                evs.remove(e)                 # an own weight there replaces the defaults anyway
            elif rest and rest[1]:
                evs.remove(e)
                evs.append({"date": pl["to"], "ccy": pl["ccy"], "desc": rest[0], "weight": rest[1]})
                notes.append(f"{pl['ccy']} deleted event moved {pl['from']} → {pl['to']}: the other events there "
                             f"kept at their default weight")
            else:
                e["date"] = pl["to"]
                notes.append(f"{pl['ccy']} deleted event moved {pl['from']} → {pl['to']}")
    return evs, notes


def rule_weight(ev: dict, rules: list[dict]) -> float | None:
    """Weight of a calendar event on the desk's list of relevant events, or None.
    A rule matches on its ticker, or on the event's desk name (case-insensitive).
    Not on the bare Bloomberg name: "CPI YoY" for EUR is the euro area's, and
    must not pick up "LV CPI YoY" or "GE CPI YoY" from the same export."""
    name, ticker = ev["desc"].lower(), (ev.get("ticker") or "").lower()
    ws = []
    for r in rules:
        if (r.get("ccy") or "").strip("*") not in ("", ev["ccy"]):
            continue
        rt, rn = (r.get("ticker") or "").strip().lower(), (r.get("event") or "").strip().lower()
        if (rt and rt == ticker) or (rn and rn == name):
            ws.append(float(r["weight"]))
    return max(ws) if ws else None


def default_events(pair: str, cal_events: list[dict], defaults: list[dict],
                   start: str | None = None, holidays: dict[str, set] | None = None,
                   cut: dict | None = None, display_tz: str | None = None) -> list[dict]:
    """Desk default weights for this pair, one entry per expiry date and
    currency (events of both currencies on one day are separate rows, also in
    the Fenics and Front Arena exports): the sum of that currency's relevant
    events weighing on it, labelled with the biggest one. "parts" lists them
    all, with their release time."""
    ccys = split_pair(pair)
    holidays = holidays or {}
    by_key: dict[tuple[str, str], dict[str, dict]] = {}
    for ev in cal_events:
        if ev["ccy"] not in ccys:
            continue
        w = rule_weight(ev, defaults)
        if w is None:
            continue
        why: list[str] = []
        exp = expiry_for(ev, ccys, holidays, cut, why)
        d = exp.isoformat()
        # the desk's standard cut (NYC) puts it elsewhere: Fenics files it under the other currency
        moved = exp != expiry_for(ev, ccys, holidays, DEFAULT_CUT)
        if start and d < start:
            continue
        release = ev["date"]
        if ev.get("ts") and display_tz:
            release = to_local(datetime.fromisoformat(ev["ts"]), display_tz).strftime("%Y-%m-%d %H:%M")
        elif ev.get("time"):
            release = f"{ev['date']} {ev['time']}"
        # an event listed twice in the calendar counts once
        by_key.setdefault((d, ev["ccy"]), {})[f"{ev['ccy']} {ev['desc']}"] = {"weight": w, "ccy": ev["ccy"], "release": release, "why": " → ".join(why),
                                                                    **({"moved": True} if moved else {}),
                                                                    **({"desk_moved": ev["moved_from"]} if ev.get("moved_from") else {})}
    out = []
    for (d, ccy), evs in sorted(by_key.items(), key=lambda kv: (kv[0][0], ccys.index(kv[0][1]))):
        parts = sorted(evs.items(), key=lambda kv: -kv[1]["weight"])
        out.append({"date": d, "desc": parts[0][0] + (f" +{len(parts) - 1}" if len(parts) > 1 else ""),
                    "weight": round(sum(p["weight"] for _, p in parts), 6), "ccy": ccy,
                    "parts": [{"desc": n, **p} for n, p in parts]})
    return out


def effective_events(pair_events: list[dict], defaults: list[dict]) -> list[dict]:
    """The pair's own events plus the defaults they don't set themselves. An own
    event with a currency replaces that currency's default on its date; one
    without (older events, calibrated weights) replaces every default on it."""
    own: dict[tuple[str, str | None], list] = {}
    for e in pair_events:
        if not e.get("deleted"):
            own.setdefault((e["date"], e.get("ccy") or None), []).append(e)
    # deleted, kept with its weight so it can be brought back: a desk default ("of": "default")
    # leaves nothing on its place; one of the pair's own events ("of": "own") is just gone
    gone = {(e["date"], e.get("ccy")) for e in pair_events if e.get("deleted") and e.get("of") != "own"}
    whole = {d for d, c in own if c is None}
    out = [dict(e, source="default") for e in defaults
           if e["date"] not in whole and (e["date"], e["ccy"]) not in own and (e["date"], e["ccy"]) not in gone]
    for (d, ccy), es in own.items():
        dflt = max((x for x in defaults if x["date"] == d and ccy in (None, x["ccy"])),
                   key=lambda x: x["weight"], default={})
        out.append({"date": d, "desc": ", ".join(e.get("desc") or "" for e in es),
                    "weight": sum(float(e["weight"]) for e in es), "source": "pair",
                    "ccy": ccy or dflt.get("ccy"), **({"parts": dflt["parts"]} if dflt.get("parts") else {})})
    return sorted(out, key=lambda e: e["date"])


def split_by_ccy(events: list[dict], day_events: list[dict], ccys: tuple[str, str],
                 cal_names: dict[tuple[str, str], list[str]] | None = None) -> list[dict]:
    """Calibrated weights (one per day) onto the pair's currencies. A day with an
    event in only one currency gets the whole weight on that currency; with
    events in both, or in neither, half each, so the Events table keeps a row
    per currency. Each part is named after that currency's own event on the day:
    its relevant calendar events (cal_names[(date, ccy)], biggest first), else
    its effective event, never after the other currency's; with none, the
    calibrated event's name ("FMD daily", "Dummy"). Placeholder names left by an
    earlier calibration don't count as an event."""
    by_day: dict[str, dict[str, dict]] = {}
    for e in day_events:
        if e.get("ccy"):
            cur = by_day.setdefault(e["date"], {}).get(e["ccy"])
            if cur is None or e["weight"] > cur["weight"]:
                by_day[e["date"]][e["ccy"]] = e
    out = []
    for ev in events:
        if ev.get("ccy"):
            out.append(ev)
            continue
        on_day = by_day.get(ev["date"], {})
        names = {}
        for ccy in ccys:
            own = (on_day.get(ccy) or {}).get("desc") or ""
            if any(own.startswith(f"{c} ") for c in ccys if c != ccy) or own in PLACEHOLDER_NAMES:
                own = ""         # named after the other currency, or a placeholder (an older calibration)
            names[ccy] = next(iter((cal_names or {}).get((ev["date"], ccy), [])), None) or own
        with_event = [c for c in ccys if names[c]]
        to = with_event if len(with_event) == 1 else list(ccys)
        for ccy in to:
            out.append(dict(ev, ccy=ccy, desc=names[ccy] or ev.get("desc"),
                            weight=round(float(ev["weight"]) / len(to), 4)))
    return out


# names a calibration gives a weight on a day without events: not events themselves
PLACEHOLDER_NAMES = {"FMD daily", "Dummy", "External quotes"}


def with_defaults(pair: str, weights: dict | None, cal_events: list[dict], defaults: list[dict],
                  holidays: dict[str, set] | None = None, cut: dict | None = None) -> dict:
    """Pair weights (normalised) with the desk defaults merged into the events."""
    w = normalise_weights(weights, keep_deleted=True)
    if w.get("use_defaults", True):
        w["events"] = effective_events(w.get("events") or [],
                                       default_events(pair, cal_events, defaults, holidays=holidays, cut=cut))
    else:
        w["events"] = [e for e in w["events"] if not e.get("deleted")]
    return w


def cumulative_weights(pair: str, today: date, end: date, weights: dict | None,
                       holidays: dict[str, set]) -> list[float]:
    """cum[n] = weighted days from today to today + n (day 0 excluded)."""
    w = normalise_weights(weights)
    ccys = split_pair(pair)
    events: dict[date, float] = {}
    for ev in w.get("events", []):
        d = date.fromisoformat(ev["date"])
        events[d] = events.get(d, 0.0) + float(ev["weight"])
    cum = [0.0]
    d = today
    for _ in range((end - today).days):
        d += timedelta(days=1)
        cum.append(cum[-1] + day_weight(d, ccys, w, holidays, events))
    return cum


def interpolate_atm(pair: str, atm_by_tenor: dict[str, float], today: date,
                    targets: list[date], weights: dict | None,
                    holidays: dict[str, set]) -> dict[date, float]:
    """ATM vol for arbitrary expiry dates, interpolating total variance in
    weighted time between marked tenors (flat forward weighted vol beyond)."""
    tdates = tenor_dates(pair, today, holidays, list(atm_by_tenor))
    pillars = sorted((tdates[t], v) for t, v in atm_by_tenor.items() if v is not None)
    if not pillars:
        return {}
    end = max([p[0] for p in pillars] + targets)
    cum = cumulative_weights(pair, today, end, weights, holidays)

    # knots in (weighted time, total variance), anchored at today
    knots = [(0.0, 0.0)]
    for d, vol in pillars:
        n = (d - today).days
        knots.append((cum[n], vol ** 2 * n / 365.0))

    out = {}
    for d in targets:
        n = (d - today).days
        if n <= 0:
            continue
        tau = cum[n]
        for (t0, w0), (t1, w1) in zip(knots, knots[1:]):
            if tau <= t1:
                frac = 0.0 if t1 == t0 else (tau - t0) / (t1 - t0)
                var = w0 + frac * (w1 - w0)
                break
        else:
            (t0, w0), (t1, w1) = knots[-2], knots[-1]
            var = w1 + (tau - t1) * (w1 - w0) / (t1 - t0)
        out[d] = math.sqrt(max(var, 0.0) * 365.0 / n)
    return out


# ---- market dailies (1D..14D) -> day weights -------------------------------

def daily_dates(pair: str, today: date, days: list[int], holidays: dict[str, set],
                basis: str = "calendar") -> dict[int, date]:
    """Expiry date of an 'ND' daily. 'calendar' (FXO convention): today + N
    calendar days, rolled off a weekend - so e.g. 1D-3D from a Friday share
    Monday's expiry. 'business': the N-th weekday. Holidays don't move an
    expiry (see is_expiry_day)."""
    ccys = split_pair(pair)
    out = {}
    if basis == "calendar":
        for n in days:
            d = today + timedelta(days=n)
            while not is_expiry_day(d):
                d += timedelta(days=1)
            out[n] = d
        return out
    d, k = today, 0
    for n in sorted(days):
        while k < n:
            d += timedelta(days=1)
            if is_expiry_day(d):
                k += 1
        out[n] = d
    return out


def implied_daily_weights(pair: str, today: date, daily_vols: dict[date, float],
                          weights: dict | None, holidays: dict[str, set],
                          min_event: float = 0.05, pillars: list[date] | None = None) -> dict:
    """Day weights implied by market daily ATM vols.

    Forward variance between consecutive daily expiries, divided by the
    variance of a normal day, is the weight of that interval. Weekend and
    holiday days inside an interval keep their factors; the remainder sits
    on the expiry day as an additive event weight (the first expiry that
    includes an event is the one that prices it).

    The interpolation only uses weights *relative to each other between two
    marked tenors*, so the normal-day reference is taken per pillar segment
    (pillars = expiry dates of ON, 1W, 2W, ...). Otherwise differences in vol
    level between segments would show up as fake events.
    """
    w = normalise_weights(weights)
    ccys = split_pair(pair)
    exp = sorted(d for d in daily_vols if d > today)   # dailies sharing an expiry collapse to one
    rows, prev_d, prev_tv = [], today, 0.0
    for d in exp:
        n = (d - today).days
        tv = daily_vols[d] ** 2 * n / 365.0
        days = [prev_d + timedelta(days=i) for i in range(1, (d - prev_d).days + 1)]
        base = [day_weight(x, ccys, w, holidays, {}) for x in days]
        rows.append({"date": d, "vol": daily_vols[d], "fwd_var": tv - prev_tv,
                     "cal_days": len(days), "base_sum": sum(base), "base_expiry": base[-1]})
        prev_d, prev_tv = d, tv
    def reference(rs):
        """forward variance of a single normal business day (median)"""
        singles = sorted(r["fwd_var"] for r in rs if r["cal_days"] == 1 and abs(r["base_sum"] - 1) < 1e-9)
        if singles:
            return singles[len(singles) // 2]
        tot_b = sum(r["base_sum"] for r in rs)
        return sum(r["fwd_var"] for r in rs) / tot_b if tot_b else 0.0

    global_ref = reference(rows)
    bounds = sorted(p for p in (pillars or []) if p > today)
    seg_of = lambda d: next((i for i, p in enumerate(bounds) if d <= p), len(bounds))
    segs: dict[int, list] = {}
    for r in rows:
        r["segment"] = seg_of(r["date"])
        segs.setdefault(r["segment"], []).append(r)
    seg_ref = {}
    for k, rs in segs.items():
        has_normal = any(r["cal_days"] == 1 and abs(r["base_sum"] - 1) < 1e-9 for r in rs)
        seg_ref[k] = reference(rs) if has_normal or len(rs) > 1 else global_ref
    ref = global_ref
    warnings, events = [], []
    for r in rows:
        ref = seg_ref[r["segment"]]
        r["fwd_vol"] = (max(r["fwd_var"], 0) * 365.0 / r["cal_days"]) ** 0.5
        if r["fwd_var"] < 0:
            warnings.append(f"{r['date']}: negative forward variance (calendar arbitrage in dailies)")
        ev = (r["fwd_var"] / ref - r["base_sum"]) if ref > 0 else 0.0
        if ev < -r["base_expiry"]:
            warnings.append(f"{r['date']}: implied weight below zero - clamped")
            ev = -r["base_expiry"]
        r["implied_event"] = ev
        r["implied_weight"] = r["base_expiry"] + ev
        if abs(ev) >= min_event:
            events.append({"date": r["date"].isoformat(), "weight": round(ev, 2)})
    return {"rows": rows, "ref_var": global_ref, "events": events, "warnings": warnings}


# ---- external quotes on test dates -> event weights --------------------------

CHANGE_COST = (0.005 / 0.1) ** 2      # best fit: a weight change of 0.1 weighs like a 0.005 vol gap


def calibrate_to_quotes(pair: str, atm_by_tenor: dict[str, float], today: date,
                        quotes: dict[date, float], weights: dict | None,
                        holidays: dict[str, set], floor: bool = False) -> dict:
    """Event weights that make our ATM follow external quotes, at a shift.

    quotes: expiry -> ATM mid from an outside platform (e.g. a tier-1 bank's
    prices for every day of the next weeks, or around an event). The level
    stays with the ATM marks: where a quoted date is a tenor expiry, the shift
    is our mark minus their mid there; between such pillars it is interpolated
    linearly in calendar days (flat beyond them), and without a quoted pillar
    it is the shift at the first quoted date. The targets are their mids plus
    the shift. Between each two consecutive quoted expiries one date takes
    the weight: the one with the biggest event weight, else the later expiry.

    floor=False: exact fit. The forward variance between each two quoted
    expiries is matched by bisection on that date's weight (it rises with
    it), sweeping again because dates between the same two marked tenors
    share their normalisation. Weights may go negative.
    floor=True: no event weight below zero, so the fit is a best fit: least
    squares of the vol gaps at the quoted dates plus a small penalty for
    moving a weight away from its current value (CHANGE_COST: 0.1 of weight
    costs as much as a 0.005 vol gap), so that rounding in the quotes doesn't
    spread weight over plain days. Coordinate descent from the exact fit with
    its negative weights set to zero.
    """
    w = normalise_weights(weights)
    ccys = split_pair(pair)
    ev_total: dict[date, float] = {}
    labels: dict[date, list] = {}
    for ev in w.get("events", []):
        d = date.fromisoformat(ev["date"])
        ev_total[d] = ev_total.get(d, 0.0) + float(ev["weight"])
        labels.setdefault(d, []).append(ev.get("desc") or "")
    ext = sorted((d, v) for d, v in quotes.items() if d > today and v and v > 0)
    warnings: list[str] = []
    tdates = tenor_dates(pair, today, holidays, list(atm_by_tenor))
    pillar = {tdates[t]: t for t, v in atm_by_tenor.items() if v is not None}
    if not pillar:
        return {"intervals": [], "events": [], "warnings": ["No ATM marks to interpolate"], "anchors": []}
    anchors = [(d, atm_by_tenor[pillar[d]] - v) for d, v in ext if d in pillar]   # our mark - their mid
    if not anchors and ext:
        first = interpolate_atm(pair, atm_by_tenor, today, [ext[0][0]], w, holidays).get(ext[0][0])
        anchors = [(ext[0][0], first - ext[0][1])] if first is not None else []
        if len(ext) > 1 and anchors:
            warnings.append(f"No tenor expiry among the quoted dates: shift {anchors[0][1]:+.3f} taken at "
                            f"{ext[0][0]} (quote a pillar date to set it from your marks)")

    def shift(d: date) -> float:
        if not anchors:
            return 0.0
        if d <= anchors[0][0]:
            return anchors[0][1]
        for (d0, s0), (d1, s1) in zip(anchors, anchors[1:]):
            if d <= d1:
                return s0 + (s1 - s0) * (d - d0).days / (d1 - d0).days
        return anchors[-1][1]

    qs = [(d, v + shift(d)) for d, v in ext]
    jobs = []
    for (a, va), (b, vb) in zip(qs, qs[1:]):
        if a in pillar and b in pillar:
            continue                                   # both levels are marks: nothing to fit in between
        target = (vb ** 2 * (b - today).days - va ** 2 * (a - today).days) / 365.0
        if target <= 0 and not floor:
            warnings.append(f"{a} → {b}: the quotes imply negative forward variance; skipped")
            continue
        inside = [a + timedelta(days=i) for i in range(1, (b - a).days + 1)]
        e = max(inside, key=lambda d: (ev_total.get(d, 0.0), d))
        if ev_total.get(e, 0.0) <= 0:
            e = b
        jobs.append({"from": a, "to": b, "date": e, "target": target})
    if not jobs:
        return {"intervals": [], "events": [], "warnings": warnings or ["Quote at least two consecutive test dates"],
                "anchors": []}

    # The interpolation (as interpolate_atm) on the days up to the last quote - or the marked
    # tenor after it - with the solved dates' weights as a vector: fast enough for the fit.
    pdates = sorted(pillar)
    last = qs[-1][0]
    horizon = next((p for p in pdates if p >= last), last)
    H = (horizon - today).days
    base = [0.0] + [day_weight(today + timedelta(days=n), ccys, w, holidays, {}) for n in range(1, H + 1)]
    fixed = [b + ev_total.get(today + timedelta(days=n), 0.0) if n else 0.0 for n, b in enumerate(base)]
    knots_in = [((p - today).days, atm_by_tenor[pillar[p]] ** 2 * (p - today).days / 365.0)
                for p in pdates if (p - today).days <= H]
    jn = [(j["date"] - today).days for j in jobs]
    qn = [(d - today).days for d, _ in qs]
    qi = {d: i for i, (d, _) in enumerate(qs)}

    def vols(xv: list[float]) -> list[float]:
        dw = fixed[:]
        for n, v in zip(jn, xv):
            dw[n] = base[n] + v
        cum = [0.0] * (H + 1)
        for n in range(1, H + 1):
            cum[n] = cum[n - 1] + dw[n]
        knots = [(0.0, 0.0)] + [(cum[n], var) for n, var in knots_in]
        out = []
        for n in qn:
            tau = cum[n]
            for (t0, w0), (t1, w1) in zip(knots, knots[1:]):
                if tau <= t1:
                    var = w0 + (0.0 if t1 == t0 else (tau - t0) / (t1 - t0)) * (w1 - w0)
                    break
            else:
                (t0, w0), (t1, w1) = knots[-2] if len(knots) > 1 else (0.0, 0.0), knots[-1]
                var = w1 + (tau - t1) * (w1 - w0) / (t1 - t0) if t1 > t0 else w1
            out.append(math.sqrt(max(var, 0.0) * 365.0 / n))
        return out

    def fwd_var(vs: list[float], j: dict) -> float:
        a, b = j["from"], j["to"]
        return (vs[qi[b]] ** 2 * (b - today).days - vs[qi[a]] ** 2 * (a - today).days) / 365.0

    x = [ev_total.get(j["date"], 0.0) for j in jobs]
    vs0 = vols(x)
    before = [fwd_var(vs0, j) for j in jobs]
    hi_x = 50.0
    lows = [-base[n] for n in jn]                        # the day's weight can't go below zero
    clamp = [None] * len(jobs)
    for _ in range(30):                                  # exact fit
        moved = 0.0
        for k, j in enumerate(jobs):
            def g(v):
                xv = x[:]; xv[k] = v
                return fwd_var(vols(xv), j) - j["target"]
            lo, hi = lows[k], hi_x
            if g(lo) >= 0:
                new, clamp[k] = lo, "low"
            elif g(hi) <= 0:
                new, clamp[k] = hi, "high"
            else:
                clamp[k] = None
                for _ in range(50):
                    mid = (lo + hi) / 2
                    lo, hi = (mid, hi) if g(mid) < 0 else (lo, mid)
                new = (lo + hi) / 2
            moved = max(moved, abs(new - x[k]))
            x[k] = new
        if moved < 1e-5:
            break

    # Between two marked tenors the interpolation only sees each day's share of the weighted
    # time, so when every weighted day of such a segment is being solved, scaling them all
    # fits the quotes just as well. Fix the scale as the dailies calibration does: the median
    # plain weekday (no event before) keeps its base weight.
    bounds = [0] + [n for n, _ in knots_in]
    for n0, n1 in zip(bounds, bounds[1:]):
        ks = [k for k, n in enumerate(jn) if n0 < n <= n1]
        if not ks:
            continue
        solved = {jn[k] for k in ks}
        pinned = [n for n in range(n0 + 1, n1 + 1) if n not in solved and fixed[n] > 1e-12]
        plain = sorted((base[jn[k]] + x[k]) / base[jn[k]] for k in ks
                       if base[jn[k]] > 0 and ev_total.get(jobs[k]["date"], 0.0) <= 0 and jobs[k]["date"].weekday() < 5)
        if pinned or not plain or plain[len(plain) // 2] <= 1e-9:
            continue
        m = plain[len(plain) // 2]
        for k in ks:
            x[k] = (base[jn[k]] + x[k]) / m - base[jn[k]]

    targets = [v for _, v in qs]
    free = [i for i, (d, _) in enumerate(qs) if d not in pillar]      # pillar levels are the marks anyway

    x0 = [ev_total.get(j["date"], 0.0) for j in jobs]   # the weights before calibrating

    def sse(xv: list[float]) -> float:
        vs = vols(xv)
        return sum((vs[i] - targets[i]) ** 2 for i in free) + \
            CHANGE_COST * sum((v - v0) ** 2 for v, v0 in zip(xv, x0))

    held = 0
    if floor:                                            # best fit with no event weight below zero
        x = [max(v, 0.0) for v in x]
        gr = (math.sqrt(5) - 1) / 2
        for _ in range(40):
            moved = 0.0
            for k in range(len(jobs)):
                lo, hi = 0.0, max(2 * x[k] + 2.0, 4.0)
                f = lambda v: sse(x[:k] + [v] + x[k + 1:])
                if f(0.0) <= f(1e-6):                     # rises off zero: stays at zero
                    new = 0.0
                else:
                    while f(hi) < f(hi * 0.9) and hi < hi_x:
                        hi = min(hi * 2, hi_x)
                    c, d = hi - gr * (hi - lo), lo + gr * (hi - lo)
                    fc, fd = f(c), f(d)
                    for _ in range(40):
                        if fc < fd:
                            hi, d, fd = d, c, fc
                            c = hi - gr * (hi - lo); fc = f(c)
                        else:
                            lo, c, fc = c, d, fd
                            d = lo + gr * (hi - lo); fd = f(d)
                    new = (lo + hi) / 2
                moved = max(moved, abs(new - x[k]))
                x[k] = new
            if moved < 1e-4:
                break
        held = sum(1 for v in x if v <= 1e-6)

    vs1 = vols(x)
    gaps = [(vs1[i] - targets[i], qs[i][0]) for i in free]
    worst = max(gaps, key=lambda g: abs(g[0])) if gaps else (0.0, None)
    fit = {"max_gap": round(abs(worst[0]), 4), "worst": worst[1].isoformat() if worst[1] else None,
           "rms": round(math.sqrt(sum(g * g for g, _ in gaps) / len(gaps)), 4) if gaps else 0.0,
           "floor": floor, "held_at_zero": held}
    intervals, events = [], []
    for k, j in enumerate(jobs):
        e, n = j["date"], (j["to"] - j["from"]).days
        fv_vol = lambda fv: (max(fv, 0) * 365.0 / n) ** 0.5
        if not floor and clamp[k] == "low":
            warnings.append(f"{j['from']} → {j['to']}: the quoted jump is smaller than a day without events allows; "
                            f"weight {e} set to its minimum")
        elif clamp[k] == "high" or x[k] >= hi_x - 1e-6:
            warnings.append(f"{j['from']} → {j['to']}: the quoted jump is too big for the ATM marks around it "
                            f"(check the marked tenors); weight capped at {hi_x:g}")
        desc = ", ".join(l for l in labels.get(e, []) if l) or "Dummy"
        intervals.append({"from": j["from"].isoformat(), "to": j["to"].isoformat(), "date": e.isoformat(),
                          "desc": desc, "ext_fwd": fv_vol(j["target"]), "fwd_before": fv_vol(before[k]),
                          "fwd_after": fv_vol(fwd_var(vs1, j)), "weight_before": round(ev_total.get(e, 0.0), 4),
                          "weight": round(x[k], 2)})
        events.append({"date": e.isoformat(), "desc": desc, "weight": round(x[k], 2)})
    if floor and held:
        warnings.append(f"{held} day(s) held at weight 0: the quotes ask for less there (rounding in the quotes, "
                        f"or a quiet day); best fit within {fit['max_gap']:.3f} vol")
    return {"intervals": intervals, "events": events, "warnings": warnings, "fit": fit,
            "anchors": [{"date": d.isoformat(), "tenor": pillar.get(d), "shift": round(sv, 4)} for d, sv in anchors]}

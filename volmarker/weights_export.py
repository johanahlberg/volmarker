"""Event weights to Fenics (XML poster) and Front Arena (event files).

A port of the desk's Excel weight workbook (WeightExporter / LoadWeights):

  Fenics       one gfi_message per pair, action load_events / WEIGHT_FEED,
               posted as  xml=<url-encoded message>  to <server>/xmlposter.
               It carries the 7 weekday weights, the holiday base weight of
               each currency (FirstCcy = ccy2, SecondCcy = ccy1) and the
               events. Fenics computes  weekday x holidays + events,  so an
               event on a holiday of its own currency is sent as a Holiday
               weight  h + w / (weekday x other holiday)  instead.
  Front Arena  FA_FX/<CCY1><CCY2>_events.txt   ccy,date,name,weight  per expiry date
               FA_WS/<CCY1><CCY2>_events.txt   the same moved to the business day
               before, weight (w + base) / base with base = holiday factor.

Event weights come from the pair's effective weights (desk defaults plus the
pair's own events). Events with weight 0 are sent to Fenics and FA_FX too
(Fenics doubles as the desk's overview of what is coming), not to FA_WS.
Each is named after the biggest default event of its currency that day.

Fenics shows the events in a calendar per currency, not per pair. A pair on another
cut than the desk's standard NYC (e.g. USDCNH on TOK) has some events on a later
expiry than the NYC pairs, so the same USD event would be listed on two days. In the
Fenics message, the share of the weight that the pair's cut moves is therefore filed
under the pair's unaligned currency (the non-G10 one: TRY in USDTRY and TRYCHF, CNH in
USDCNH; if both or neither are, the non-USD one), named
"<CCY> <event> (<cut>)", e.g. "USD Change in Nonfarm Payrolls (TOK)" under CNH. A moved
event of the unaligned currency itself (TRY's repo rate on USDTRY, LDN) stays under
that currency with its own name; nothing moved ever goes to USD's calendar. The weights are unchanged; Front Arena is per pair
and gets the events as they are. Config weights_export.cut_events_other_ccy = false
switches this off (should Fenics handle cuts itself one day).
"""

from __future__ import annotations

import hashlib
import json
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta
from decimal import Decimal
from xml.sax.saxutils import escape, quoteattr

from .calendar import WEEKDAYS
from .conventions import split_pair


def _name(ev: dict) -> str:
    """The day's main event, as the Excel workbook names it: no currency prefix, no "+2"."""
    desc, ccy = ((ev.get("parts") or [{}])[0].get("desc") or ev.get("desc") or ""), ev.get("ccy") or ""
    desc = re.sub(r" \+\d+$", "", desc)
    return desc[len(ccy) + 1:] if ccy and desc.startswith(ccy + " ") else desc


def _events(pair: str, weights: dict, today: date) -> list[dict]:
    c1, _ = split_pair(pair)
    out = []
    for e in weights["events"]:
        d = date.fromisoformat(e["date"])
        if d > today:
            out.append({"date": d, "ccy": e.get("ccy") or c1, "name": _name(e), "weight": float(e["weight"]),
                        "parts": e.get("parts") or []})
    return sorted(out, key=lambda e: e["date"])


def fenics_items(pair: str, weights: dict, holidays: dict[str, set], today: date) -> list[dict]:
    """Events as Fenics wants them: plain events, or holiday weights on a
    holiday of the event's own currency."""
    c1, c2 = split_pair(pair)
    hol = {c1: weights["holiday1"], c2: weights["holiday2"]}
    out = []
    evs = _events(pair, weights, today)
    if weights.get("cut_events_other_ccy", True):      # config weights_export.cut_events_other_ccy
        evs = _currency_calendar(pair, evs, weights.get("cut") or "NYC")
    for e in evs:
        c, other = e["ccy"], (c2 if e["ccy"] == c1 else c1)
        wd = weights["weekdays"][e["date"].weekday()]
        h_other = hol[other] if e["date"] in holidays.get(other, ()) else 1.0
        if e["date"] in holidays.get(c, ()) and wd * h_other > 0:
            out.append(dict(e, type="Holiday", value=hol[c] + e["weight"] / (wd * h_other)))
        else:
            out.append(dict(e, type="Event", value=e["weight"]))
    return out


G10 = {"USD", "EUR", "JPY", "GBP", "CHF", "AUD", "NZD", "CAD", "NOK", "SEK", "DKK"}


def unaligned_ccy(pair: str) -> str:
    """The currency a pair on another cut than NYC is on that cut for, whose Fenics calendar
    may follow the cut; the other one keeps the NYC calendar. The non-G10 one (TRY in USDTRY,
    EURTRY and TRYCHF; CNH in USDCNH); if both or neither are, the non-USD one, else the second."""
    c1, c2 = split_pair(pair)
    for pool in ([c for c in (c1, c2) if c not in G10], [c for c in (c1, c2) if c != "USD"]):
        if len(pool) == 1:
            return pool[0]
    return c2


def _currency_calendar(pair: str, events: list[dict], cut: str) -> list[dict]:
    """The events as Fenics' per-currency calendar should list them: the share of an
    event's weight that the pair's cut moves off the NYC expiry goes under the pair's
    unaligned currency (in proportion to the default weights of the moved releases), merged
    with what that currency already has on the day. A moved event of the unaligned currency
    itself stays where it is, under its own name: never in the aligned currency's calendar."""
    c1, c2 = split_pair(pair)
    target = unaligned_ccy(pair)
    strip = lambda s: re.sub(r" \+\d+$", "", s or "")
    by: dict[tuple, dict] = {}
    def add(d, ccy, name, w):
        x = by.get((d, ccy))
        if x is None:
            by[(d, ccy)] = {"date": d, "ccy": ccy, "name": name, "weight": w}
        else:
            x["name"], x["weight"] = f'{x["name"]} + {name}', x["weight"] + w
    size = lambda ps: sum(abs(p["weight"]) for p in ps)
    later = []                     # the moved shares, after the day's own events (named first)
    for e in events:
        moved = [p for p in e["parts"] if p.get("moved")]
        if not moved or e["ccy"] == target:
            add(e["date"], e["ccy"], e["name"], e["weight"])
            continue
        kept = [p for p in e["parts"] if not p.get("moved")]
        share = size(moved) / size(e["parts"]) if size(e["parts"]) else len(moved) / len(e["parts"])
        if kept:
            top = max(kept, key=lambda p: p["weight"])
            add(e["date"], e["ccy"], _name({"desc": top["desc"], "ccy": e["ccy"]}), e["weight"] * (1 - share))
        top = max(moved, key=lambda p: p["weight"])
        later.append((e["date"], target, f'{strip(top["desc"])} ({cut})', e["weight"] * share))
    for x in later:
        add(*x)
    order = {c1: 0, c2: 1}
    return sorted(by.values(), key=lambda x: (x["date"], order.get(x["ccy"], 2)))


def fenics_xml(pair: str, weights: dict, holidays: dict[str, set], today: date,
               user: str, password: str, now: datetime | None = None, as_pair: str | None = None) -> str:
    """as_pair: the same weights under another name (config fenics_copies, XAUCHF as
    XGOCHF): events and holidays are the pair's, only its currency codes change."""
    c1, c2 = split_pair(pair)
    rename = dict(zip((c1, c2), split_pair(as_pair))) if as_pair else {}
    cc = lambda c: rename.get(c, c)
    c1, c2 = cc(c1), cc(c2)
    label = f"{c1}/{c2}"                 # node names as the workbook writes them ("EUR/USD Weights")
    now = (now or datetime.now()).astimezone()
    # like VBA Format(x, "0.0000000000000000"): 15 significant digits, so 1.4 stays 1.4000000000000000
    v = lambda x: str(Decimal(f"{x:.15g}").quantize(Decimal("1e-16")))
    L = ['<?xml version="1.0" encoding="UTF-8"?>', '<gfi_message version="2.0">', " <header>",
         "  <transactionId>10001</transactionId>",
         f"  <timestamp>{now.isoformat(timespec='seconds')}</timestamp>",
         f"  <username>{escape(user)}</username>", f"  <password>{escape(password)}</password>",
         " </header>", " <body>",
         '  <action name = "load_events" function = "WEIGHT_FEED" version = "1.0">',
         '   <option name = "data" ref = "data1"/>', "  </action>",
         '  <data name = "data1" format = "NAME_VALUE">',
         f'   <node name = "{label} Weights">',
         f'    <field name = "Currency" value = "{c1}"/>', f'    <field name = "CtrCcy" value = "{c2}"/>']
    for day, w in zip(WEEKDAYS, weights["weekdays"]):
        L += [f'    <node name = "Add weekday weight {day} for {label}">',
              '     <field name = "EventType" value = "Default"/>',
              f'     <field name = "EventDesc" value = "{day}"/>',
              f'     <field name = "Value" value = "{v(w)}"/>', "    </node>"]
    for which, ccy, w in (("FirstCcy", c2, weights["holiday2"]), ("SecondCcy", c1, weights["holiday1"])):
        L += [f'    <node name = "Add holiday base weight {which} for {label}">',
              f'     <field name = "Country" value = "{ccy}"/>',
              '     <field name = "EventType" value = "Default"/>',
              f'     <field name = "EventDesc" value = "{which}"/>',
              f'     <field name = "Value" value = "{v(w)}"/>', "    </node>"]
    for e in fenics_items(pair, weights, holidays, today):
        e = dict(e, ccy=cc(e["ccy"]))
        what = "Add event weight on holiday" if e["type"] == "Holiday" else "Add event weight"
        node = f'{what} {e["date"].isoformat()} {e["ccy"]} {e["name"]} to {label}'
        L += [f"    <node name = {quoteattr(node)}>",
              f'     <field name = "Country" value = "{e["ccy"]}"/>',
              f'     <field name = "Date" value = "{e["date"].strftime("%m/%d/%Y")}"/>',
              f'     <field name = "EventType" value = "{e["type"]}"/>',
              f'     <field name = "EventDesc" value = {quoteattr(e["name"])}/>',
              f'     <field name = "Value" value = "{v(e["value"])}"/>', "    </node>"]
    L += ["   </node>", "  </data>", " </body>", "</gfi_message>"]
    return "\r\n".join(L) + "\r\n"


def _one_per_day(evs: list[dict], ccy_in_name: bool) -> dict[date, dict]:
    """Front Arena takes one event per day: the day's events (both currencies) added
    up, under the currency and name of the biggest one."""
    days: dict[date, dict] = {}
    for e in evs:
        x = days.setdefault(e["date"], {"weight": 0.0, "top": None})
        x["weight"] += e["weight"]
        if x["top"] is None or e["weight"] > x["top"]["weight"]:
            x["top"] = e
    return {d: {"ccy": x["top"]["ccy"], "weight": x["weight"],
                "name": f'{x["top"]["ccy"]} {x["top"]["name"]}' if ccy_in_name else x["top"]["name"]}
            for d, x in days.items()}


def frontarena_lines(pair: str, weights: dict, holidays: dict[str, set], today: date,
                     date_format: str, fa_ccy: dict | None = None) -> tuple[list[str], list[str]]:
    """(FA_FX lines, FA_WS lines); currencies in Front Arena's codes (fa_ccy, e.g. CNH -> CNY).
    One line per day in both: Front Arena can't take two events (one per currency) on a day."""
    c1, c2 = split_pair(pair)
    fa = lambda c: (fa_ccy or {}).get(c, c)
    evs = [dict(e, ccy=fa(e["ccy"])) for e in _events(pair, weights, today)]
    fx = [f'{x["ccy"]},{d.strftime(date_format)},{x["name"]},{x["weight"]:g}'
          for d, x in sorted(_one_per_day(evs, False).items())]
    moved = []
    for e in evs:
        if abs(e["weight"]) < 1e-12:               # a weight file: a zero adds nothing
            continue
        d = e["date"] - timedelta(days=1)          # the business day before
        while d.weekday() >= 5:
            d -= timedelta(days=1)
        if d >= today:
            moved.append(dict(e, date=d))
    out_ws = []
    for d, x in sorted(_one_per_day(moved, True).items()):
        base = 1.0
        for i, c in enumerate((c1, c2), start=1):
            if d in holidays.get(c, ()):
                base *= weights[f"holiday{i}"]
        w = (x["weight"] + base) / base if base else x["weight"]
        out_ws.append(f'{x["ccy"]},{d.strftime(date_format)},{x["name"]},{w:g}')
    return fx, out_ws


def fingerprint(pair: str, weights: dict, holidays: dict[str, set], today: date) -> str:
    """Changes whenever what would be sent changes (weights, defaults, calendar)."""
    items = [(e["date"].isoformat(), e["ccy"], e["type"], round(e["value"], 10))
             for e in fenics_items(pair, weights, holidays, today)]
    blob = json.dumps([weights["weekdays"], weights["holiday1"], weights["holiday2"], items])
    return hashlib.sha1(blob.encode()).hexdigest()[:12]


def poster_url(server: str) -> str:
    """<server>/xmlposter, also when the setting already ends in /xmlposter (copied from a browser)."""
    u = (server or "").strip().rstrip("/")
    if u.lower().endswith("/xmlposter"):
        u = u[: -len("/xmlposter")]
    return u + "/xmlposter"


class FenicsRefused(Exception):
    """Fenics was reached but answered with an HTTP error status; .body is its answer."""
    def __init__(self, msg: str, body: str = ""):
        super().__init__(msg)
        self.body = body


def post(url: str, xml: str, timeout: float = 20) -> str:
    """POST the message the way the Excel macro does: form field xml=...
    Raises FenicsRefused for an HTTP error status, OSError when Fenics cannot be reached."""
    body = ("xml=" + urllib.parse.quote_plus(xml)).encode("ascii")
    req = urllib.request.Request(poster_url(url), data=body, method="POST",
                                 headers={"Content-Type": "application/x-www-form-urlencoded"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as e:
        try:
            text = e.read().decode("utf-8", "replace")
        except Exception:
            text = ""
        raise FenicsRefused(f"HTTP {e.code} {e.reason}" + (f": {_gist(text)}" if text.strip() else ""), text) from e


def _gist(text: str, n: int = 200) -> str:
    """The readable text of an answer (tags stripped), shortened."""
    t = " ".join(re.sub(r"<[^>]*>", " ", text).split())
    return t if len(t) <= n else t[: n - 1] + "…"


def response_problem(text: str) -> str | None:
    """None when Fenics confirmed the weights, else what is wrong with its answer.

    A good answer, as saved in the Excel workbook:
      <gfi_message ...><body><response name="load_events" function="WEIGHT_FEED" ...>
        <option name="Response:" value="Weights imported successfully." /></response>...
    The workbook only looks for "Error" in the answer; here anything but that
    confirmation is a failure (an empty answer, a login or proxy page, another message)."""
    t = (text or "").strip()
    if not t:
        return "empty answer"
    try:
        root = ET.fromstring(t.encode("utf-8"))
    except ET.ParseError:
        return f"not a Fenics answer: {_gist(t)}"
    said = [o.get("value", "") for o in root.iter("option") if (o.get("name") or "").lower().startswith("response")]
    said_txt = " ".join(s for s in said if s) or _gist(t)
    if "error" in t.lower():
        return said_txt
    confirmed = any(r.get("name") == "load_events" for r in root.iter("response")) and \
        any("success" in s.lower() for s in said)
    return None if confirmed else f"no confirmation from Fenics: {said_txt}"

import copy
import csv
import json
import math
import os
import tempfile
import unittest
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from volmarker.calendar import calibrate_to_quotes, cumulative_weights, interpolate_atm, tenor_dates
from volmarker.conventions import TENORS
from volmarker.derived import cross_vol, implied_corr, orientation, upgrade_corr
from volmarker.service import STATE_KEYS, Service
from volmarker.store import ConflictError, Store
from volmarker.surface import calibrate, check_surface, clean_state, new_state, resolve
from tests.test_weights_response import FENICS_OK


def flat_state(pair, atm, **kw):
    s = new_state(pair)
    for t in TENORS:
        s["tenors"][t]["atm"] = atm
        s["tenors"][t].update(kw)
    return clean_state(s)


class TestTriangle(unittest.TestCase):
    def test_orientation(self):
        self.assertEqual(orientation("EURCHF", "EURUSD", "USDCHF"), (1, 1))
        self.assertEqual(orientation("AUDCHF", "AUDUSD", "USDCHF"), (1, 1))
        self.assertEqual(orientation("NOKSEK", "EURSEK", "EURNOK"), (1, -1))
        self.assertEqual(orientation("CHFJPY", "USDCHF", "USDJPY"), (-1, 1))
        with self.assertRaises(ValueError):
            orientation("EURCHF", "AUDUSD", "USDJPY")

    def test_round_trip(self):
        v = cross_vol(7.0, 6.5, 0.6)
        self.assertAlmostEqual(implied_corr(v, 7.0, 6.5), 0.6)

    def test_triangle_corr_as_in_excel(self):
        # Excel: sqrt(v1^2 + v2^2 - 2 v1 v2 rho) whatever way the bases are quoted
        self.assertAlmostEqual(cross_vol(7.0, 7.5, 0.9), math.sqrt(49 + 56.25 - 2 * 0.9 * 7 * 7.5))
        self.assertAlmostEqual(implied_corr(10.0, 10.5, 10.95), 0.566, places=3)   # AUDCHF O/N: positive

    def test_old_versions_upgrade_to_triangle_corr(self):
        rec = {"pair": "AUDCHF", "bases": ["AUDUSD", "USDCHF"], "tenors": {"ON": {"corr": -0.566}, "1W": {"corr": None}}}
        upgrade_corr(rec)
        self.assertEqual((rec["tenors"]["ON"]["corr"], rec["corr_conv"]), (0.566, "triangle"))
        upgrade_corr(rec)                                       # only once
        self.assertEqual(rec["tenors"]["ON"]["corr"], 0.566)
        rec = {"pair": "NOKSEK", "bases": ["EURSEK", "EURNOK"], "tenors": {"ON": {"corr": 0.9}}}
        self.assertEqual(upgrade_corr(rec)["tenors"]["ON"]["corr"], 0.9)   # s1 * s2 = -1: same number


class TestSurface(unittest.TestCase):
    def test_wings_and_skew(self):
        s = flat_state("EURUSD", 7.0, spread=0.4, rr25=-0.5, rr10f=2.0, bf25=0.2, bf10f=3.0)
        s["tenors"]["1M"].update(skew_atm=0.1, skew_rr=-0.2)
        r = resolve(s)["1M"]
        self.assertAlmostEqual(r["mid"]["rr10"], -1.0)
        self.assertAlmostEqual(r["mid"]["bf10"], 0.6)
        self.assertAlmostEqual(r["quoted"]["atm_bid"], 6.9)
        self.assertAlmostEqual(r["quoted"]["atm_offer"], 7.3)
        self.assertAlmostEqual(r["quoted"]["rr10"], -1.4)
        # expired skew is ignored
        s["skew_expiry"] = "2000-01-01T00:00:00+00:00"
        r = resolve(s)["1M"]
        self.assertAlmostEqual(r["quoted"]["atm"], 7.0)

    def test_bf_skew_on_10d_and_own_wing_skews(self):
        s = flat_state("EURUSD", 7.0, rr25=-0.5, rr10f=2.0, bf25=0.2, bf10f=4.0, skew_rr=0.1, skew_bf10=0.2)
        q = resolve(s)["1M"]["quoted"]
        self.assertAlmostEqual(q["rr25"], -0.4)
        self.assertAlmostEqual(q["rr10"], -1.0 + 0.2)            # 25D RR skew x factor
        self.assertAlmostEqual(q["bf10"], 0.8 + 0.2)             # typed on the 10D BF
        self.assertAlmostEqual(q["bf25"], 0.2 + 0.05)            # 10D BF skew / factor
        # own skews are dropped without skew_wings ...
        s["tenors"]["1M"].update(skew_rr10=0.5, skew_bf25=0.0)
        s2 = clean_state(s)
        self.assertIsNone(s2["tenors"]["1M"]["skew_rr10"])
        self.assertAlmostEqual(resolve(s2)["1M"]["quoted"]["rr10"], -0.8)
        # ... and used with it (an own 0 is a value, not "follow")
        s["skew_wings"] = True
        q = resolve(clean_state(s))["1M"]["quoted"]
        self.assertAlmostEqual(q["rr10"], -1.0 + 0.5)
        self.assertAlmostEqual(q["bf25"], 0.2)
        self.assertAlmostEqual(q["bf10"], 1.0)
        self.assertAlmostEqual(q["rr25"], -0.4)

    def test_old_bf_skew_quotes_the_same(self):
        # before 2026-12 the BF skew was on the 25D and the 10D got it x factor
        s = flat_state("EURUSD", 7.0, bf25=0.2, bf10f=3.0)
        old = copy.deepcopy(s)
        for r in old["tenors"].values():
            r.pop("skew_bf10"); r.pop("skew_rr10"); r.pop("skew_bf25")
            r["skew_bf"] = 0.1
        for rec in (old, clean_state(old)):                      # raw from the history, and cleaned
            q = resolve(rec)["1M"]["quoted"]
            self.assertAlmostEqual(q["bf25"], 0.3)
            self.assertAlmostEqual(q["bf10"], 0.6 + 0.3)
        self.assertAlmostEqual(clean_state(old)["tenors"]["1M"]["skew_bf10"], 0.3)

    def test_factor_lock(self):
        s = flat_state("EURUSD", 7.0, rr25=-0.5, rr10f=2.0)
        self.assertAlmostEqual(s["tenors"]["1M"]["rr10"], -1.0)   # locked by default
        # unlocked: type the 10D quote, factor is calibrated
        s["lock_rr10f"] = False
        s["tenors"]["1M"]["rr10"] = -1.2
        s = clean_state(s)
        self.assertAlmostEqual(s["tenors"]["1M"]["rr10f"], 2.4)
        # unlocked: moving the 25D keeps the 10D quote, factor moves
        s["tenors"]["1M"]["rr25"] = -0.6
        s = clean_state(s)
        self.assertAlmostEqual(s["tenors"]["1M"]["rr10"], -1.2)
        self.assertAlmostEqual(s["tenors"]["1M"]["rr10f"], 2.0)
        # 25D of zero: 10D kept, last factor kept
        s["tenors"]["1M"]["rr25"] = 0.0
        s = clean_state(s)
        self.assertAlmostEqual(s["tenors"]["1M"]["rr10"], -1.2)
        self.assertAlmostEqual(s["tenors"]["1M"]["rr10f"], 2.0)
        # locked again: 10D follows 25D x factor
        s["lock_rr10f"] = True
        s["tenors"]["1M"]["rr25"] = -0.5
        s = clean_state(s)
        self.assertAlmostEqual(s["tenors"]["1M"]["rr10"], -1.0)
        # BF lock is independent
        self.assertTrue(s["lock_bf10f"])
        self.assertAlmostEqual(resolve(s)["1M"]["mid"]["rr10"], -1.0)

    def test_calendar_arbitrage_flag(self):
        s = flat_state("EURUSD", 7.0)
        s["tenors"]["2M"]["atm"] = 4.0
        self.assertTrue(any("calendar arbitrage" in w for w in check_surface(s)))

    def test_calibrate(self):
        bases = {"EURUSD": flat_state("EURUSD", 7.0), "USDCHF": flat_state("USDCHF", 7.5)}
        s = new_state("EURCHF", "derived", ["EURUSD", "USDCHF"])
        s = calibrate(clean_state(s), bases, {t: 4.5 for t in TENORS})
        for t in TENORS:
            self.assertAlmostEqual(s["tenors"][t]["atm"], 4.5, places=5)
            self.assertGreater(s["tenors"][t]["corr"], 0)        # triangle correlation, as in Excel


class TestCalendar(unittest.TestCase):
    def test_weekday_and_holiday_weights(self):
        # Excel / Fenics model: weekday weight x holiday factors + events
        today = date(2026, 10, 18)  # Sunday
        hol = {"USD": {date(2026, 10, 21)}, "EUR": {date(2026, 10, 21), date(2026, 10, 23)}}
        w = {"weekdays": [1.05, 1, 1, 1, 1, 0, 0], "holiday1": 0.4, "holiday2": 0.5,
             "events": [{"date": "2026-10-23", "desc": "x", "weight": 0.8}]}
        cum = cumulative_weights("EURUSD", today, today + timedelta(days=7), w, hol)
        daily = [b - a for a, b in zip(cum, cum[1:])]
        # Mon 1.05, Tue 1, Wed both holidays 0.4*0.5, Thu 1, Fri EUR holiday + event 0.4+0.8, Sat 0, Sun 0
        for got, exp in zip(daily, [1.05, 1, 0.2, 1, 1.2, 0, 0]):
            self.assertAlmostEqual(got, exp)

    def test_legacy_weekend_factors(self):
        today = date(2026, 10, 19)  # Monday
        hol = {"USD": {date(2026, 10, 21)}}
        w = {"weekend1": 0.1, "weekend2": 0.1, "holiday1": 0.3, "holiday2": 0.3,
             "events": [{"date": "2026-10-22", "desc": "FOMC", "weight": 0.8}]}
        cum = cumulative_weights("EURUSD", today, today + timedelta(days=7), w, hol)
        daily = [b - a for a, b in zip(cum, cum[1:])]
        # Tue 1, Wed USD holiday 0.3, Thu FOMC 1.8, Fri 1, Sat 0.1, Sun 0.1, Mon 1
        for got, exp in zip(daily, [1, 0.3, 1.8, 1, 0.1, 0.1, 1]):
            self.assertAlmostEqual(got, exp)

    def test_interpolation_hits_pillars(self):
        today = date(2026, 10, 19)
        atm = {t: 7.0 + i * 0.1 for i, t in enumerate(TENORS)}
        td = tenor_dates("EURUSD", today, {})
        out = interpolate_atm("EURUSD", atm, today, list(td.values()), None, {})
        for t, d in td.items():
            self.assertAlmostEqual(out[d], atm[t], places=6)



class TestExpiryDates(unittest.TestCase):
    """Spot, forward value and expiry dates by the FX market convention."""
    D = staticmethod(lambda s: date.fromisoformat(s))

    def test_as_the_excel_workbook(self):        # fx_option_expiry in the weight workbook, 21 Oct 2026
        td = tenor_dates("EURUSD", date(2026, 10, 21), {})
        self.assertEqual({t: d.isoformat() for t, d in td.items() if t not in ("3Y", "4Y", "5Y")}, {
            "ON": "2026-10-22", "1W": "2026-10-28", "2W": "2026-11-04", "1M": "2026-11-19", "2M": "2026-12-21",
            "3M": "2027-01-21", "6M": "2027-04-21", "9M": "2027-07-21", "1Y": "2027-10-21", "2Y": "2028-10-19"})

    def test_metals_settle_on_their_loco(self):   # gold/silver loco London (GBP), PGMs loco Zurich (CHF)
        from volmarker.calendar import spot_date
        mon = date(2026, 11, 9)
        gbp, chf = {"GBP": {date(2026, 11, 10)}}, {"CHF": {date(2026, 11, 10)}}
        for pair in ("XAUUSD", "XAGUSD"):
            self.assertEqual(spot_date(pair, mon, gbp), date(2026, 11, 12))
            self.assertEqual(spot_date(pair, mon, chf), date(2026, 11, 11))
        for pair in ("XPTUSD", "XPDUSD"):
            self.assertEqual(spot_date(pair, mon, chf), date(2026, 11, 12))
            self.assertEqual(spot_date(pair, mon, gbp), date(2026, 11, 11))
        # a GBP holiday on the gold value date moves it too
        self.assertEqual(spot_date("XAUUSD", mon, {"GBP": {date(2026, 11, 11)}}), date(2026, 11, 12))

    def test_spot(self):
        from volmarker.calendar import spot_date
        mon = date(2026, 11, 9)
        self.assertEqual(spot_date("EURUSD", mon, {}), self.D("2026-11-11"))
        # a USD holiday tomorrow doesn't move it, a CHF holiday does
        self.assertEqual(spot_date("EURUSD", mon, {"USD": {self.D("2026-11-10")}}), self.D("2026-11-11"))
        self.assertEqual(spot_date("EURCHF", mon, {"CHF": {self.D("2026-11-10")}}), self.D("2026-11-12"))
        # a USD holiday on the value date moves it, crosses included
        self.assertEqual(spot_date("EURUSD", mon, {"USD": {self.D("2026-11-11")}}), self.D("2026-11-12"))
        self.assertEqual(spot_date("EURCHF", mon, {"USD": {self.D("2026-11-11")}}), self.D("2026-11-12"))
        # ILS like USD; Friday is a value day
        self.assertEqual(spot_date("USDILS", date(2026, 11, 11), {"ILS": {self.D("2026-11-12")}}), self.D("2026-11-13"))
        # T+1 pairs
        self.assertEqual(spot_date("USDCAD", mon, {}), self.D("2026-11-10"))
        self.assertEqual(spot_date("USDCAD", mon, {"CAD": {self.D("2026-11-10")}}), self.D("2026-11-11"))
        self.assertEqual(spot_date("USDTRY", date(2026, 11, 13), {}), self.D("2026-11-16"))   # Friday -> Monday

    def test_days_and_weeks_ignore_holidays(self):
        fri = date(2026, 10, 23)
        hol = {"USD": {self.D("2026-10-26"), self.D("2026-10-30")}}
        td = tenor_dates("EURUSD", fri, hol)
        self.assertEqual(td["ON"], self.D("2026-10-26"))          # Friday expires Monday, holiday or not
        self.assertEqual(td["1W"], self.D("2026-10-30"))

    def test_months_as_fx_forwards(self):
        # end of month: spot Fri 30 Oct is October's last value day -> delivery on November's last, Mon 30 Nov;
        # the expiry steps back two spot days to Thanksgiving, a USD holiday: allowed
        td = tenor_dates("EURUSD", date(2026, 10, 28), {"USD": {self.D("2026-11-26")}})
        self.assertEqual(td["1M"], self.D("2026-11-26"))
        # modified following: spot Thu 28 Jan + 1M = Sun 28 Feb -> Fri 26 Feb (Mon 1 Mar is next month)
        td = tenor_dates("EURUSD", date(2027, 1, 26), {})
        self.assertEqual(td["1M"], self.D("2027-02-24"))
        # a CHF holiday on the way back is skipped like a spot day: delivery Mon 23 Nov, Fri 20 Nov CHF holiday
        td = tenor_dates("EURCHF", date(2026, 10, 21), {"CHF": {self.D("2026-11-20")}})
        self.assertEqual(td["1M"], self.D("2026-11-18"))
        # T+1: one day back from delivery
        td = tenor_dates("USDCAD", date(2026, 10, 21), {})
        self.assertEqual(td["1M"], self.D("2026-11-20"))         # spot Thu 22 Oct -> delivery Mon 23 Nov -> Fri 20 Nov

class TestQuoteCalibration(unittest.TestCase):
    def test_recovers_event_weight_from_the_jump(self):
        today = date(2026, 10, 26)                       # Monday
        atm = {t: None for t in TENORS}
        atm.update({"1W": 6.8, "1M": 7.0, "2M": 7.2, "3M": 7.5, "6M": 7.8})
        ev = date(2026, 12, 3)                           # Thursday, between the 1M and 2M expiries
        truth = {"events": [{"date": ev.isoformat(), "weight": 2.0}]}
        before, after = date(2026, 12, 2), date(2026, 12, 4)
        q = interpolate_atm("EURUSD", atm, today, [before, ev, after], truth, {})
        # the bank's level is 0.1 higher than our marks: only the jump is matched
        quotes = {d: v + 0.1 for d, v in q.items()}
        res = calibrate_to_quotes("EURUSD", atm, today, quotes, {"events": []}, {})
        self.assertEqual(len(res["warnings"]), 1)
        self.assertIn("No tenor expiry", res["warnings"][0])      # shift taken at the first quoted date
        self.assertEqual([e["date"] for e in res["events"]], [ev.isoformat(), after.isoformat()])
        self.assertAlmostEqual(res["events"][0]["weight"], 2.0, delta=0.15)
        self.assertAlmostEqual(res["events"][1]["weight"], 0.0, delta=0.15)
        iv = res["intervals"][0]
        self.assertAlmostEqual(iv["fwd_after"], iv["ext_fwd"], places=4)

    def test_daily_fit_keeps_the_shift_at_the_pillars(self):
        today = date(2026, 10, 26)                       # Monday
        atm = {t: None for t in TENORS}
        atm.update({"1W": 6.8, "2W": 7.1, "1M": 7.0, "3M": 7.5})
        td = tenor_dates("EURUSD", today, {})
        truth = {"events": [{"date": "2026-11-05", "weight": 1.5}, {"date": "2026-11-06", "weight": 0.5}]}
        days = [td["1W"] + timedelta(days=i) for i in range((td["2W"] - td["1W"]).days + 1)]
        days = [d for d in days if d.weekday() < 5]
        model = interpolate_atm("EURUSD", atm, today, days, truth, {})
        quotes = {d: v + 0.03 for d, v in model.items()}  # the bank is 0.03 above us, pillars included
        res = calibrate_to_quotes("EURUSD", atm, today, quotes, {"events": []}, {})
        self.assertEqual([a["tenor"] for a in res["anchors"]], ["1W", "2W"])
        self.assertAlmostEqual(res["anchors"][0]["shift"], -0.03, places=6)
        got = {e["date"]: e["weight"] for e in res["events"]}
        self.assertAlmostEqual(got["2026-11-05"], 1.5, delta=0.02)
        self.assertAlmostEqual(got["2026-11-06"], 0.5, delta=0.02)
        self.assertTrue(all(abs(w) <= 0.02 for d, w in got.items() if d not in ("2026-11-05", "2026-11-06")))
        fitted = interpolate_atm("EURUSD", atm, today, days, {"events": res["events"]}, {})
        for d in days:
            self.assertAlmostEqual(fitted[d], quotes[d] - 0.03, delta=0.002)

    def test_no_negative_weights_is_a_best_fit(self):
        today = date(2026, 10, 26)
        atm = {t: None for t in TENORS}
        atm.update({"1W": 6.8, "2W": 7.1, "1M": 7.0, "2M": 7.3, "3M": 7.5})
        td = tenor_dates("EURUSD", today, {})
        truth = {"events": [{"date": "2026-11-05", "weight": 1.5}, {"date": "2026-11-12", "weight": 0.8}]}
        days = [td["1W"] + timedelta(days=i) for i in range((td["1M"] - td["1W"]).days + 1)]
        days = [d for d in days if d.weekday() < 5]
        model = interpolate_atm("EURUSD", atm, today, days, truth, {})
        quotes = {d: round((v + 0.03) * 20) / 20 for d, v in model.items()}   # quoted in 0.05 steps
        exact = calibrate_to_quotes("EURUSD", atm, today, quotes, {"events": []}, {})
        self.assertLess(min(e["weight"] for e in exact["events"]), -0.05)      # rounding shows up as negatives
        res = calibrate_to_quotes("EURUSD", atm, today, quotes, {"events": []}, {}, floor=True)
        got = {e["date"]: e["weight"] for e in res["events"]}
        self.assertGreaterEqual(min(got.values()), 0.0)
        self.assertAlmostEqual(got["2026-11-05"], 1.5, delta=0.3)
        self.assertAlmostEqual(got["2026-11-12"], 0.8, delta=0.3)
        self.assertLess(res["fit"]["max_gap"], 0.025)                          # within half a quote step
        fitted = interpolate_atm("EURUSD", atm, today, days, {"events": res["events"]}, {})
        gap = max(abs(fitted[d] - (quotes[d] - 0.03)) for d in days if d not in (td["1W"], td["2W"], td["1M"]))
        self.assertLess(gap, 0.05)          # the shift itself comes from the rounded pillar quotes

    def test_needs_two_quotes(self):
        atm = {t: 7.0 for t in TENORS}
        res = calibrate_to_quotes("EURUSD", atm, date(2026, 10, 26), {date(2026, 12, 3): 7.5}, None, {})
        self.assertEqual(res["events"], [])
        self.assertTrue(res["warnings"])


class TestServiceAndStore(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(self.tmp.name)
        self.a = Service(self.store, "anna")
        self.b = Service(Store(self.tmp.name), "ben")  # second trader, same folder

    def tearDown(self):
        self.tmp.cleanup()

    def _marked(self, svc, pair, atm):
        svc.create_pair(pair, "marked", None, True)
        st = flat_state(pair, atm)
        return svc.publish(pair, st, expected_version=1)

    def test_conflict(self):
        self._marked(self.a, "EURUSD", 7.0)
        st = flat_state("EURUSD", 7.1)
        with self.assertRaises(ConflictError):
            self.b.publish("EURUSD", st, expected_version=1)
        self.b.publish("EURUSD", st, expected_version=2)
        self.assertEqual(self.store.latest("EURUSD")["version"], 3)

    def test_propagation_and_exports(self):
        self._marked(self.a, "EURUSD", 7.0)
        self._marked(self.a, "USDCHF", 7.5)
        self.a.create_pair("EURCHF", "derived", ["EURUSD", "USDCHF"], False)
        cur = self.store.latest("EURCHF")
        st = calibrate(cur, {b: self.store.latest(b) for b in ("EURUSD", "USDCHF")},
                       {t: 4.5 for t in TENORS})
        self.a.publish("EURCHF", st, cur["version"], "calibrated")
        rho = self.store.latest("EURCHF")["tenors"]["1M"]["corr"]

        # Ben's app moves EURUSD; EURCHF must follow with the same correlation
        self.b.poll_journal()
        self.b.publish("EURUSD", flat_state("EURUSD", 8.0), expected_version=2)
        ec = self.store.latest("EURCHF")
        self.assertEqual(ec["source"], "propagation")
        self.assertAlmostEqual(ec["tenors"]["1M"]["corr"], rho)
        self.assertAlmostEqual(ec["tenors"]["1M"]["atm"], cross_vol(8.0, 7.5, rho), places=5)

        # Anna's app sees it via the journal
        self.a.poll_journal()
        self.assertEqual(self.a.get("EURCHF")["version"], ec["version"])

        lines = (Path(self.tmp.name) / "exports/frontarena/EURCHFvolsurface.txt").read_text().splitlines()
        bid, ask = (float(x) for x in next(l for l in lines if l.startswith("vol,EUR,CHF,1mo,")).split(",")[4:6])
        self.assertAlmostEqual((bid + ask) / 2, ec["tenors"]["1M"]["atm"], places=9)

    def test_fenics_copies(self):
        """Gold in grams: XAUCHF's Fenics surface and weights also go out as XGOCHF."""
        import json
        from unittest import mock
        cfg = Path(self.tmp.name) / "config.json"
        c = json.loads(cfg.read_text())
        c["fenics_copies"] = {"XAUCHF": ["XGOCHF"], "xauusd": "EURUSD", "XAGCHF": ["bad"]}
        cfg.write_text(json.dumps(c))
        self._marked(self.a, "EURUSD", 7.0)
        # a pair VolMarker marks is never overwritten; a name that is not a pair is left out
        self.assertEqual(self.a._fenics_copies(), {"XAUCHF": ["XGOCHF"]})
        self._marked(self.a, "XAUCHF", 15.0)
        fen = Path(self.tmp.name) / "exports/fenics"
        src = (fen / "XAUCHFvolsurface.txt").read_text()
        self.assertEqual((fen / "XGOCHFvolsurface.txt").read_text(), src.replace(",XAU,CHF,", ",XGO,CHF,"))
        self.assertNotIn("XAU", (fen / "XGOCHFvolsurface.txt").read_text())
        self.assertFalse((Path(self.tmp.name) / "exports/frontarena/XGOCHFvolsurface.txt").exists())
        self.assertFalse(list((Path(self.tmp.name) / "exports").rglob("XGOCHF*spreads*")))

        # a stale copy is rewritten once at start, without a publish
        copy = (fen / "XGOCHFvolsurface.txt").read_text()
        (fen / "XGOCHFvolsurface.txt").write_text("stale")
        self.b.poll_journal()
        self.b.refresh_fenics_copies()
        self.assertEqual((fen / "XGOCHFvolsurface.txt").read_text(), copy)

        # weights: posted for the pair, then for the copy under its own name
        sent = []
        with mock.patch.object(self.a.store, "config", wraps=self.a.store.config) as conf, \
                mock.patch("volmarker.service.weights_export.post", side_effect=lambda url, xml: sent.append(xml) or FENICS_OK):
            base = conf()
            base["weights_export"]["fenics_url"] = "http://fenics"
            conf.side_effect = lambda: base
            r = self.a.send_weights("XAUCHF", "anna", "pw")
        self.assertTrue(r["ok"])
        self.assertEqual(r["copies"], ["XGOCHF"])
        self.assertEqual(len(sent), 2)
        self.assertIn('<node name = "XAU/CHF Weights">', sent[0])
        self.assertIn('<node name = "XGO/CHF Weights">', sent[1])
        self.assertIn('<field name = "Currency" value = "XGO"/>', sent[1])
        self.assertNotIn("XAU", sent[1])
        self.assertIn("<password></password>", (Path(self.tmp.name) / "exports/weights/fenics/XGOCHF_weights.xml").read_text())
        self.assertEqual(self.a.weights_status("XAUCHF")["copies"], ["XGOCHF"])

    def test_inverse_pair_flips_fenics_rrs_only(self):
        self.a.create_pair("NOKCHF", "marked", None, False)
        st = flat_state("NOKCHF", 9.0, rr25=0.8, bf25=0.3)
        st["inverse"] = True                                   # desk marks the RRs as CHFNOK
        self.a.publish("NOKCHF", st, expected_version=1)
        rec = self.store.latest("NOKCHF")
        self.assertTrue(rec["inverse"])
        rr10 = rec["tenors"]["1M"]["rr10"]
        exp = Path(self.tmp.name) / "exports"
        fen = (exp / "fenics/NOKCHFvolsurface.txt").read_text().splitlines()
        val = lambda code: [float(x) for x in next(l for l in fen if l.startswith(f"vol,{code},NOK,CHF,1m,")).split(",")[5:7]]
        self.assertEqual(val("rr25"), [-0.8, -0.8])
        self.assertEqual(val("rr10"), [-rr10, -rr10])
        self.assertEqual(val("s25"), [0.3, 0.3])
        fa = (exp / "frontarena/NOKCHFvolsurface.txt").read_text().splitlines()
        self.assertIn("vol25,NOK,CHF,riskreversal,1mo,0.8", fa)   # Front Arena: as marked

    def test_derived_held_off_bases(self):
        self._marked(self.a, "EURUSD", 7.0)
        self._marked(self.a, "USDCHF", 7.5)
        self.a.create_pair("EURCHF", "derived", ["EURUSD", "USDCHF"], False)
        cur = self.store.latest("EURCHF")
        self.assertTrue(cur["follow_bases"])                   # default: moves with the bases
        st = calibrate(cur, {b: self.store.latest(b) for b in ("EURUSD", "USDCHF")},
                       {t: 4.5 for t in TENORS})
        st["follow_bases"] = False
        self.a.publish("EURCHF", st, cur["version"], "held")
        rho = self.store.latest("EURCHF")["tenors"]["1M"]["corr"]

        self.a.publish("EURUSD", flat_state("EURUSD", 8.0), expected_version=2)
        ec = self.store.latest("EURCHF")
        self.assertAlmostEqual(ec["tenors"]["1M"]["atm"], 4.5)  # ATM stays
        new_rho = ec["tenors"]["1M"]["corr"]
        self.assertNotAlmostEqual(new_rho, rho)                 # correlation follows the bases
        self.assertAlmostEqual(cross_vol(8.0, 7.5, new_rho), 4.5, places=6)

        ec["follow_bases"] = True                              # back on: runs off the bases from here
        self.a.publish("EURCHF", ec, ec["version"])
        self.a.publish("EURUSD", flat_state("EURUSD", 7.0), expected_version=3)
        ec = self.store.latest("EURCHF")
        self.assertAlmostEqual(ec["tenors"]["1M"]["corr"], new_rho)
        self.assertAlmostEqual(ec["tenors"]["1M"]["atm"], cross_vol(7.0, 7.5, new_rho), places=5)

    def test_save_settings_keeps_marks_and_staleness(self):
        self._marked(self.a, "EURUSD", 7.0)
        pub = self.store.latest("EURUSD")
        draft = copy.deepcopy(pub)
        draft["group"], draft["dc_factor"] = "Majors", 0.5
        draft["tenors"]["1M"]["atm"] = 9.9                    # a mark edit: not part of Save
        rec = self.a.save_settings("EURUSD", draft, pub["version"])
        self.assertEqual((rec["group"], rec["dc_factor"], rec["source"]), ("Majors", 0.5, "settings"))
        self.assertEqual(rec["tenors"]["1M"]["atm"], 7.0)
        self.assertEqual(rec["marked_ts"], pub["marked_ts"])
        # someone else's settings change since the draft was loaded is a conflict; a mark change isn't
        other = copy.deepcopy(rec); other["group"] = "G10"
        self.b.poll_journal()
        self.b.save_settings("EURUSD", other, rec["version"])
        with self.assertRaises(ConflictError):
            self.a.save_settings("EURUSD", draft, rec["version"])
        marks = self.store.latest("EURUSD")
        for t in TENORS:
            marks["tenors"][t]["atm"] = 7.3
        self.b.publish("EURUSD", marks, expected_version=marks["version"])
        latest = self.store.latest("EURUSD")
        mine = copy.deepcopy(latest); mine["cut"] = "TOK"
        rec2 = self.a.save_settings("EURUSD", mine, latest["version"] - 1)
        self.assertEqual((rec2["cut"], rec2["tenors"]["1M"]["atm"]), ("TOK", 7.3))

    def test_favour_puts_is_display_only(self):
        self._marked(self.a, "USDJPY", 9.0)
        root = Path(self.tmp.name) / "exports"
        files = lambda: [(root / d / "USDJPYvolsurface.txt").read_text() for d in ("frontarena", "fenics")]
        st = self.store.latest("USDJPY")
        for t in TENORS:
            st["tenors"][t]["rr25"] = -1.2
        self.a.publish("USDJPY", st, st["version"])
        before = files()
        st = self.store.latest("USDJPY")
        st["rr_put"] = True
        self.a.publish("USDJPY", st, st["version"])
        rec = self.store.latest("USDJPY")
        self.assertTrue(rec["rr_put"])
        self.assertEqual(rec["tenors"]["1M"]["rr25"], -1.2)       # stored call - put
        self.assertEqual(files(), before)
        self.assertTrue(next(p for p in self.a.summaries() if p["pair"] == "USDJPY")["rr_put"])

    def test_skew_goes_to_fenics_only_and_expires(self):
        self._marked(self.a, "EURUSD", 7.0)
        st = self.store.latest("EURUSD")
        st["tenors"]["1M"]["skew_atm"] = 0.25
        st["skew_expiry"] = "2099-01-01T00:00:00+00:00"
        self.a.publish("EURUSD", st, st["version"])
        root = Path(self.tmp.name) / "exports"

        def atm1m(target, col):
            text = (root / target / "EURUSDvolsurface.txt").read_text()
            prefix = "vol,EUR,USD,1mo," if target == "frontarena" else "vol,atm,EUR,USD,1m,"
            bid, ask = (float(x) for x in next(l for l in text.splitlines() if l.startswith(prefix)).split(",")[-2:])
            return {"Mid": (bid + ask) / 2, "Bid": bid}[col]

        self.assertAlmostEqual(atm1m("frontarena", "Mid"), 7.0)
        self.assertAlmostEqual(atm1m("fenics", "Bid"), 7.0 + 0.25 - 0.25)  # spread 0.5
        # expiry passes -> the housekeeping app publishes a clean version
        rec = self.store.latest("EURUSD")
        rec["skew_expiry"] = "2000-01-01T00:00:00+00:00"
        self.a.publish("EURUSD", rec, rec["version"])
        self.a.housekeeping()
        latest = self.store.latest("EURUSD")
        self.assertEqual(latest["source"], "skew-expiry")
        self.assertEqual(latest["tenors"]["1M"]["skew_atm"], 0.0)
        self.assertAlmostEqual(atm1m("fenics", "Bid"), 7.0 - 0.25)

    def test_cycle_rejected(self):
        self._marked(self.a, "EURUSD", 7.0)
        self._marked(self.a, "USDCHF", 7.5)
        self.a.create_pair("EURCHF", "derived", ["EURUSD", "USDCHF"], False)
        st = self.store.latest("EURUSD")
        st.update(mode="derived", bases=["EURCHF", "USDCHF"])
        with self.assertRaises(ValueError):
            self.a.publish("EURUSD", st, st["version"])


if __name__ == "__main__":
    unittest.main()

    def test_as_of_finds_the_last_version_before_a_moment(self):
        for ts in ("2026-10-22T16:00:00+00:00", "2026-10-23T21:30:00+00:00", "2026-10-26T08:00:00+00:00"):
            self.store.append({"pair": "EURUSD", "ts": ts, "tenors": {}}, None)
        at = lambda iso: self.store.as_of("EURUSD", datetime.fromisoformat(iso))
        self.assertEqual(at("2026-10-25T23:00:00+00:00")["version"], 2)   # Monday 00:00 CET: Friday's EOD
        self.assertEqual(at("2026-10-23T21:30:00+00:00")["version"], 1)   # strictly before
        self.assertEqual(at("2026-10-27T00:00:00+00:00")["version"], 3)
        self.assertIsNone(at("2026-10-01T00:00:00+00:00"))
        self.assertIsNone(self.store.as_of("USDJPY", datetime.fromisoformat("2026-10-27T00:00:00+00:00")))


class TestArchive(unittest.TestCase):
    """Old months move from history.jsonl to pairs/<PAIR>/archive/YYYY-MM.jsonl.gz; nothing is lost."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(self.tmp.name)
        self.svc = Service(self.store, "anna")
        self.svc.create_pair("EURUSD", "marked", None, True)
        path = self.store._history("EURUSD")
        recs = [json.loads(l) for l in path.read_text().splitlines()]
        base = recs[0]
        # 40 versions, one every 5 days from 1 Mar 2026: March to September
        lines = []
        for i in range(40):
            r = dict(base, version=i + 1, ts=(datetime(2026, 3, 1, 12, tzinfo=timezone.utc) + timedelta(days=5 * i)).isoformat())
            lines.append(json.dumps(r))
        path.write_text("".join(l + "\n" for l in lines))
        self.path = path

    def tearDown(self):
        self.tmp.cleanup()

    def versions(self):
        return [json.loads(l)["version"] for l in self.path.read_text().splitlines()]

    def test_moves_whole_months_and_reads_back(self):
        before = self.store.history("EURUSD", 100)
        eod = {d: self.store.as_of("EURUSD", datetime.fromisoformat(d))["version"]
               for d in ("2026-03-07T00:00:00+00:00", "2026-05-01T00:00:00+00:00", "2026-08-20T00:00:00+00:00")}
        moved = self.svc.archive_history(today=date(2026, 9, 15))     # 90 days back: 17 Jun, so before 1 Jun
        self.assertEqual(moved, 19)                                    # March, April, May
        self.assertEqual(self.versions()[0], 20)                       # 31 May 12:00 + 5 days = 5 Jun
        months = [m for m, _ in self.store._archive_months("EURUSD")]
        self.assertEqual(months, ["2026-03", "2026-04", "2026-05"])
        self.assertEqual(self.store.history("EURUSD", 100), before)    # newest first, archive included
        self.assertEqual([r["version"] for r in self.store.history("EURUSD", 25)], list(range(40, 15, -1)))
        for d, v in eod.items():
            self.assertEqual(self.store.as_of("EURUSD", datetime.fromisoformat(d))["version"], v)
        self.assertIsNone(self.store.as_of("EURUSD", datetime.fromisoformat("2026-02-01T00:00:00+00:00")))
        self.assertEqual(self.svc.archive_history(today=date(2026, 9, 15)), 0)    # nothing more to do
        self.assertEqual(self.store.latest("EURUSD")["version"], 40)

    def test_keeps_the_latest_version(self):                          # a pair not published for months
        self.assertEqual(self.svc.archive_history(today=date(2027, 6, 1)), 39)
        self.assertEqual(self.versions(), [40])
        self.assertEqual(self.store.latest("EURUSD")["version"], 40)
        self.assertEqual(len(self.store.history("EURUSD", 100)), 40)

    def test_crash_between_archive_and_history_leaves_duplicates_not_gaps(self):
        cutoff = datetime(2026, 6, 1, tzinfo=timezone.utc)
        orig = self.path.read_text()
        self.store.archive_pair("EURUSD", cutoff)
        self.path.write_text(orig)                                     # as if history.jsonl was never shortened
        self.assertEqual([r["version"] for r in self.store.history("EURUSD", 100)], list(range(40, 0, -1)))
        self.assertEqual(self.store.archive_pair("EURUSD", cutoff), 19)    # the rerun merges, no doubles
        self.assertEqual([r["version"] for r in self.store.history("EURUSD", 100)], list(range(40, 0, -1)))

    def test_off_with_zero_days(self):
        cfg = json.loads((Path(self.tmp.name) / "config.json").read_text())
        cfg["archive_keep_days"] = 0
        (Path(self.tmp.name) / "config.json").write_text(json.dumps(cfg))
        self.assertEqual(self.svc.archive_history(today=date(2027, 6, 1)), 0)
        self.assertEqual(len(self.versions()), 40)

    def test_publish_after_archiving(self):
        self.svc.archive_history(today=date(2026, 9, 15))
        st = flat_state("EURUSD", 7.5)
        self.assertEqual(self.svc.publish("EURUSD", st, expected_version=40)["version"], 41)


class TestMarketRecorder(unittest.TestCase):
    """The leader keeps an FMD history for analysis: changed quotes only, a full set per day."""
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(self.tmp.name)
        self.svc = Service(self.store, "anna")
        q = lambda tenor, mark, bid, brand="FMD": {"tenor": tenor, "mark": mark, "ptype": "DNS", "brand": brand,
                                                   "bid": bid, "offer": bid + 0.3, "mid": bid + 0.15, "ts": "x"}
        self.svc.market = {"EURUSD": [q("1M", "atm", 7.0), q("3M", "atm", 7.2), q("1M", "atm", 6.9, "BGC")],
                           "USDJPY": [q("1M", "atm", 10.0)]}
        self.q = q
        self.t0 = datetime(2026, 11, 4, 9, 0, tzinfo=timezone.utc).timestamp()

    def tearDown(self):
        self.tmp.cleanup()

    def lines(self):
        import gzip
        f = Path(self.tmp.name) / "market_history" / "2026-11.jsonl.gz"
        return [json.loads(l) for l in gzip.decompress(f.read_bytes()).decode().splitlines()]

    def test_changes_only(self):
        self.assertEqual(self.svc.record_market(self.t0), 3)              # FMD only, not BGC
        self.assertEqual(self.svc.record_market(self.t0 + 60), 0)         # too soon
        self.assertEqual(self.svc.record_market(self.t0 + 300), 0)        # nothing moved
        self.svc.market["EURUSD"][0] = self.q("1M", "atm", 7.1)
        self.assertEqual(self.svc.record_market(self.t0 + 600), 1)
        rec = self.lines()
        self.assertEqual([(r["p"], r["full"], len(r["q"])) for r in rec],
                         [("EURUSD", True, 2), ("USDJPY", True, 1), ("EURUSD", False, 1)])
        self.assertEqual(rec[-1]["q"][0][:5], ["1M", "atm", "DNS", "FMD", 7.1])
        self.assertEqual(self.svc.record_market(self.t0 + 86400), 3)      # a new UTC day: every quote again
        self.assertTrue(all(r["full"] for r in self.lines()[-2:]))

    def test_off(self):
        cfg = json.loads((Path(self.tmp.name) / "config.json").read_text())
        cfg["market_record"]["interval_min"] = 0
        (Path(self.tmp.name) / "config.json").write_text(json.dumps(cfg))
        self.assertEqual(self.svc.record_market(self.t0), 0)
        self.assertFalse((Path(self.tmp.name) / "market_history").exists())


class TestConfigFile(unittest.TestCase):
    def test_bad_json_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(tmp)
            cfg = Path(tmp) / "config.json"
            cfg.write_text('{"frontarena_dir": "S:\\Matrix\\IXCR-IHD\\"}')  # as typed in Notepad
            self.assertEqual(store.config()["frontarena_dir"], "exports/frontarena")     # defaults...
            self.assertIn("double backslashes", store.config_error)                      # ...but said so
            cfg.write_text('{"frontarena_dir": "S:/Matrix/IXCR_IHD", "export_dir": "x"}')
            os.utime(cfg, (1, 1))
            self.assertEqual(store.config()["frontarena_dir"], "S:/Matrix/IXCR_IHD")
            self.assertIn("export_dir", store.config_error)


class TestGroupsPrefsSpread(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(self.tmp.name)
        self.svc = Service(self.store, "anna")

    def tearDown(self):
        self.tmp.cleanup()

    def _marked(self, pair, atm, group=None, rr25=0.0):
        self.svc.create_pair(pair, "marked", None, False, group)
        st = flat_state(pair, atm, rr25=rr25)
        st["group"] = group
        return self.svc.publish(pair, st, expected_version=1)

    def test_group_is_a_pair_setting(self):
        self._marked("EURUSD", 7.0, "  EUR   & CHF ")
        self._marked("GBPUSD", 7.5)
        rec = self.store.latest("EURUSD")
        self.assertEqual(rec["group"], "EUR & CHF")
        self.assertIsNone(self.store.latest("GBPUSD")["group"])
        groups = {s["pair"]: s["group"] for s in self.svc.summaries()}
        self.assertEqual(groups, {"EURUSD": "EUR & CHF", "GBPUSD": None})
        # kept by automatic versions (propagation, skew expiry, market mode) via STATE_KEYS
        st = {k: rec.get(k) for k in STATE_KEYS}
        self.assertEqual(clean_state(st)["group"], "EUR & CHF")
        st.update(spread_ref="usdchf")
        self.assertEqual(clean_state(st)["spread_ref"], "USDCHF")
        with self.assertRaises(ValueError):
            clean_state(dict(st, spread_ref="EURUSD"))

    def test_prefs_per_user(self):
        self.assertEqual(self.svc.prefs(), {})
        self.svc.save_prefs({"group_order": ["Scandies", "GBP"], "collapsed": {"GBP": True}})
        other = Service(Store(self.tmp.name), "ben")
        self.assertEqual(other.prefs(), {})
        self.assertEqual(Service(Store(self.tmp.name), "anna").prefs()["group_order"], ["Scandies", "GBP"])
        weird = Service(Store(self.tmp.name), "DOMAIN\\j.doe")
        weird.save_prefs({"x": 1})
        self.assertTrue((Path(self.tmp.name) / "users" / "DOMAIN_j.doe.json").exists())
        with self.assertRaises(ValueError):
            self.svc.save_prefs(["not", "a", "dict"])


class TestEventDefaults(unittest.TestCase):
    # release times in UTC; NY cut 10:00 = 14:00 UTC in EDT (until 1 Nov 2026), 15:00 UTC in EST
    CAL = [{"ccy": "USD", "date": "2026-10-28", "desc": "FOMC Rate Decision (Upper Bound)",
            "ticker": "FDTR Index", "ts": "2026-10-28T18:00+00:00"},
           {"ccy": "USD", "date": "2026-11-06", "desc": "Change in Nonfarm Payrolls",
            "ticker": "NFP TCH Index", "ts": "2026-11-06T13:30+00:00"},
           {"ccy": "USD", "date": "2026-11-06", "desc": "Unemployment Rate",
            "ticker": "USURTOT Index", "ts": "2026-11-06T13:30+00:00"},
           {"ccy": "USD", "date": "2026-11-06", "desc": "Nonfarm Payrolls 3-Mo Avg Chg",
            "ticker": "NFPPTCH3 Index", "ts": "2026-11-06T13:30+00:00"},
           {"ccy": "EUR", "date": "2026-10-29", "desc": "ECB Main Refinancing Rate",
            "ticker": "EURR002W Index", "ts": "2026-10-29T13:15+00:00"},
           {"ccy": "EUR", "date": "2026-11-06", "desc": "GE Industrial Production SA MoM", "ticker": "GRIPIMOM Index",
            "ts": "2026-11-06T07:00+00:00"},
           {"ccy": "JPY", "date": "2026-11-05", "desc": "BoJ", "ts": "2026-11-05T03:00+00:00"}]
    RULES = [{"ccy": "USD", "event": "FOMC Rate Decision (Upper Bound)", "weight": 0.8},
             {"ccy": "USD", "event": "", "ticker": "NFP TCH Index", "weight": 0.5},
             {"ccy": "USD", "event": "unemployment rate", "weight": 0.2},
             {"ccy": "EUR", "event": "ECB Main Refinancing Rate", "weight": 0.6},
             {"ccy": "EUR", "event": "GE Industrial Production SA MoM", "weight": 0.2}]

    def test_matching_and_expiry(self):
        from volmarker.calendar import default_events
        cal = self.CAL + [dict(self.CAL[1])]                   # listed twice in the calendar
        ev = default_events("EURUSD", cal, self.RULES)
        # FOMC 14:00 NY on the 28th is after the 10:00 NY cut -> the 29th, the same day as the ECB (09:15 NY):
        # one row per currency. NFP (ticker, counted once) + unemployment (name, case-insensitive) for USD,
        # GE IP for EUR on the 6th; the 3-mo avg is not listed
        self.assertEqual([(e["date"], e["ccy"], e["weight"]) for e in ev],
                         [("2026-10-29", "EUR", 0.6), ("2026-10-29", "USD", 0.8),
                          ("2026-11-06", "EUR", 0.2), ("2026-11-06", "USD", 0.7)])
        self.assertEqual(ev[1]["desc"], "USD FOMC Rate Decision (Upper Bound)")
        self.assertEqual(ev[3]["desc"], "USD Change in Nonfarm Payrolls +1")    # labelled by the biggest
        self.assertEqual([p["weight"] for p in ev[3]["parts"]], [0.5, 0.2])
        # Tokyo cut 15:00 JST = 06:00 UTC: FOMC (03:00 JST on the 29th) weighs on the 29th, the ECB on the 30th
        tok = default_events("EURUSD", cal, self.RULES, cut={"tz": "Asia/Tokyo", "time": "15:00"})
        self.assertEqual([(e["date"], e["ccy"], e["weight"]) for e in tok][:2],
                         [("2026-10-29", "USD", 0.8), ("2026-10-30", "EUR", 0.6)])
        # a holiday doesn't move it: options expire on holidays too (only weekends are no expiry)
        hol = {"USD": {date(2026, 10, 29)}}
        kept = default_events("USDJPY", cal, self.RULES, holidays=hol)
        self.assertEqual(kept[0]["date"], "2026-10-29")

    def test_other_euro_countries_not_matched(self):
        """A euro-area rule doesn't pick up the same release of a member country (LV CPI YoY)."""
        from volmarker.calendar import rule_weight
        rules = [{"ccy": "EUR", "event": "CPI YoY", "weight": 0.3}]
        ez = {"ccy": "EUR", "desc": "CPI YoY", "event": "CPI YoY", "ticker": "ECCPEMUY Index"}
        lv = {"ccy": "EUR", "desc": "LV CPI YoY", "event": "CPI YoY", "ticker": "LACPIYOY Index"}
        self.assertEqual(rule_weight(ez, rules), 0.3)
        self.assertIsNone(rule_weight(lv, rules))
        self.assertEqual(rule_weight(lv, [{"ccy": "EUR", "event": "lv cpi yoy", "weight": 0.1}]), 0.1)

    def test_weekday_cut(self):
        from volmarker.calendar import expiry_for
        tlv = {"tz": "Asia/Jerusalem", "time": "15:00", "times": {"Fri": "12:00"}}
        exp = lambda ts: expiry_for({"ts": ts}, ("USD", "ILS"), {}, tlv).isoformat()
        # Israel is on UTC+2 in November
        self.assertEqual(exp("2026-11-06T09:30+00:00"), "2026-11-06")    # Fri 11:30, before the Friday cut
        self.assertEqual(exp("2026-11-06T11:00+00:00"), "2026-11-09")    # Fri 13:00: Monday's expiry
        self.assertEqual(exp("2026-11-05T12:00+00:00"), "2026-11-05")    # Thu 14:00, before 15:00
        self.assertEqual(exp("2026-11-05T13:30+00:00"), "2026-11-06")    # Thu 15:30: Friday's expiry

    def test_pair_overrides_default(self):
        from volmarker.calendar import with_defaults
        w = with_defaults("EURUSD", {"events": [{"date": "2026-10-29", "desc": "FOMC", "weight": 1.2},
                                                {"date": "2026-11-20", "desc": "x", "weight": 0.3}]},
                          self.CAL, self.RULES)
        got = sorted((e["date"], e["ccy"], e["weight"], e["source"]) for e in w["events"])
        # an own event without a currency replaces the whole day (both currencies' defaults)
        self.assertEqual(got, [("2026-10-29", "USD", 1.2, "pair"), ("2026-11-06", "EUR", 0.2, "default"),
                               ("2026-11-06", "USD", 0.7, "default"), ("2026-11-20", None, 0.3, "pair")])
        # with a currency it replaces only that currency's default: the ECB set to 0, the FOMC kept
        w = with_defaults("EURUSD", {"events": [{"date": "2026-10-29", "ccy": "EUR", "desc": "ECB", "weight": 0}]},
                          self.CAL, self.RULES)
        got = sorted((e["ccy"], e["weight"], e["source"]) for e in w["events"] if e["date"] == "2026-10-29")
        self.assertEqual(got, [("EUR", 0.0, "pair"), ("USD", 0.8, "default")])
        off = with_defaults("EURUSD", {"use_defaults": False, "events": []}, self.CAL, self.RULES)
        self.assertEqual(off["events"], [])

    def test_store_and_conflict(self):
        from volmarker.store import DefaultsConflict
        with tempfile.TemporaryDirectory() as tmp:
            st = Store(tmp)
            d0 = st.load_event_defaults()
            self.assertEqual(d0["rows"], [])
            d1 = st.save_event_defaults([{"ccy": "usd", "event": " FOMC ", "weight": "0.8"},
                                         {"ccy": "", "event": "", "weight": 1}], d0["version"], "anna", "t1")
            self.assertEqual(d1["rows"], [{"ccy": "USD", "event": "FOMC", "weight": 0.8, "ticker": ""}])
            self.assertEqual(d1["user"], "anna")
            with self.assertRaises(DefaultsConflict):
                st.save_event_defaults([], d0["version"], "ben", "t2")
            with self.assertRaises(ValueError):
                st.save_event_defaults([{"ccy": "US", "event": "x", "weight": 1}], None, "ben", "t2")

    def test_test_dates_follow_the_draft(self):
        with tempfile.TemporaryDirectory() as tmp:
            store = Store(tmp)
            svc = Service(store, "anna")
            svc.create_pair("EURUSD", "marked", None, True)
            st = flat_state("EURUSD", 7.0)
            st["tenors"]["1M"]["atm"] = 8.0
            svc.publish("EURUSD", st, expected_version=1)
            today = date.today()
            d = today + timedelta(days=10)
            while d.weekday() >= 5:
                d += timedelta(days=1)
            pub = svc.test_dates("EURUSD", [d.isoformat(), "2000-01-01"])["rows"]
            self.assertEqual(len(pub), 1)
            draft = svc.get("EURUSD")
            draft["weights"] = {"events": [{"date": d.isoformat(), "desc": "big", "weight": 3.0}]}
            row = svc.test_dates("EURUSD", [d.isoformat()], draft)["rows"][0]
            self.assertGreater(row["atm"], pub[0]["atm"])      # more weight up to the date -> higher vol
            self.assertAlmostEqual(row["published"], pub[0]["atm"])
            self.assertAlmostEqual(row["day_weight"], 4.0)
            self.assertEqual(row["events"], ["big (+3)"])
            c = svc.curve("EURUSD", draft)
            self.assertTrue(any(p[2] != p[1] for p in c["points"]))
            # an earlier EOD, valued on its own day: v2, without the draft's event
            soon = (datetime.now(timezone.utc) + timedelta(minutes=1)).isoformat()
            r = svc.test_dates("EURUSD", [d.isoformat()], draft, soon, (today - timedelta(days=7)).isoformat())
            self.assertEqual(r["ref"]["version"], 2)
            row = r["rows"][0]
            self.assertIsNotNone(row["ref_atm"])
            self.assertGreater(row["on_fwd"], row["ref_on_fwd"] + 1)       # the event day's vol went up
            r = svc.test_dates("EURUSD", [d.isoformat()], None, "2000-01-02T00:00:00+00:00", "2000-01-01")
            self.assertIsNone(r["ref"])
            self.assertIsNone(r["rows"][0]["ref_atm"])


class TestMoveWithParent(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(self.tmp.name)
        self.svc = Service(self.store, "anna")
        for pair, atm in (("EURUSD", 7.0), ("USDCHF", 7.6)):
            self.svc.create_pair(pair, "marked", None, True)
            self.svc.publish(pair, flat_state(pair, atm), expected_version=1)

    def tearDown(self):
        self.tmp.cleanup()

    def test_child_follows_parent(self):
        st = self.svc.get("USDCHF")
        st.update(spread_ref="EURUSD", follow_parent=True)
        rec = self.svc.publish("USDCHF", st, st["version"])
        self.assertAlmostEqual(rec["tenors"]["1M"]["psprd"], 0.6)          # calibrated to the current ATMs
        # EURUSD up 0.2 -> USDCHF follows with the same spread, as an automatic version
        eu = self.svc.get("EURUSD")
        for t in eu["tenors"]:
            eu["tenors"][t]["atm"] = 7.2
        self.svc.publish("EURUSD", eu, eu["version"])
        ch = self.store.latest("USDCHF")
        self.assertEqual((ch["source"], ch["comment"]), ("propagation", "EURUSD moved"))
        self.assertAlmostEqual(ch["tenors"]["1M"]["atm"], 7.8)
        self.assertEqual(ch["marked_ts"], rec["marked_ts"])                 # not a new mark
        # typing a spread, or an ATM (the spread recalibrates)
        st = self.svc.get("USDCHF")
        st["tenors"]["1M"]["psprd"] = 0.5
        st["tenors"]["3M"].update(atm=8.1, psprd=None)
        rec = self.svc.publish("USDCHF", st, st["version"])
        self.assertAlmostEqual(rec["tenors"]["1M"]["atm"], 7.7)
        self.assertAlmostEqual(rec["tenors"]["3M"]["psprd"], 0.9)
        # switched off: the marks stay where they are and no longer move
        st = self.svc.get("USDCHF")
        st["follow_parent"] = False
        rec = self.svc.publish("USDCHF", st, st["version"])
        self.assertIsNone(rec["tenors"]["1M"]["psprd"])
        self.svc.publish("EURUSD", flat_state("EURUSD", 6.0), self.svc.get("EURUSD")["version"])
        self.assertAlmostEqual(self.store.latest("USDCHF")["tenors"]["1M"]["atm"], 7.7)

    def test_rules_and_cycles(self):
        st = self.svc.get("USDCHF")
        with self.assertRaises(ValueError):                                  # no parent
            self.svc.publish("USDCHF", dict(st, follow_parent=True), st["version"])
        self.svc.publish("USDCHF", dict(st, spread_ref="EURUSD", follow_parent=True), st["version"])
        eu = self.svc.get("EURUSD")
        with self.assertRaises(ValueError):                                  # EURUSD would follow itself
            self.svc.publish("EURUSD", dict(eu, spread_ref="USDCHF", follow_parent=True), eu["version"])


class TestBackgroundPropagation(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(self.tmp.name)
        self.svc = Service(self.store, "anna")
        for pair, atm in (("EURUSD", 7.0), ("USDCHF", 7.6)):
            self.svc.create_pair(pair, "marked", None, True)
            self.svc.publish(pair, flat_state(pair, atm), expected_version=1)
        st = self.svc.get("USDCHF")
        self.svc.publish("USDCHF", dict(st, spread_ref="EURUSD", follow_parent=True), st["version"])
        self.svc.create_pair("EURCHF", "derived", ["EURUSD", "USDCHF"], False)
        cfg = json.loads((Path(self.tmp.name) / "config.json").read_text())
        cfg["propagation"] = {"min_change": 0.05, "min_interval_s": 5}
        (Path(self.tmp.name) / "config.json").write_text(json.dumps(cfg))

    def tearDown(self):
        self.svc.stop()
        self.tmp.cleanup()

    def _move_eurusd(self, d, source="manual"):
        st = self.svc.get("EURUSD")
        for t in TENORS:
            st["tenors"][t]["atm"] += d
        return self.svc.publish("EURUSD", st, st["version"], source=source)

    def test_publish_returns_and_dependents_follow(self):
        self.svc.start_propagation()
        self._move_eurusd(0.2)
        self.assertTrue(self.svc.propagation_idle())
        self.assertAlmostEqual(self.store.latest("USDCHF")["tenors"]["1M"]["atm"], 7.8)
        ec = self.store.latest("EURCHF")
        self.assertEqual(ec["source"], "propagation")
        self.assertEqual(ec["base_versions"]["USDCHF"], self.store.latest("USDCHF")["version"])   # after USDCHF
        hist = list((Path(self.tmp.name) / "exports" / "history").glob("USDCHF_*.csv"))
        self.assertTrue(hist)                # manual USDCHF publishes get a copy, the follow-up (1M 7.8) doesn't
        self.assertFalse(any("vol,atm,USD,CHF,1m,7.55,8.05" in h.read_text() for h in hist))

    def test_no_history_copies_with_empty_history_dir(self):
        cfg_path = Path(self.tmp.name) / "config.json"
        cfg = json.loads(cfg_path.read_text())
        cfg["history_dir"] = ""
        cfg_path.write_text(json.dumps(cfg))
        before = sorted(p.name for p in Path(self.tmp.name).rglob("*.csv"))
        self._move_eurusd(0.2)
        self.assertEqual(sorted(p.name for p in Path(self.tmp.name).rglob("*.csv")), before)
        self.assertTrue((Path(self.tmp.name) / "exports" / "fenics" / "EURUSDvolsurface.txt").exists())

    def test_queue_collapses_and_manual_wins(self):
        self.svc._prop_thread = object()      # worker "busy": things only queue up
        self._move_eurusd(0.1, "market")
        self._move_eurusd(0.1)
        self._move_eurusd(0.1, "market")
        self.assertEqual(self.svc._prop_pending, {("deps", "EURUSD"): "manual"})
        self.svc._prop_thread = None
        self.svc.start_propagation()
        self.assertTrue(self.svc.propagation_idle())
        self.assertAlmostEqual(self.store.latest("USDCHF")["tenors"]["1M"]["atm"], 7.9)   # one step to the latest

    def test_fmd_moves_are_throttled(self):
        v = self.store.latest("USDCHF")["version"]
        self._move_eurusd(0.01, "market")                        # below min_change: no new USDCHF version
        self.assertEqual(self.store.latest("USDCHF")["version"], v)
        self._move_eurusd(0.10, "market")                        # 0.11 in total now: republished
        self.assertAlmostEqual(self.store.latest("USDCHF")["tenors"]["1M"]["atm"], 7.71)
        v = self.store.latest("USDCHF")["version"]
        self._move_eurusd(0.10, "market")                        # too soon after the last follow-up: deferred
        self.assertEqual(self.store.latest("USDCHF")["version"], v)
        self.assertIn("USDCHF", self.svc._prop_deferred)
        self._move_eurusd(0.0001)                                # a manual publish is never throttled
        self.assertAlmostEqual(self.store.latest("USDCHF")["tenors"]["1M"]["atm"], 7.8101)

    def test_reconcile_catches_up(self):
        self.svc._prop_thread = object()      # the app "closes" with the follow-ups still queued
        self._move_eurusd(0.3)
        self.svc._prop_thread, self.svc._prop_pending = None, {}
        self.assertAlmostEqual(self.store.latest("USDCHF")["tenors"]["1M"]["atm"], 7.6)
        self.assertEqual(self.svc.reconcile(), 2)                # USDCHF and EURCHF are behind
        self.assertAlmostEqual(self.store.latest("USDCHF")["tenors"]["1M"]["atm"], 7.9)
        self.assertEqual(self.svc.reconcile(), 0)

    def test_deferred_moves_are_applied_later(self):
        cfg = json.loads((Path(self.tmp.name) / "config.json").read_text())
        cfg["propagation"] = {"min_change": 0.05, "min_interval_s": 2.5}      # version times are whole seconds
        (Path(self.tmp.name) / "config.json").write_text(json.dumps(cfg))
        self.svc.start_propagation()
        self._move_eurusd(0.10, "market")
        self.assertTrue(self.svc.propagation_idle())
        self._move_eurusd(0.10, "market")                        # within 2.5 s of the last follow-up
        self.assertTrue(self.svc.propagation_idle())
        self.assertAlmostEqual(self.store.latest("USDCHF")["tenors"]["1M"]["atm"], 7.7)
        import time as _t
        _t.sleep(3.2)
        self.assertTrue(self.svc.propagation_idle())
        self.assertAlmostEqual(self.store.latest("USDCHF")["tenors"]["1M"]["atm"], 7.8)   # taken a little later
        self.assertEqual(self.svc._prop_deferred, {})

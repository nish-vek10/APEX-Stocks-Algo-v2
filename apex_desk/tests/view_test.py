# apex_desk/tests/view_test.py
"""Filtered view test: with the filter on, Closed list / Live PnL / Benchmark are recomputed without the excluded closed trades and
equal what the real tables would show if those trades had never existed; real tables stay untouched. Run from apex_desk/:  python tests/view_test.py"""
from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[2]))
os.environ["DESK_DB"] = str(Path(tempfile.mkdtemp()) / "t.db")

import pandas as pd  # noqa: E402

from desk import bench, db, engine, pnl, settings, view  # noqa: E402

DAYS = pd.to_datetime(["2026-10-26", "2026-10-27", "2026-10-28", "2026-10-29", "2026-10-30"])
PX = {"AAA": [10, 11, 12, 11, 13], "BBB": [20, 19, 18, 21, 22], "LOSS": [50, 48, 45, 44, 44]}
engine._read = lambda t: pd.DataFrame({"date": DAYS, "close": PX[t]}) if t in PX else None      # type: ignore[assignment]
settings.cfg().setdefault("view", {}).update({"exclude_closed": ["LOSS"], "reason": "test trades"})

ins = ("INSERT INTO positions(ticker,tier,entry_date,entry_price,stop_price,shares,stop_distance,status,exit_date,exit_price,pnl_total) "
       "VALUES(?,?,?,?,?,?,?,?,?,?,?)")
db.x(ins, ("AAA", "A", "2026-10-26", 10.0, 9.0, 100, 1.0, "open", None, None, None))
db.x(ins, ("BBB", "B", "2026-10-27", 20.0, 18.5, 10, 1.5, "closed", "2026-10-29", 20.5, 5.0))
db.x(ins, ("LOSS", "A", "2026-10-26", 50.0, 45.0, 100, 5.0, "closed", "2026-10-28", 45.0, -500.0))
pnl.rebuild()
bench.rebuild()

real_daily, real_stocks = pnl.daily(), bench.stocks()
assert not view.is_on() and view.info()["n"] == 1 and view.info()["pnl"] == -500.0
db.kv_set("view_filter_on", True)
assert view.is_on()

f = {r["date"]: r for r in view.pnl_daily()}
r = {x["date"]: x for x in real_daily}
assert f["2026-10-28"]["pnl"] == r["2026-10-28"]["pnl"] + 500.0 and f["2026-10-28"]["n_open"] == r["2026-10-28"]["n_open"] - 1       # exit-day loss removed
assert f["2026-10-29"]["realised"] == 0 and r["2026-10-29"]["realised"] == -500.0                                                     # realised loss removed from later days
assert f["2026-10-30"]["equity"] == r["2026-10-30"]["equity"] + 500.0, (f["2026-10-30"], r["2026-10-30"])
assert "LOSS" not in {x["ticker"] for x in view.positions("closed")} and "LOSS" in {x["ticker"] for x in db.q("SELECT ticker FROM positions")}
assert all(x["ticker"] != "LOSS" for x in view.bench_stocks()) and any(x["ticker"] == "LOSS" for x in real_stocks)
fb = {x["date"]: x for x in view.bench_daily()}
assert fb["2026-10-27"]["n_stocks"] == 2 and abs(fb["2026-10-27"]["ew_pct"] - (0.10 - 0.05) / 2) < 1e-9                              # AAA +10%, BBB -5%; LOSS gone
assert abs(fb["2026-10-30"]["port_pct"] - (f["2026-10-30"]["equity"] / f["2026-10-29"]["equity"] - 1)) < 1e-12
assert pnl.daily() == real_daily and bench.stocks() == real_stocks, "real tables must stay untouched"
db.kv_set("view_filter_on", False)
assert not view.is_on()
print("view_test OK")

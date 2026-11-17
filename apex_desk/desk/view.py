# apex_desk/desk/view.py
"""
Optional filtered view (LOCAL dashboard only). Default OFF: the dashboard shows the real records.
When switched on (POST /api/view {"on": true}) the local API recomputes the Closed list, Live PnL history, Benchmark (stock columns, EW / WTD baskets,
portfolio equity and %) from the positions that remain after leaving out the closed positions of conf/desk.yaml -> view.exclude_closed.
Nothing is deleted or rewritten: the database, the sync to Supabase and the Netlify site always carry the real data. The S&P 500 is never changed.
The dashboard shows a banner whenever the filter is on, and the MT5 Equity card stays the real account.
"""
from __future__ import annotations

from typing import Any, Dict, List, Set

from desk import bench, db, pnl, settings


def _cfg() -> Dict[str, Any]:
    return settings.cfg().get("view", {}) or {}


def excluded_tickers() -> List[str]:
    return [str(t).upper() for t in (_cfg().get("exclude_closed") or [])]


def excluded_ids() -> Set[int]:
    tk = excluded_tickers()
    if not tk:
        return set()
    return {r["id"] for r in db.q(f"SELECT id FROM positions WHERE status='closed' AND ticker IN ({','.join('?' * len(tk))})", tk)}


def is_on() -> bool:
    return bool(db.kv_get("view_filter_on")) and bool(excluded_ids())


def set_on(on: bool) -> None:
    db.kv_set("view_filter_on", bool(on))
    db.audit("local-ui", "view_filter", {"on": bool(on), "tickers": excluded_tickers()})


def info() -> Dict[str, Any]:
    ids = excluded_ids()
    rows = db.q(f"SELECT ticker,pnl_total FROM positions WHERE id IN ({','.join('?' * len(ids)) or 'NULL'})", list(ids))
    return {"available": True, "on": is_on(), "tickers": sorted({r["ticker"] for r in rows}), "n": len(ids),
            "pnl": round(sum(r["pnl_total"] or 0 for r in rows), 2), "reason": _cfg().get("reason", "excluded")}


# ── filtered readers (same row shapes as pnl.daily / pnl.per_position / bench.daily / bench.stocks) ──────────────
def positions(status: str) -> List[Dict[str, Any]]:
    order = "exit_date DESC, ticker" if status == "closed" else "entry_date DESC, ticker"
    ids = excluded_ids()
    return db.q(f"SELECT * FROM positions WHERE status=? AND id NOT IN ({','.join('?' * len(ids)) or 'NULL'}) ORDER BY {order}", [status, *ids])


def pnl_positions() -> List[Dict[str, Any]]:
    ids = excluded_ids()
    return db.q(f"SELECT * FROM pnl_pos_daily WHERE position_id NOT IN ({','.join('?' * len(ids)) or 'NULL'}) ORDER BY date DESC, ticker", list(ids))


def pnl_daily() -> List[Dict[str, Any]]:
    """Same roll-up as pnl._aggregate, without the excluded positions."""
    pnl._ensure()
    ids = sorted(excluded_ids())
    ph = ",".join("?" * len(ids)) or "NULL"
    rows = db.q("SELECT d.date AS date, ROUND(SUM(d.pnl),2) AS pnl, COUNT(*) AS n_open, SUM(CASE WHEN p.entry_date=d.date THEN 1 ELSE 0 END) AS n_opened, "
                "ROUND(SUM(CASE WHEN p.entry_date=d.date THEN p.shares*p.stop_distance ELSE 0 END),2) AS risk_opened, ROUND(SUM(p.shares*p.stop_distance),2) AS risk_open, "
                "MAX(CASE WHEN d.status='live' THEN 1 ELSE 0 END) AS live "
                f"FROM pnl_pos_daily d JOIN positions p ON p.id=d.position_id WHERE d.position_id NOT IN ({ph}) GROUP BY d.date ORDER BY d.date", ids)
    done = sorted((r["exit_date"], r["pnl_total"] if r["pnl_total"] is not None else ((r["exit_price"] or r["entry_price"]) - r["entry_price"]) * r["shares"])
                  for r in db.q(f"SELECT exit_date,pnl_total,exit_price,entry_price,shares FROM positions WHERE status='closed' AND exit_date IS NOT NULL "
                                f"AND entry_price IS NOT NULL AND id NOT IN ({ph})", ids))
    base = pnl.start_equity()
    for r in rows:
        r["realised"] = round(sum(v for d, v in done if d < r["date"]), 2)
        r["equity"] = round(base + r["pnl"] + r["realised"], 2)
    return sorted(rows, key=lambda r: r["date"], reverse=True)


def _covered() -> Dict[str, List[tuple]]:
    """{ticker: [(entry, exit, multiple)]} for the positions that remain."""
    ids = excluded_ids()
    cov: Dict[str, List[tuple]] = {}
    for p in db.q(f"SELECT ticker,tier,entry_date,exit_date,status FROM positions WHERE entry_date IS NOT NULL AND id NOT IN ({','.join('?' * len(ids)) or 'NULL'})", list(ids)):
        end = p["exit_date"] if p["status"] == "closed" and p["exit_date"] else "9999-12-31"
        cov.setdefault(p["ticker"], []).append((p["entry_date"], end, bench._mult(p["tier"])))
    return cov


def bench_stocks() -> List[Dict[str, Any]]:
    cov = _covered()
    out = []
    for r in db.q("SELECT * FROM bench_stock ORDER BY date DESC, ticker"):
        w = [m for a, b, m in cov.get(r["ticker"], []) if a <= r["date"] <= b]
        if w:                                                      # the ticker is still held that day by a position that remains
            out.append({**r, "weight": max(w)})
    return out


def bench_daily() -> List[Dict[str, Any]]:
    """bench_daily with EW / WTD / stock count and portfolio equity % recomputed from what remains. S&P 500 untouched."""
    stocks = bench_stocks()
    by: Dict[str, List[Dict[str, Any]]] = {}
    for s in stocks:
        if s["pct"] is not None:
            by.setdefault(s["date"], []).append(s)
    eq = {r["date"]: r["equity"] for r in pnl_daily()}
    base = pnl.start_equity()
    out = []
    for r in sorted(bench.daily(), key=lambda x: x["date"]):
        rows = by.get(r["date"], [])
        wsum = sum(x["weight"] for x in rows) or 1.0
        prev = bench._prev_td(r["date"])
        e, ep = eq.get(r["date"]), eq.get(prev) if prev else None
        if ep is None and e is not None and not any(d < r["date"] for d in eq):
            ep = base                                              # first day: change vs the starting equity
        out.append({**r, "ew_pct": (sum(x["pct"] for x in rows) / len(rows)) if rows else None,
                    "w_pct": (sum(x["pct"] * x["weight"] for x in rows) / wsum) if rows else None, "n_stocks": len(rows),
                    "equity": e, "equity_prev": ep, "port_pct": (e / ep - 1) if e and ep else None})
    return sorted(out, key=lambda x: x["date"], reverse=True)

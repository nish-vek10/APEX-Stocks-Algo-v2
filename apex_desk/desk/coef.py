# apex_desk/desk/coef.py
"""
APEX Coefficient (manager's scoring service): server-side client. The key never reaches the browser.
  GET {AC_API_URL}/api/friend/score?ticker=XYZ   header x-api-key: {AC_API_KEY}
  -> {"ticker","asof","model","ac" (0-100 or null = outside universe),"clip" ("0x"|"0.5x"|"1.0x"|"ineligible"),"summary"}
Errors come back as {"error": "..."}: 400 bad ticker, 401 key, 404 no data, 429 rate limit (Retry-After), 502 provider, 503 off.
Limits: 20 calls / minute, 300 / day -> results are cached per ticker for CACHE_MIN minutes (repeat clicks cost nothing).
Env (apex_desk/.env, never committed): AC_API_URL (no trailing slash; changes when the tunnel restarts), AC_API_KEY.
CLI: python -m desk coef AAPL [MSFT ...]
"""
from __future__ import annotations

import os
import re
import threading
import time
from typing import Any, Dict, Tuple

import requests

from desk import settings  # noqa: F401  (loads apex_desk/.env)

ROUTE = "/api/friend/score"
TICKER_RE = re.compile(r"^[A-Za-z0-9.\-]{1,10}$")
CACHE_MIN = 15
_cache: Dict[str, Tuple[float, Dict[str, Any]]] = {}
_lock = threading.Lock()

MESSAGES = {400: "Bad ticker", 401: "Coefficient key missing or wrong (check AC_API_KEY in .env)", 404: "No coefficient data for this ticker",
            429: "Rate limited (20 a minute, 300 a day)", 502: "Coefficient data provider unavailable", 503: "Coefficient service is switched off"}


class CoefError(Exception):
    def __init__(self, status: int, message: str, retry_after: str | None = None) -> None:
        super().__init__(message)
        self.status, self.message, self.retry_after = status, message, retry_after


def configured() -> bool:
    return bool(os.getenv("AC_API_URL") and os.getenv("AC_API_KEY"))


def score(ticker: str, fresh: bool = False) -> Dict[str, Any]:
    """Score one ticker. Cached for CACHE_MIN minutes unless fresh=True. Raises CoefError with the HTTP status to pass on."""
    t = (ticker or "").strip().upper()
    if not TICKER_RE.match(t):
        raise CoefError(400, "Ticker must be 1-10 letters, digits, '.' or '-'")
    if not configured():
        raise CoefError(503, "Coefficient not configured: set AC_API_URL and AC_API_KEY in apex_desk/.env, then restart the server")
    now = time.time()
    with _lock:
        hit = _cache.get(t)
        if hit and not fresh and now - hit[0] < CACHE_MIN * 60:
            return {**hit[1], "cached": True}
    url = os.environ["AC_API_URL"].rstrip("/") + ROUTE
    try:
        r = requests.get(url, params={"ticker": t}, headers={"x-api-key": os.environ["AC_API_KEY"]}, timeout=20)
    except requests.RequestException:
        raise CoefError(504, "Coefficient service unreachable (manager's PC or tunnel is off, or AC_API_URL has changed)")
    try:
        body = r.json()
    except ValueError:
        body = {}
    if not r.ok:
        if r.status_code in (520, 521, 522, 523, 524, 530):                    # Cloudflare: tunnel up but origin down
            raise CoefError(504, "Coefficient service offline (tunnel open, manager's app not answering)")
        msg = MESSAGES.get(r.status_code, f"Coefficient error {r.status_code}")
        if body.get("error") and r.status_code not in (401,):
            msg = f"{msg}: {body['error']}"
        raise CoefError(r.status_code, msg, r.headers.get("Retry-After"))
    out = {k: body.get(k) for k in ("ticker", "asof", "model", "ac", "clip", "summary")}
    out["ticker"] = out["ticker"] or t
    with _lock:
        _cache[t] = (now, out)
    return {**out, "cached": False}


if __name__ == "__main__":
    import json
    import sys
    for tk in sys.argv[1:] or ["AAPL"]:
        try:
            print(json.dumps(score(tk), indent=2))
        except CoefError as e:
            print(f"{tk}: {e.status} {e.message}")

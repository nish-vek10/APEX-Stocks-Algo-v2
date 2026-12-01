# apex_desk/scripts/ac_probe.py
"""Quick check of the APEX Coefficient service (same call the dashboard makes). Never prints the key.
Run from apex_desk/:  python scripts/ac_probe.py AAPL [MSFT ...]     (same as: python -m desk coef AAPL)"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from desk import coef  # noqa: E402

for t in sys.argv[1:] or ["AAPL"]:
    try:
        print(json.dumps(coef.score(t), indent=2))
    except coef.CoefError as e:
        print(f"{t}: {e.status} {e.message}" + (f" (retry after {e.retry_after}s)" if e.retry_after else ""))

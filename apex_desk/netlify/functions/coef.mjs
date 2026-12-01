// apex_desk/netlify/functions/coef.mjs
// APEX Coefficient proxy for the Netlify dashboard (same job as /api/coef in desk/api.py on localhost).
// The key stays server-side: browser -> /.netlify/functions/coef?ticker=XYZ (with the user's Supabase token) -> manager's API.
// Only signed-in desk users can call it (token checked against Supabase), so nobody else can spend the 20/min, 300/day quota.
// Netlify env vars: AC_API_URL, AC_API_KEY (secret), SUPABASE_URL, SUPABASE_ANON_KEY (already set for the build).

const MESSAGES = {400: "Bad ticker", 401: "Coefficient key missing or wrong (check AC_API_KEY in Netlify)", 404: "No coefficient data for this ticker",
  429: "Rate limited (20 a minute, 300 a day)", 502: "Coefficient data provider unavailable", 503: "Coefficient service is switched off"};
const json = (body, status = 200, extra = {}) => new Response(JSON.stringify(body), {status, headers: {"content-type": "application/json", "cache-control": "no-store", ...extra}});

export default async (req) => {
  const env = (k) => (process.env[k] || "").trim();
  const ticker = (new URL(req.url).searchParams.get("ticker") || "").trim().toUpperCase();
  if (!/^[A-Z0-9.\-]{1,10}$/.test(ticker)) return json({detail: "Ticker must be 1-10 letters, digits, '.' or '-'"}, 400);

  // 1) caller must be a signed-in desk user
  const token = (req.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (!token) return json({detail: "Not signed in"}, 401);
  try {
    const u = await fetch(`${env("SUPABASE_URL").replace(/\/$/, "")}/auth/v1/user`, {headers: {apikey: env("SUPABASE_ANON_KEY"), Authorization: `Bearer ${token}`}});
    if (!u.ok) return json({detail: "Session expired: sign in again"}, 401);
  } catch (e) {
    return json({detail: "Could not verify the session"}, 502);
  }

  // 2) call the manager's API with the server-side key
  if (!env("AC_API_URL") || !env("AC_API_KEY")) return json({detail: "Coefficient not configured: set AC_API_URL and AC_API_KEY in Netlify"}, 503);
  let r;
  try {
    r = await fetch(`${env("AC_API_URL").replace(/\/$/, "")}/api/friend/score?ticker=${encodeURIComponent(ticker)}`,
      {headers: {"x-api-key": env("AC_API_KEY")}, signal: AbortSignal.timeout(20000)});
  } catch (e) {
    return json({detail: "Coefficient service unreachable (manager's PC or tunnel is off, or AC_API_URL has changed)"}, 504);
  }
  let body = {};
  try { body = await r.json(); } catch (e) { /* non-JSON (Cloudflare error page) */ }
  if (!r.ok) {
    if ([520, 521, 522, 523, 524, 530].includes(r.status)) return json({detail: "Coefficient service offline (tunnel open, manager's app not answering)"}, 504);
    let msg = MESSAGES[r.status] || `Coefficient error ${r.status}`;
    if (body.error && r.status !== 401) msg += `: ${body.error}`;
    const ra = r.headers.get("retry-after");
    return json({detail: msg, retry_after: ra}, r.status, ra ? {"retry-after": ra} : {});
  }
  const out = {};
  for (const k of ["ticker", "asof", "model", "ac", "clip", "summary"]) out[k] = body[k] ?? null;
  out.ticker = out.ticker || ticker;
  out.cached = false;
  return json(out);
};

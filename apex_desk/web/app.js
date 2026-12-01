// apex_desk/web/app.js
(() => {
"use strict";
const $ = (s, r = document) => r.querySelector(s);
// Re-render only when the content really changed: the 15 s refresh must not rebuild identical DOM (flicker, restarted animations, lost hover/scroll).
const setHtml = (el, html) => { if (el.dataset.h === html) return false; el.innerHTML = html; el.dataset.h = html; return true; };
const fmt = (n, d = 2) => n == null || isNaN(n) ? "-" : Number(n).toLocaleString("en-GB", {minimumFractionDigits: d, maximumFractionDigits: d});
const pct = (n, d = 1) => n == null ? "-" : (n * 100).toFixed(d) + "%";
const usd = n => n == null ? "-" : "$" + fmt(n, 0);
const TRADABLE = ["A", "B", "W"];
const TIER_RANK = {A: 0, B: 1, W: 2, C: 3};
const BROKER_BLOCKED = ["close_only", "disabled", "short_only", "no_symbol"];      // symbols the broker will not open a long on
const state = {status: null, signals: [], filter: "tradable", setup: "", search: "", sort: "tier", cards: new Map(), charts: new Map(), tab: "signals", limit: 40, hover: null};
// Styling copied from the TradingView chart: EMA 10 red, 20 yellow, 50 purple, 200 white; Donchian(20) upper/lower blue, basis orange.
const LINES = {"EMA 10": "#ff5252", "EMA 20": "#ffeb3b", "EMA 50": "#9c27b0", "EMA 200": "#ffffff", "Donchian upper": "#2962ff", "Donchian lower": "#2962ff",
  "Donchian basis": "#ff6d00", "Breakout level (prior 20d high)": "#26a69a", "BB upper": "#5c6f9a", "BB mid": "#5c6f9a88", "BB lower": "#5c6f9a"};
const DASH = new Set(["Breakout level (prior 20d high)", "BB upper", "BB mid", "BB lower"]);
const DEFAULT_ON = new Set(["EMA 10", "EMA 20", "EMA 50", "EMA 200", "Donchian upper", "Donchian lower"]);
const THICK = new Set(["EMA 10", "EMA 20", "EMA 50", "EMA 200", "Donchian upper", "Donchian lower", "Donchian basis"]);
const LW15 = (window.devicePixelRatio || 1) >= 1.45 ? 1.5 : 2;      // lightweight-charts snaps widths to whole device pixels
const isTradable = s => TRADABLE.includes(s.tier) || !!s.watch;
const sv = () => state.tab === "signals" || state.tab === "watch";
let offsetMs = 0;
const LON = "Europe/London";
const P = (d, o) => Object.fromEntries(new Intl.DateTimeFormat("en-GB", {timeZone: LON, hourCycle: "h23", ...o}).formatToParts(d).map(x => [x.type, x.value]));
const fmtDT = iso => { const p = P(new Date(iso), {weekday: "short", day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit"}); return `${p.weekday} ${p.day}-${p.month}-${p.year} ${p.hour}:${p.minute}`; };
const fmtDate = iso => iso ? String(iso).slice(0, 10).split("-").reverse().join("-") : "";
const fmtTs = ts => ts ? `${fmtDate(ts)} ${String(ts).slice(11, 19)}` : "";
const dmy = fmtDate;
const todayISO = () => { const p = P(new Date(Date.now() + offsetMs), {year: "numeric", month: "2-digit", day: "2-digit"}); return `${p.year}-${p.month}-${p.day}`; };
const ageD = s => Math.max(0, Math.round((Date.parse(todayISO()) - Date.parse(s.signal_date)) / 864e5));
const ageTxt = s => { const n = ageD(s); return n === 0 ? "today" : n === 1 ? "1 day ago" : n + " days ago"; };
function tabRows() {
  const bd = state.status.board_date, board = new Set(state.signals.filter(s => !bd || s.signal_date >= bd).map(s => s.ticker));
  if (state.tab === "watch") return state.signals.filter(s => bd && s.signal_date < bd && isTradable(s) && !board.has(s.ticker));
  return state.signals.filter(s => !bd || s.signal_date >= bd);
}

async function api(path, opt) {
  if (window.DESK_CLOUD) return window.DESK_CLOUD.api(path, opt);
  const r = await fetch(path, opt && opt.body ? {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(opt.body)} : opt);
  if (!r.ok) { let m = r.statusText; try { m = (await r.json()).detail || m; } catch (e) {} throw new Error(m); }
  return r.json();
}
function toast(msg, err) { const t = $("#toast"); t.textContent = msg; t.className = "toast" + (err ? " err" : ""); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.add("hidden"), 4500); }
const reviewer = () => $("#reviewer").value || "Nish";
const tierLabel = k => (state.status.tiers[k] || {}).label || "Info only";

// ---------- header: the tab bar squeezes itself (font, padding, spacing) until every tab fits between the logo and the clocks ----------
const fitHeader = () => {
  const nav = $("#nav"), root = document.documentElement; let sc = 1;
  root.style.setProperty("--hs", "1");
  for (let i = 0; i < 24 && nav.scrollWidth > nav.clientWidth + 1 && sc > 0.5; i++) { sc -= 0.03; root.style.setProperty("--hs", sc.toFixed(2)); }
};
let fitTimer; window.addEventListener("resize", () => { clearTimeout(fitTimer); fitTimer = setTimeout(fitHeader, 120); });
(document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()).then(fitHeader); fitHeader();

// ---------- clock / countdown ring ----------
const CIRC = 2 * Math.PI * 52;
const STATES = ["s-ok", "s-warn", "s-crit", "s-locked", "s-open", "s-closed", "s-batch", "s-soon"];
const setState = (el, c) => { if (!el.classList.contains(c)) { el.classList.remove(...STATES); el.classList.add(c); } };
const dur = sec => { sec = Math.max(0, sec); const d = Math.floor(sec / 86400), t = [Math.floor(sec % 86400 / 3600), Math.floor(sec % 3600 / 60), sec % 60].map(x => String(x).padStart(2, "0")).join(":"); return d > 0 ? `${d}d ${t}` : t; };
let prevLocked = null;
function tick() {
  const s = state.status; if (!s) return;
  const now = new Date(Date.now() + offsetMs), n = +now;
  $("#clkLon").textContent = now.toLocaleTimeString("en-GB", {timeZone: "Europe/London"});
  $("#clkNy").textContent = now.toLocaleTimeString("en-GB", {timeZone: "America/New_York"});
  // 1) decision window: counts down only from the batch publication to the cut-off, then locks
  const cut = +new Date(s.cutoff_utc), rev = +new Date(s.review_open_utc), left = Math.floor((cut - n) / 1000), open = n >= rev && left > 0, box = $("#cdBox");
  if (open) {
    $("#cdTime").textContent = dur(left); $("#cdSub").textContent = `Cut-off ${fmtDT(s.cutoff_utc)} London`;
    setState(box, left < 900 ? "s-crit" : left < 7200 ? "s-warn" : "s-ok");
    $("#ringFg").style.strokeDashoffset = String(CIRC * (1 - Math.min(1, left * 1000 / Math.max(cut - rev, 1))));
  } else {
    setState(box, "s-locked"); $("#cdSub").textContent = `Reopens ${fmtDT(s.next_batch_utc)} London`;
    if (prevLocked === false) { box.classList.add("locking"); setTimeout(() => box.classList.remove("locking"), 2600); }
  }
  prevLocked = !open; state.windowOpen = open;
  // 2) US market
  const m = s.market || {}, mk = $("#tMarket");
  if (m.is_open && n < +new Date(m.close_utc)) {
    setState(mk, "s-open"); $("#mkTitle").textContent = "MARKET OPEN · CLOSES IN"; $("#mkTime").textContent = dur(Math.floor((+new Date(m.close_utc) - n) / 1000)); $("#mkSub").textContent = `Closes ${fmtDT(m.close_utc)} London`;
  } else if (!m.is_open && m.next_open_utc && n < +new Date(m.next_open_utc)) {
    setState(mk, "s-closed"); $("#mkTitle").textContent = "MARKET CLOSED · OPENS IN"; $("#mkTime").textContent = dur(Math.floor((+new Date(m.next_open_utc) - n) / 1000)); $("#mkSub").textContent = `Opens ${fmtDT(m.next_open_utc)} London`;
  } else { $("#mkTitle").textContent = "US MARKET"; $("#mkTime").textContent = "--:--:--"; $("#mkSub").textContent = "Updating market hours..."; }
  // 3) next signal batch
  const nb = +new Date(s.next_batch_utc), bl = Math.floor((nb - n) / 1000), bt = $("#tBatch");
  if (bl > 0) { setState(bt, bl < 600 ? "s-soon" : "s-batch"); $("#btTitle").textContent = "NEXT SIGNAL BATCH IN"; $("#btTime").textContent = dur(bl); $("#btSub").textContent = `Due ${fmtDT(s.next_batch_utc)} London`; }
  else { setState(bt, "s-soon"); $("#btTitle").textContent = "NEW BATCH DUE NOW"; $("#btTime").textContent = "00:00:00"; $("#btSub").textContent = "The scan is running; the board refreshes automatically"; }
}
document.querySelectorAll(".candles").forEach((c, k) => { for (let i = 0; i < 22; i++) { const e = document.createElement("i"); const r = Math.abs(Math.sin((i + 1) * (k + 3) * 12.9898) * 43758.5453) % 1; e.style.cssText = `--h:${(10 + r * 34).toFixed(0)}px;--t:${(5 + r * 6).toFixed(1)}s;--d:-${(r * 9).toFixed(1)}s`; c.appendChild(e); } });
setInterval(tick, 1000);

// ---------- greeting strip: time-of-day greeting + who is signed in (cloud user metadata, else the local reviewer) ----------
const GREET = {morning: "Good Morning", afternoon: "Good Afternoon", evening: "Good Evening"};   // greeting in title case, name in caps
const period = h => h >= 5 && h < 12 ? "morning" : h >= 12 && h < 17 ? "afternoon" : "evening";
function greetName() {
  const c = window.DESK_CLOUD && window.DESK_CLOUD.user ? window.DESK_CLOUD.user() : "";
  return (c || ($("#reviewer") && $("#reviewer").value) || "").toUpperCase();
}
function drawSpark() {                                                         // slow random-walk "price line" behind the glass, redrawn every ~45 s
  const pts = [], n = 64; let y = 46;
  for (let i = 0; i <= n; i++) { y = Math.max(30, Math.min(74, y + (Math.random() - .47) * 7 - (i > n * .7 ? 0.9 : 0))); pts.push([i / n * 860, y]); }   // ends left of the date panel
  const d = pts.map((q, i) => (i ? "L" : "M") + q[0].toFixed(1) + " " + q[1].toFixed(1)).join(" ");
  const line = $("#gSpark"), fill = $("#gFill"), dot = $("#gDot"); if (!line) return;
  line.setAttribute("d", d); fill.setAttribute("d", d + " L860 80 L0 80 Z");
  const len = 6000;                                                       // > on-screen length (non-scaling stroke dashes are in screen px)
  line.style.strokeDasharray = len; line.style.setProperty("--len", len); line.style.animation = "none"; void line.getBoundingClientRect();
  line.style.animation = "gDraw 7s cubic-bezier(.4,0,.2,1) forwards";
  const last = pts[pts.length - 1]; dot.style.left = (last[0] / 10) + "%"; dot.style.top = `calc(22% + ${(78 * last[1] / 80).toFixed(2)}%)`; dot.style.visibility = "hidden"; setTimeout(() => dot.style.visibility = "", 6200);   // tip appears once the line reaches it
}
function greet() {
  const el = $("#greet"); if (!el) return;
  const now = new Date(Date.now() + offsetMs), pr = period(now.getHours());                        // the viewer's own local time
  if (!el.classList.contains("p-" + pr)) { el.classList.remove("p-morning", "p-afternoon", "p-evening"); el.classList.add("p-" + pr); }
  $("#gHello").textContent = GREET[pr];
  const nm = greetName(); $("#gName").textContent = nm || " "; $(".g-comma").style.display = nm ? "" : "none";
  const st = state.status;
  $("#gKicker").textContent = st ? (st.window_open ? "DECISION WINDOW OPEN" : "REVIEW LOCKED UNTIL THE NEXT BATCH") : "WELCOME BACK";
  $("#gDate").textContent = now.toLocaleDateString("en-GB", {weekday: "short", day: "2-digit", month: "short", year: "numeric"}).toUpperCase();
  $("#gSub").textContent = `${now.toLocaleTimeString("en-GB", {hour: "2-digit", minute: "2-digit"})} local · ${Intl.DateTimeFormat().resolvedOptions().timeZone.replace("_", " ")}`;
}
drawSpark(); setInterval(drawSpark, 45000); setInterval(greet, 20000);

// ---------- account button (cloud only): red = signed in (menu offers Sign out), green = signed out (menu offers Sign in) ----------
function renderAcct() {
  const C = window.DESK_CLOUD, box = $("#acct"); if (!box) return;
  if (!C || !C.signedIn) { box.classList.add("hidden"); return; }                 // local dashboard has no sign-in
  const on = C.signedIn();
  box.classList.remove("hidden"); box.classList.toggle("off", !on);
  $("#acctBtn").title = on ? `Signed in as ${C.user()}` : "Not signed in";
  $("#acctLbl").textContent = on ? "SIGNED IN AS" : "NOT SIGNED IN";
  $("#acctName").textContent = on ? C.user() : "GUEST";
  $("#acctMail").textContent = on ? C.email() : "Sign in to review and confirm setups";
  $("#acctActTxt").textContent = on ? "SIGN OUT" : "SIGN IN";
}
const acctMenu = open => { $("#acctMenu").classList.toggle("hidden", !open); $("#acctBtn").setAttribute("aria-expanded", String(open)); };
$("#acctBtn").addEventListener("click", e => { e.stopPropagation(); renderAcct(); acctMenu($("#acctMenu").classList.contains("hidden")); });
$("#acctMenu").addEventListener("click", e => e.stopPropagation());
document.addEventListener("click", () => acctMenu(false));
document.addEventListener("keydown", e => { if (e.key === "Escape") acctMenu(false); });
$("#acctAct").addEventListener("click", async () => {
  const C = window.DESK_CLOUD; if (!C) return;
  const b = $("#acctAct"); b.disabled = true;
  try { if (C.signedIn()) await C.signOut(); else C.signIn(); } catch (e) { b.disabled = false; toast("Sign out failed: " + e.message, true); }
});
window.DESK_ACCT_CHANGED = () => { renderAcct(); greet(); };

// coefficient box: right edge lines up with the 4th KPI card (Open positions); never runs into the timers
function fitAc() {
  const box = $("#acBox"), k = document.querySelectorAll("#kpis .kpi")[3]; if (!box || box.classList.contains("hidden") || !k) return;
  const b = box.getBoundingClientRect(); let w = k.getBoundingClientRect().right - b.left;
  const tm = $(".timers"); if (tm) { const t = tm.getBoundingClientRect(); if (t.left > b.left && t.top < b.bottom && t.bottom > b.top) w = Math.min(w, t.left - b.left - 24); }
  box.style.maxWidth = "none"; box.style.width = w > 420 ? Math.floor(w) + "px" : "";
}
let fitAcT; window.addEventListener("resize", () => { clearTimeout(fitAcT); fitAcT = setTimeout(fitAc, 120); });

// ---------- APEX Coefficient (manager's score): local dashboard only, proxied by /api/coef so the key stays server-side ----------
const acState = {};                                                               // ticker -> last result (cached 15 min on the server too)
const acOn = () => true;                                                          // local: /api/coef (FastAPI); cloud: Netlify function
const acCls = r => !r ? "" : r.ac == null ? "na" : r.ac >= 65 ? "hi" : r.ac >= 45 ? "mid" : "lo";
const acChip = t => { const r = acState[t]; return !r ? "AC" : r.ac == null ? "AC n/a" : `AC ${r.ac} · ${r.clip}`; };
async function acFetch(t, fresh) {
  t = t.toUpperCase();
  const c = acState[t];
  if (!fresh && c && Date.now() - c._at < 15 * 60000) return {...c, cached: true};   // 15 min browser cache: repeat clicks cost no API calls
  const r = await api(`/api/coef?ticker=${encodeURIComponent(t)}${fresh ? "&fresh=true" : ""}`);
  r._at = Date.now(); acState[(r.ticker || t).toUpperCase()] = r; return r;
}
function acShow(r, err) {
  const out = $("#acOut"); if (!out) return;
  out.className = "ac-out " + (err ? "err" : acCls(r));
  $("#acArc").style.strokeDashoffset = String(157.08 * (1 - (err || r.ac == null ? 0 : Math.max(0, Math.min(100, r.ac)) / 100)));
  $("#acVal").textContent = err ? "!" : r.ac == null ? "n/a" : r.ac;
  $("#acTk").textContent = err ? (err.t || "ERROR") : r.ticker;
  $("#acClip").textContent = err ? "ERROR" : (r.clip || "-").toUpperCase();
  $("#acSum").textContent = err ? err.message : (r.summary || "");
  $("#acAsof").textContent = err ? "" : `${r.model || ""} · as of ${r.asof ? fmtTs(r.asof.replace("T", " ")) + " UTC" : "-"}${r.cached ? " · cached" : ""}`;
}
if (acOn() && $("#acBox")) {
  $("#acBox").classList.remove("hidden");
  $("#acForm").addEventListener("submit", async e => {
    e.preventDefault();
    const t = $("#acTicker").value.trim().toUpperCase(); if (!t) return;
    const b = $("#acGo"); b.disabled = true; $("#acOut").classList.add("ac-busy");
    try { acShow(await acFetch(t, e.submitter && e.submitter.dataset.fresh)); document.querySelectorAll(".card").forEach(c => { const s = state.signals.find(x => String(x.id) === c.dataset.id); const k = c.querySelector('[data-f="ac"]'); if (s && k && s.ticker === t) { k.className = "acb " + acCls(acState[t]); k.textContent = acChip(t); } }); }
    catch (err) { err.t = t; acShow(null, err); }
    finally { b.disabled = false; $("#acOut").classList.remove("ac-busy"); }
  });
}

// ---------- hero / KPIs / dock ----------
function renderHero() {
  const s = state.status, c = s.counts, rev = c.trade + c.skip;
  $("#heroTitle").textContent = state.tab === "watch" ? `WATCHLIST FOR THE ${fmtDate(s.session_date)} US OPEN` : `REVIEW SETUPS FOR THE ${fmtDate(s.session_date)} US OPEN`;
  const nb = t => `<b class="nb">${t}</b>`;                                  // bold chunk that never breaks across lines (dates, times)
  const ln = t => `<span class="ln">${t}</span>`;                            // one sentence per line, so wrapping stays tidy
  setHtml($("#heroSub"), state.tab === "watch"
    ? ln(`Older setups that were not traded stay here, tagged with their <b>signal date</b> and <b>last decision</b>.`) +
      ln(`Candles and numbers refresh after every daily scan.`) +
      ln(`Trade any of them at the next open on ${nb(s.open_london + " London")}, or leave them here.`)
    : ln(`Latest signals formed at the close of ${nb(fmtDate(s.board_date) || "n/a")}.`) +
      ln(`Orders go out at the US open on ${nb(s.open_london + " London")}.`) +
      ln(`Choose <b>Trade</b> or <b>Don't trade</b> for each setup, then confirm the batch before the cut-off.`) +
      ln(`Older setups are on the <b>Watchlist</b> tab.`));
  $("#revBar").style.width = (c.tradable ? rev / c.tradable * 100 : 0) + "%";
  $("#revText").textContent = `${rev} of ${c.tradable} tradable setups reviewed  ·  ${c.trade} Trade  ·  ${c.skip} Don't trade  ·  ${c.undecided} still to review`;
}
function renderKpis() {
  const s = state.status, c = s.counts, ex = s.exposure, b = s.batch, bt = c.by_tier;
  const cn = b.confirmed_count ?? c.trade, cr = b.confirmed_risk ?? b.est_risk, crp = b.confirmed_risk_pct ?? b.est_risk_pct;   // confirmed = Trade decisions waiting + already queued
  const gx = ex.gross_x + (b.confirmed_gross_x ?? b.est_gross_x), cap = s.max_gross_x || 5;
  const k = [
    ["Tradable setups", c.tradable, `A ${bt.A || 0}  ·  B ${bt.B || 0}  ·  W ${bt.W || 0}  ·  Info only ${bt.C || 0}`, "", null],
    ["Confirmed trades", cn, `${usd(cr)} estimated risk (${fmt(crp, 2)}% of equity)`, crp > 20 ? "warn" : "", Math.min(100, crp / 20 * 100)],
    ["Projected gross", fmt(gx, 2) + "x", `Now ${fmt(ex.gross_x, 2)}x  ·  cap ${cap}x`, gx > cap ? "bad" : gx > cap * .8 ? "warn" : "", Math.min(100, gx / cap * 100)],
    ["Open positions", `${ex.open_positions}/${s.max_positions}`, `${b.free_slots} slots free  ·  max ${s.max_per_ticker} per ticker`, "", ex.open_positions / s.max_positions * 100],
    ["Open stop risk", fmt(ex.open_risk_pct, 1) + "%", `${usd(ex.open_risk)} lost if every stop is hit`, ex.open_risk_pct > 30 ? "warn" : "", Math.min(100, ex.open_risk_pct / 40 * 100)],
    ["Equity", usd(s.equity), s.executor ? `${String(s.executor.broker).toUpperCase()} snapshot at ${s.executor.ts.slice(11, 16)} UTC` : "No broker snapshot yet", "", null],
  ];
  const d0 = (state.pnlDaily || [])[0];                                          // newest close-of-business snapshot
  const snapAt = s.executor ? `MT5 snapshot at ${s.executor.ts.slice(11, 16)} UTC` : "No MT5 snapshot yet";                         // same wording and source as the Equity card
  k.push(d0 ? ["Live PnL &rsaquo;", sgn(d0.pnl), d0.live ? snapAt : `Close of ${dmy(d0.date)}`, d0.pnl >= 0 ? "ok" : "bad", null, "pnl"]
            : ["Live PnL &rsaquo;", "-", "First snapshot after the next close", "", null, "pnl"]);
  setHtml($("#kpis"), k.map(([t, v, sub, cls, bar, id]) => `<div class="kpi ${cls}${id ? " clk" : ""}"${id ? ` data-k="${id}" title="Click for every day"` : ""}><small>${t}</small><b>${v}</b><em>${sub}</em>${bar == null ? "" : `<div class="bar"><i style="width:${bar}%"></i></div>`}</div>`).join(""));
}
const sgn = (v, d = 0) => v == null ? "-" : `${v >= 0 ? "+" : "-"}$${Math.abs(v).toLocaleString("en-GB", {maximumFractionDigits: d})}`;
$("#kpis").onclick = e => { if (e.target.closest("[data-k=pnl]")) openPnlModal(); };
function pnlModalHtml() {
  const d = state.pnlDaily || [];
  const cols = [["Date", r => `<b>${dmy(r.date)}</b>${r.live ? ' <span class="badge b-live">LIVE</span>' : ""}`], ["Combined PnL", r => pnlCell(r.pnl)], ["vs prior day", r => r.chg == null ? "" : pnlCell(r.chg)],
    ["Equity", r => r.equity == null ? "" : usd(r.equity)], ["Equity %", r => bpct(r.eq_pct)], ["Open positions", r => r.n_open, "c"], ["New opened", r => r.n_opened || "", "c"],
    ["Risk of those", r => r.n_opened ? usd(r.risk_opened) : ""], ["Total open risk", r => usd(r.risk_open)]];
  const start = d.length && d[0].equity != null ? d[0].equity - d[0].pnl - (d[0].realised || 0) : null;                      // starting equity = equity - all P&L since inception
  const rows = d.map((r, i) => { const prev = d[i + 1] ? d[i + 1].equity : start; return {...r, chg: d[i + 1] ? r.pnl - d[i + 1].pnl : null, eq_pct: r.equity != null && prev ? r.equity / prev - 1 : null}; });
  const cl = c => c[2] ? ` class="${c[2]}"` : "";
  return `<table><thead><tr>${cols.map(c => `<th${cl(c)}>${c[0]}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr>${cols.map(c => `<td${cl(c)}>${c[1](r)}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="${cols.length}" class="muted">No snapshots yet. The first one is taken after the next US close.</td></tr>`}</tbody></table>`;
}
async function openPnlModal() { try { state.pnlDaily = await api("/api/pnl/daily"); } catch (e) { /* keep the last copy */ } $("#pnlBody").innerHTML = pnlModalHtml(); $("#pnlModal").classList.remove("hidden"); }
$("#pnlClose").onclick = () => $("#pnlModal").classList.add("hidden");
$("#pnlModal").onclick = e => { if (e.target.id === "pnlModal") $("#pnlModal").classList.add("hidden"); };
function renderAction() {
  $("#dock").classList.toggle("hidden", !sv());
  const s = state.status, b = s.batch, c = s.counts, queued = c.queued > 0 || c.executed > 0;
  $("#btnConfirm").textContent = queued ? `QUEUED FOR THE OPEN (${c.queued + c.executed})` : `TRADE ALL CONFIRMED (${b.count})`;
  $("#btnConfirm").disabled = queued || !b.count || !state.windowOpen;
  $("#btnUnlock").classList.toggle("hidden", !(c.queued > 0 && state.windowOpen));
  let t = `<b>${c.trade}</b> Trade, <b>${c.skip}</b> Don't trade, <b>${c.undecided}</b> still to review. `;
  if (queued) t += `<b>Batch locked.</b> Orders are placed at the US open (${s.open_london} London).`;
  else if (!state.windowOpen) t += `Review is locked. It reopens with the next signal batch (<span class="nb">${fmtDT(s.next_batch_utc)} London</span>).`;
  else t += `Estimated risk ${usd(b.est_risk)} (${fmt(b.est_risk_pct, 2)}% of equity), notional ${usd(b.est_notional)}.`;
  setHtml($("#actionSummary"), t);
  const msgs = [];
  if (!s.last_scan) msgs.push(["bad", "No scan has run yet. Click Re-scan, or wait for the scheduled scan at 17:20 ET (22:20 London)."]);
  else if (s.data_late && s.data_late.late) {                                    // only when the batch is genuinely overdue
    msgs.push(["warn", `Signals for <b>${dmy(s.data_late.expected)}</b> are late: the price data has not refreshed yet (latest candles: ${dmy(s.data_late.have)}). The desk is retrying and will publish the new batch automatically.`]);
  }
  (b.warnings || []).forEach(w => msgs.push(["warn", w]));
  const bn = $("#banner"); bn.classList.toggle("hidden", !msgs.length);
  if (msgs.length) { bn.className = "banner " + msgs[0][0]; setHtml(bn, msgs.map(m => m[1]).join("<br>")); }
}

// ---------- chips / legend / filters ----------
function renderChips() {
  const rows = tabRows(), tr = rows.filter(isTradable), bt = {}, T = state.status.tiers;
  rows.forEach(r => bt[r.tier] = (bt[r.tier] || 0) + 1);
  const c = {tradable: tr.length, undecided: tr.filter(x => x.decision === "none").length, trade: tr.filter(x => x.decision === "trade").length, skip: tr.filter(x => x.decision === "skip").length};
  const defs = [["tradable", "All tradable", c.tradable], ["A", "A", bt.A || 0, "var(--tA)", T.A.label], ["B", "B", bt.B || 0, "var(--tB)", T.B.label], ["W", "W", bt.W || 0, "var(--tW)", T.W.label],
    ["undec", "Still to review", c.undecided], ["trade", "Trade", c.trade], ["skip", "Don't trade", c.skip], ["C", "Info only", bt.C || 0]];
  if (setHtml($("#chips"), defs.map(([k, l, n, col, tip]) => `<button class="chip ${state.filter === k ? "on" : ""}" data-k="${k}" ${tip ? `title="${tip}"` : ""}>${col ? `<b class="ltr" style="color:${col}">${k}</b>${tip}` : l}<i>${n}</i></button>`).join("")))
    $("#chips").querySelectorAll(".chip").forEach(b => b.onclick = () => { state.filter = b.dataset.k; state.limit = 40; renderChips(); renderList(true); });
  const sel = $("#setupSel"); if (sel.options.length <= 1) Object.entries(state.status.setup_info).forEach(([k, v]) => sel.add(new Option(v.label, k)));
  setHtml($("#tierLegend"), ["A", "B", "W"].map(k => `<span><b style="color:var(--t${k})">${k}</b> ${T[k].label}: ${T[k].backtest} (risk ×${T[k].risk_mult})</span>`).join(""));
}
function visibleSignals() {
  let r = tabRows(); const f = state.filter;
  if (f === "tradable") r = r.filter(isTradable);
  else if (f === "undec") r = r.filter(s => isTradable(s) && s.decision === "none");
  else if (f === "trade") r = r.filter(s => isTradable(s) && s.decision === "trade");
  else if (f === "skip") r = r.filter(s => isTradable(s) && s.decision === "skip");
  else r = r.filter(s => s.tier === f);
  if (state.setup) r = r.filter(s => (s.setup_tags || s.setup || "").split("+").includes(state.setup));
  if (state.search) r = r.filter(s => s.ticker.includes(state.search.toUpperCase()));
  const dkey = state.tab === "watch" ? s => -Date.parse(s.signal_date) / 864e5 * 100 : () => 0;
  const key = {tier: s => dkey(s) * 1000 + TIER_RANK[s.tier] * 10 + (s.dist200 + 2), dist: s => s.dist200, ticker: s => s.ticker, risk: s => -s.est_risk}[state.sort];
  return r.sort((a, b) => key(a) > key(b) ? 1 : -1);
}

// ---------- cards ----------
function prevTag(s) {
  const bd = state.status.board_date; if (!bd || s.signal_date >= bd) return "";
  const l = s.last_decision, d = dmy(s.last_decision_date);
  if (l === "skip") return `<span class="badge b-warn">Skipped ${d}</span>`;
  if (l === "trade") return `<span class="badge b-warn">Marked trade ${d}, not queued</span>`;
  return s.decision === "none" && s.exec_status === "none" ? `<span class="badge b-warn">Not reviewed</span>` : "";     // reviewed or queued this session: not "not reviewed"
}
const effRisk = s => s.risk_pct != null ? s.risk_pct : (state.status.risk_pct || 0.01) * (s.risk_mult || 1);
const defRisk = s => s.risk_pct_default != null ? s.risk_pct_default : (state.status.risk_pct || 0.01) * (s.risk_mult || 1);
function cardHtml(s) {
  const info = !isTradable(s), T = state.status.tiers[s.tier] || {}, SI = state.status.setup_info[s.setup] || {};
  const setupBadge = s.setup === "BRK" ? "Breakout" : (SI.label || s.setup);
  return `
  <div class="chead"><span class="tk">${s.ticker}</span>
    <span class="badge b-${s.tier}">${s.tier} ${info ? "info" : (T.label || "")}</span>
    <span class="badge b-s">${setupBadge}${s.setup_tags && s.setup_tags.includes("+") ? " +" : ""}</span>
    <span class="badge b-s">Stage ${s.stage} ${s.stage_name}</span>
    <span class="badge b-age" title="Signal formed at the close of ${s.signal_date}">Signal ${dmy(s.signal_date)} &middot; ${ageTxt(s)}</span>
    ${prevTag(s)}${s.watch && !TRADABLE.includes(s.tier) ? '<span class="badge b-star">&#9733; Starred</span>' : ""}<span class="badge b-bad hidden" data-f="bm"></span>
    <span class="right">${acOn() ? `<button class="acb ${acCls(acState[s.ticker])}" data-f="ac" title="APEX Coefficient score (click to fetch, shift-click to refresh)">${acChip(s.ticker)}</button>` : ""}<span class="rm" title="Tier risk multiple">Risk ×${s.risk_mult || 1}</span><span class="state" data-f="state"></span>
    <a href="https://www.tradingview.com/chart/?symbol=${s.ticker}" target="_blank" rel="noopener">OPEN IN TRADINGVIEW &#8599;</a></span></div>
  <div class="hint-bt">${info ? "Info only. Star it to make it tradable and keep it on the Watchlist." : (s.setup !== "BRK" && SI.backtest ? "Backtest: " + SI.backtest : "Tier " + s.tier + " backtest: " + (T.backtest || ""))}</div>
  <div class="metrics">
    <div><small>${s.sig_close && Math.abs(s.close / s.sig_close - 1) > 0.0005 ? "Last close" : "Close"}</small><b>$${fmt(s.close)}${s.sig_close && Math.abs(s.close / s.sig_close - 1) > 0.0005 ? ` <span class="${s.close >= s.sig_close ? "pos" : "neg"} sm">${pct(s.close / s.sig_close - 1)} vs signal $${fmt(s.sig_close)}</span>` : ""}</b></div>
    <div><small>vs EMA200</small><b class="${s.dist200 < 0 ? "neg" : "pos"}">${pct(s.dist200)}</b></div>
    <div><small>Stage 2 age</small><b>${s.days_since_s2 > 900 ? "n/a" : s.days_since_s2 + " bars"}</b></div>
    <div><small>Stop (ref)</small><b>$${fmt(s.stop_price)} <span class="muted">(${pct(s.stop_pct)})</span></b></div>
    <div><small>Size</small><b>${fmt(s.est_shares, 0)} sh</b></div>
    <div><small>Risk / Notional</small><b>${usd(s.est_risk)} / ${usd(s.est_notional)}</b></div>
  </div>
  <div class="metrics sub">
    <div><small>ATR14</small><b>${pct(s.atr_pct)}</b></div><div><small>Vol ratio</small><b>${fmt(s.volume_ratio)}</b></div>
    <div><small>RSI</small><b>${fmt(s.rsi, 0)}</b></div><div><small>Avg $ volume (20d)</small><b>${usd(s.avg_dollar_vol)}</b></div>
    <div><small>Open in same ticker</small><b>${s.open_same_ticker}/${state.status.max_per_ticker}</b></div><div><small>Signal / data as of</small><b>${fmtDate(s.signal_date)} / ${fmtDate(s.as_of || s.signal_date)}</b></div>
  </div>
  <div class="chart" data-f="chart"><div class="ph">Loading chart…</div></div>
  <div class="legend">${Object.keys(LINES).map(n => `<span class="lg ${DEFAULT_ON.has(n) ? "on" : ""}" data-n="${n}"><i style="background:${LINES[n]}"></i>${n}</span>`).join("")}</div>
  ${info ? `<div class="decide"><button class="star" data-f="star">&#9734; STAR TO TRADE</button><span class="muted">Starring keeps it on the Watchlist and lets you trade it with a manual risk (default ${pct((state.status.risk_pct || 0.01) * (state.status.manual_risk_mult || 0.5), 2)} of equity).</span></div>` :
  `<div class="decide"><button class="go" data-f="go">&#10004; TRADE</button><button class="no" data-f="no">&#10006; DON'T TRADE</button><input data-f="note" placeholder="Note (optional)">
    <div class="riskrow"><label>Risk per trade <input data-f="risk" type="number" step="0.05" min="0.05" max="${(state.status.max_risk_pct || 0.02) * 100}"> % of equity</label><span class="rdef" data-f="rdef"></span><button class="lnk" data-f="rreset">Reset to default</button></div></div>`}`;
}
function decorate(s, el) {
  el.className = "card t" + s.tier + (!isTradable(s) ? " info" : "") + (s.decision === "trade" ? " trade" : s.decision === "skip" ? " skip" : "");
  const st = el.querySelector('[data-f="state"]'), es = s.exec_status;
  if (es === "none") { st.className = "state" + (isTradable(s) && s.decision === "none" ? " await" : ""); st.textContent = isTradable(s) && s.decision === "none" ? "TO REVIEW" : ""; }
  else { st.className = "state " + es; st.textContent = es.toUpperCase() + (s.exec_detail && es !== "queued" ? " : " + s.exec_detail : ""); }
  if (isTradable(s)) {
    const go = el.querySelector('[data-f="go"]'), no = el.querySelector('[data-f="no"]'), n = el.querySelector('[data-f="note"]'), lock = !!s.locked_reason;
    go.classList.toggle("on", s.decision === "trade"); no.classList.toggle("on", s.decision === "skip");
    const bmode = BROKER_BLOCKED.includes(s.broker_mode) ? s.broker_mode : "", bm = el.querySelector('[data-f="bm"]');
    bm.classList.toggle("hidden", !bmode); bm.textContent = bmode ? "BROKER: " + bmode.replace(/_/g, " ").toUpperCase() : ""; bm.title = "The broker will not open new trades on this symbol. Execution would be rejected.";
    go.disabled = lock || (!!bmode && s.decision !== "trade"); no.disabled = n.disabled = lock;
    go.title = bmode && s.decision !== "trade" ? "Broker does not allow new trades on this symbol (" + bmode.replace(/_/g, " ") + ")" : (s.locked_reason || ""); no.title = s.locked_reason || "";
    if (document.activeElement !== n) n.value = s.note || "";
    const ri = el.querySelector('[data-f="risk"]'), rr = el.querySelector('[data-f="rreset"]'), eff = effRisk(s), df = defRisk(s), ovr = Math.abs(eff - df) > 1e-9;
    if (document.activeElement !== ri) ri.value = (eff * 100).toFixed(2);
    ri.disabled = lock; ri.classList.toggle("ovr", ovr); rr.disabled = lock; rr.classList.toggle("hidden", !ovr);
    el.querySelector('[data-f="rdef"]').textContent = ovr ? `default ${(df * 100).toFixed(2)}%` : `default (${(df * 100).toFixed(2)}%)`;
  }
}
async function decide(s, d, el) {
  try { await api(`/api/signals/${s.id}/decision`, {body: {decision: d, by: reviewer(), note: (el.querySelector('[data-f="note"]') || {}).value || ""}}); await refresh(); }
  catch (e) { toast(e.message, true); }
}
function buildCard(s) {
  const el = document.createElement("div"); el.dataset.id = s.id; el.innerHTML = cardHtml(s);
  const acb = el.querySelector('[data-f="ac"]');
  if (acb) acb.onclick = async e => { e.stopPropagation(); acb.classList.add("busy"); acb.textContent = "AC …";
    try { const r = await acFetch(s.ticker, e.shiftKey); acb.className = "acb " + acCls(r); acb.textContent = acChip(s.ticker); acb.title = r.summary || ""; acShow(r); }
    catch (err) { acb.className = "acb lo"; acb.textContent = "AC ×"; acb.title = err.message; toast(err.message, true); } };
  el.onmouseenter = () => state.hover = {s, el}; el.onmouseleave = () => { if (state.hover && state.hover.el === el) state.hover = null; };
  if (!isTradable(s)) {
    el.querySelector('[data-f="star"]').onclick = async () => { try { await api(`/api/signals/${s.id}/watch`, {body: {by: reviewer()}}); toast(`${s.ticker} is starred: it is now tradable and stays on the Watchlist.`); await refresh(); } catch (e) { toast(e.message, true); } };
  }
  if (isTradable(s)) {
    const setRisk = async v => { try { await api(`/api/signals/${s.id}/risk`, {body: {risk_pct: v, by: reviewer()}}); await refresh(); } catch (e) { toast(e.message, true); await refresh(); } };
    el.querySelector('[data-f="risk"]').onchange = e => { const v = parseFloat(e.target.value) / 100; if (v > 0) setRisk(v); };
    el.querySelector('[data-f="rreset"]').onclick = () => setRisk(defRisk(s));
    el.querySelector('[data-f="go"]').onclick = () => decide(s, s.decision === "trade" ? "none" : "trade", el);
    el.querySelector('[data-f="no"]').onclick = () => decide(s, s.decision === "skip" ? "none" : "skip", el);
    el.querySelector('[data-f="note"]').onchange = () => { if (s.decision !== "none") decide(s, s.decision, el); };
  }
  decorate(s, el); io.observe(el); return el;
}
function baseChart(host) {                                                     // shared chart look (signal cards and Executed cards)
  return LightweightCharts.createChart(host, {width: host.clientWidth, height: host.clientHeight, layout: {background: {type: "solid", color: "rgba(0,0,0,0)"}, textColor: "#93a3c3", fontFamily: "JetBrains Mono, Inter, monospace", fontSize: 11},
    grid: {vertLines: {color: "rgba(255,255,255,.04)"}, horzLines: {color: "rgba(255,255,255,.04)"}}, rightPriceScale: {borderColor: "rgba(255,255,255,.1)"},
    timeScale: {borderColor: "rgba(255,255,255,.1)", tickMarkFormatter: (t, type) => {   // t may be a "YYYY-MM-DD" string, a unix timestamp or a {year,month,day} object depending on the library path
      let y, m, d;
      if (typeof t === "string") [y, m, d] = t.slice(0, 10).split("-");
      else if (typeof t === "number") { const x = new Date(t * 1000); y = x.getUTCFullYear(); m = x.getUTCMonth() + 1; d = x.getUTCDate(); }
      else if (t) { y = t.year; m = t.month; d = t.day; }
      if (y == null) return "";
      m = String(m).padStart(2, "0"); d = String(d).padStart(2, "0");
      return type === 0 ? `${y}` : type === 1 ? `${m}-${y}` : `${d}-${m}`;
    }},
    localization: {dateFormat: "dd-MM-yyyy"}, crosshair: {mode: 0}});
}
const io = new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { io.unobserve(e.target); loadChart(e.target); } }), {rootMargin: "600px"});
async function loadChart(el) {
  const s = state.signals.find(x => String(x.id) === el.dataset.id); if (!s) return;
  const host = el.querySelector('[data-f="chart"]');
  try {
    const d = await api(`/api/chart/${s.ticker}?sid=${encodeURIComponent(s.sid || (s.signal_date + "|" + s.ticker))}`);
    host.innerHTML = "";
    const ch = baseChart(host);
    const cs = ch.addCandlestickSeries({upColor: "#26a69a", downColor: "#ef5350", wickUpColor: "#26a69a", wickDownColor: "#ef5350", borderVisible: false});
    cs.setData(d.candles);
    const prior = d.signals.filter(t => t < s.signal_date).slice(-3).map(t => ({time: t, position: "belowBar", color: "#5c6f9a", shape: "arrowUp", text: ""}));
    cs.setMarkers(prior.concat([{time: s.signal_date, position: "belowBar", color: s.tier === "W" ? "#7aa2ff" : "#22d39a", shape: "arrowUp", text: s.setup === "BRK" ? "BREAKOUT" : (state.status.setup_info[s.setup] || {}).label.toUpperCase()}]));
    cs.createPriceLine({price: s.stop_price, color: "#ff5d73", lineWidth: 1, lineStyle: 2, title: `Stop ${state.status.atr_multiplier}xATR`});
    cs.createPriceLine({price: s.sig_close || s.close, color: "#cfd8ee", lineWidth: 1, lineStyle: 3, title: "Signal close"});
    const vol = ch.addHistogramSeries({priceFormat: {type: "volume"}, priceScaleId: "vol"});
    ch.priceScale("vol").applyOptions({scaleMargins: {top: 0.82, bottom: 0}}); vol.setData(d.volume);
    const ser = {};
    Object.keys(LINES).forEach(n => {
      const l = ch.addLineSeries({color: LINES[n], lineWidth: THICK.has(n) ? LW15 : 1, lineStyle: DASH.has(n) ? 2 : 0, priceLineVisible: false, lastValueVisible: false, visible: DEFAULT_ON.has(n)});
      l.setData(d.lines[n] || []); ser[n] = l;
    });
    el.querySelectorAll(".lg").forEach(b => b.onclick = () => { const on = !b.classList.contains("on"); b.classList.toggle("on", on); ser[b.dataset.n].applyOptions({visible: on}); });
    const n = d.candles.length; ch.timeScale().setVisibleLogicalRange({from: Math.max(0, n - 130), to: n + 4});
    new ResizeObserver(() => ch.applyOptions({width: host.clientWidth})).observe(host);
    state.charts.set(s.id, ch);
  } catch (e) { host.innerHTML = `<div class="ph" style="animation:none">Chart unavailable: ${e.message}</div>`; }
}
function renderList(rebuild) {
  const vis = visibleSignals(), lim = vis.slice(0, state.limit), wrap = $("#cards"), ids = lim.map(s => String(s.id)).join(",");
  if (rebuild || wrap.dataset.ids !== ids) {
    state.charts.forEach(c => { try { c.remove(); } catch (e) {} }); state.charts.clear();
    wrap.innerHTML = ""; wrap.dataset.ids = ids;
    let last = null;
    lim.forEach(s => {
      if (state.tab === "watch" && s.signal_date !== last) {
        last = s.signal_date; const g = document.createElement("div"); g.className = "grp";
        g.innerHTML = `<b>Signal of ${dmy(s.signal_date)}</b><span>${ageTxt(s)} &middot; ${vis.filter(x => x.signal_date === last).length} setups</span>`; wrap.appendChild(g);
      }
      wrap.appendChild(buildCard(s));
    });
    if (vis.length > lim.length) { const m = document.createElement("div"); m.className = "empty"; m.style.gridColumn = "1/-1"; m.innerHTML = `<button class="btn">Show more (${vis.length - lim.length} left)</button>`; m.querySelector("button").onclick = () => { state.limit += 40; renderList(true); }; wrap.appendChild(m); }
  } else lim.forEach(s => { const el = wrap.querySelector(`[data-id="${s.id}"]`); if (el) { Object.assign(s, state.signals.find(x => x.id === s.id)); decorate(s, el); } });
  $("#empty").textContent = state.tab === "watch" ? "Watchlist is empty. Setups you do not trade stay here after the next scan." : "No signals in this view.";
  $("#empty").classList.toggle("hidden", lim.length > 0);
  wrap.className = "cards cols" + $("#cols").value;
}

// ---------- tables ----------
const T = (el, cols, rows, rowCls) => { setHtml(el, `<thead><tr>${cols.map(c => `<th>${c[0]}</th>`).join("")}</tr></thead><tbody>${rows.map(r => `<tr class="${rowCls ? rowCls(r) : ""}">${cols.map(c => `<td>${c[1](r) ?? ""}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="${cols.length}" class="muted">Nothing to show yet.</td></tr>`}</tbody>`); };
const tierOf = r => ["A", "B", "W", "C"].includes(r.tier) ? r.tier : "";
const tierCls = r => tierOf(r) ? "r" + tierOf(r) : "";                                   // coloured strip at the row start
const tkCell = r => `${tierOf(r) ? `<span class="badge b-${tierOf(r)} tg">${tierOf(r)}</span>` : ""}<b>${r.ticker}</b>`;   // tier tag + ticker
const pnlCell = (v, d = 0) => v == null ? "" : `<span style="color:var(--${v >= 0 ? "ok" : "bad"})">${v >= 0 ? "+" : "-"}$${Math.abs(v).toLocaleString("en-GB", {maximumFractionDigits: d})}</span>`;
const holdDays = r => r.exit_date && r.entry_date ? Math.round((new Date(r.exit_date) - new Date(r.entry_date)) / 864e5) : "";
const sortBy = (rows, ...keys) => [...(rows || [])].sort((a, b) => { for (const key of keys) { const d = key[0] === "-" ? -1 : 1, k = d < 0 ? key.slice(1) : key, x = a[k] ?? "", y = b[k] ?? ""; if (x < y) return -d; if (x > y) return d; } return 0; });   // ascending by default; "-key" = descending
async function loadTab(tab) {
  if (tab === "exec") { await loadExec(); return; }
  if (tab === "bench") { try { await loadBench(); } catch (e) { setHtml($("#benchSum"), ""); setHtml($("#tblBench"), `<tbody><tr><td class="muted">Benchmark data is not available yet (${e.message}).</td></tr></tbody>`); } return; }
  if (tab === "closed") {
    const c = sortBy(await api("/api/positions?status=closed"), "-exit_date", "-entry_date", "ticker");
    T($("#tblClosed"), [["Ticker", tkCell], ["Symbol", r => r.broker_symbol], ["Ticket", r => r.ticket], ["Entry date", r => fmtDate(r.entry_date)], ["Exit date", r => fmtDate(r.exit_date)], ["Days held", holdDays], ["Entry", r => fmt(r.entry_price, 4)], ["Exit", r => fmt(r.exit_price, 4)], ["Shares", r => fmt(r.shares, 0)], ["Exit reason", r => (r.exit_reason || "").replace(/_/g, " ")], ["P&L $", r => pnlCell(r.pnl_total)], ["R", r => r.pnl_r == null ? "" : `<span style="color:var(--${r.pnl_r >= 0 ? "ok" : "bad"})">${r.pnl_r >= 0 ? "+" : ""}${r.pnl_r.toFixed(2)}R</span>`]], c, tierCls);
  }
  if (tab === "positions") {
    const p = sortBy(await api("/api/positions"), "-entry_date", "ticker", "ticket"), by = {};
    let dp = []; try { dp = await api("/api/pnl/positions"); } catch (e) { /* history optional */ }
    dp.forEach(r => (by[r.position_id] = by[r.position_id] || []).push(r));                                    // already newest first
    const cols = [["Ticker", r => `<span class="chev">${state.openPos.has(r.id) ? "&#9662;" : "&#9656;"}</span>${tkCell(r)}`], ["Symbol", r => r.broker_symbol], ["Ticket", r => r.ticket], ["Entry date", r => fmtDate(r.entry_date)],
      ["Entry", r => fmt(r.entry_price, 4)], ["Stop", r => fmt(r.stop_price, 4)], ["Shares", r => fmt(r.shares, 0)], ["Lots", r => r.mt5_volume], ["Risk $", r => usd(r.shares * r.stop_distance)],
      ["Last close", r => (by[r.id] || [])[0] ? fmt(by[r.id][0].close, 2) : ""], ["P&L $", r => (by[r.id] || [])[0] ? pnlCell(by[r.id][0].pnl) : ""]];
    const deck = r => { const ds = by[r.id] || [];
      return `<tr class="deckrow"><td colspan="${cols.length}"><div class="decks-h"><b>${r.ticker}</b> · entered ${fmtDate(r.entry_date)} at ${fmt(r.entry_price, 4)} · ${ds.length} day${ds.length === 1 ? "" : "s"}</div><div class="decks">${ds.map(d =>
        `<div class="deck ${d.pnl >= 0 ? "up" : "dn"}"><small>${fmtDate(d.date)}${d.status === "exit" ? " · EXIT" : d.status === "live" ? " · LIVE" : ""}</small><span>Close <b>${fmt(d.close, 2)}</b></span><em>${pnlCell(d.pnl)}</em></div>`).join("") || `<div class="muted">No close recorded yet. The first deck appears after the next US close.</div>`}</div></td></tr>`; };
    setHtml($("#tblPos"), `<thead><tr>${cols.map(c => `<th>${c[0]}</th>`).join("")}</tr></thead><tbody>${p.map(r => `<tr class="${tierCls(r)} clk" data-pid="${r.id}">${cols.map(c => `<td>${c[1](r) ?? ""}</td>`).join("")}</tr>${state.openPos.has(r.id) ? deck(r) : ""}`).join("") || `<tr><td colspan="${cols.length}" class="muted">Nothing to show yet.</td></tr>`}</tbody>`);
  }
  if (tab === "history") { const h = sortBy(await api("/api/history"), "-signal_date", "-entry_date", "ticker"); T($("#tblHist"), [["Signal date", r => fmtDate(r.signal_date)], ["Target session", r => fmtDate(r.entry_date)], ["Tier", r => `<span class="badge b-${r.tier}">${r.tier}</span>${r.watch ? ' <span class="badge b-star">&#9733;</span>' : ""}`], ["Ticker", r => `<b>${r.ticker}</b>`], ["Setup", r => r.setup], ["vs EMA200", r => pct(r.dist200)], ["Stage-2 age", r => r.days_since_s2], ["Decision", r => r.decision], ["Previous decision", r => r.last_decision && r.last_decision !== "none" ? `${r.last_decision} (${dmy(r.last_decision_date)})` : ""], ["Risk %", r => r.risk_pct ? (r.risk_pct * 100).toFixed(2) : ""], ["By", r => r.decided_by || ""], ["Execution", r => r.exec_status]], h, tierCls); }
  if (tab === "audit") { const a = sortBy(await api("/api/audit"), "-ts", "action", "-id"); T($("#tblAudit"), [["Time (UTC)", r => fmtTs(r.ts)], ["Actor", r => r.actor], ["Action", r => r.action], ["Detail", r => (r.detail || "").slice(0, 160)]], a); }
}
// ---------- Benchmark tab: S&P 500 vs the stocks we hold (price only, day % vs the previous close) ----------
const bpct = v => v == null ? "" : `<span style="color:var(--${v >= 0 ? "ok" : "bad"})">${v >= 0 ? "+" : ""}${(v * 100).toFixed(2)}%</span>`;
const bench = {rows: [], tickers: [], by: {}};
const compound = (rows, k) => rows.some(r => r[k] != null) ? rows.reduce((a, r) => r[k] == null ? a : a * (1 + r[k]), 1) - 1 : null;
async function loadBench() {
  const [d, s] = await Promise.all([api("/api/bench/daily"), api("/api/bench/stocks")]);
  const daily = sortBy(d, "-date"), by = {}; s.forEach(r => by[r.date + "|" + r.ticker] = r);
  const tickers = [...new Set(s.map(r => r.ticker))].sort();
  Object.assign(bench, {rows: daily, tickers, by});
  const done = daily.filter(r => !r.live), ex = (r, k) => r[k] == null || r.spx_pct == null ? null : r[k] - r.spx_pct;
  const beat = (k) => { const x = done.filter(r => ex(r, k) != null); return x.length ? `${x.filter(r => ex(r, k) > 0).length} of ${x.length} days` : "-"; };
  const lastEq = daily.find(r => r.equity != null), firstEq = daily.length ? daily[daily.length - 1] : null;          // latest equity (live row included) vs the start = the oldest row's previous equity
  const eqOk = lastEq && firstEq && firstEq.equity_prev, eqChg = eqOk ? lastEq.equity / firstEq.equity_prev - 1 : null, eqSub = eqOk ? `equity ${usd(lastEq.equity)} vs ${usd(firstEq.equity_prev)} start${lastEq.live ? " (live)" : ""}` : "waiting for the first full history sync";
  const card = (t, v, sub) => `<div class="kpi"><small>${t}</small><b>${v || "-"}</b><em>${sub}</em></div>`;
  setHtml($("#benchSum"), card("S&amp;P 500", bpct(compound(done, "spx_pct")), "compounded, completed days") + card("Equal weight", bpct(compound(done, "ew_pct")), `beat S&amp;P on ${beat("ew_pct")}`) +
    card("Risk weighted", bpct(compound(done, "w_pct")), `beat S&amp;P on ${beat("w_pct")}`) + card("Portfolio", bpct(eqChg), eqSub));
  const cols = [["Date", r => `<b>${dmy(r.date)}</b>${r.live ? ' <span class="badge b-live">LIVE</span>' : ""}`], ["S&amp;P 500", r => bpct(r.spx_pct)], ["Portfolio", r => bpct(r.port_pct)], ["Equal weight", r => bpct(r.ew_pct)],
    ["Risk weighted", r => bpct(r.w_pct)], ["EW vs S&amp;P", r => bpct(ex(r, "ew_pct"))], ["Wtd vs S&amp;P", r => bpct(ex(r, "w_pct"))], ["Stocks", r => r.n_stocks || ""],
    ...tickers.map(t => [t, r => { const x = by[r.date + "|" + t]; return x ? bpct(x.pct) : ""; }])];
  const tips = {"EW vs S&amp;P": "Equal weight minus S&P 500 (percentage points)", "Wtd vs S&amp;P": "Risk weighted minus S&P 500 (percentage points)", "Portfolio": "Change in portfolio equity: 100,000 start + all P&L since inception (open positions at the close + realised), day vs previous close", "Equal weight": "Average day % of the stocks held (1/N each)", "Risk weighted": "Average day % weighted by tier risk multiple (A 1.0, B/W 0.5)"};
  setHtml($("#tblBench"), `<thead><tr>${cols.map((c, i) => `<th${i < 2 ? ' class="stk"' : ""}${tips[c[0]] ? ` title="${tips[c[0]]}"` : ""}>${c[0]}</th>`).join("")}</tr></thead><tbody>${daily.map(r => `<tr class="${r.live ? "live" : ""}">${cols.map((c, i) => `<td${i < 2 ? ' class="stk"' : ""}>${c[1](r)}</td>`).join("")}</tr>`).join("") || `<tr><td colspan="8" class="muted">No data yet. The first rows appear after the next snapshot.</td></tr>`}</tbody>`);
  const live = daily.find(r => r.live);
  const ln = t => `<div>${t}</div>`;
  setHtml($("#benchNote"), ln(`<b>Day %</b> = close vs previous close, price only. <b>EW vs S&amp;P</b> = Equal weight minus S&amp;P 500. <b>WTD vs S&amp;P</b> = Risk weighted minus S&amp;P 500 (percentage points ahead of or behind the index;`) +
    ln(`positive = we beat it).`) +
    ln(`<b>Portfolio</b> = change in portfolio equity (100,000 start + all P&amp;L since inception) vs the previous close; the Live PnL card shows the same P&amp;L.`) +
    (live ? ln(`<span class="b-livenote">Live row refreshes every minute (last ${String(live.updated_at || "").slice(11, 16)} UTC); completed days use the official close.</span>`) : ""));
}
$("#benchCsv").onclick = () => {
  const head = ["Date", "SPX", "Portfolio equity", "Equal weight", "Risk weighted", ...bench.tickers], f = v => v == null ? "" : (v * 100).toFixed(2);
  const lines = [head.join(",")].concat(bench.rows.map(r => [r.date, f(r.spx_pct), f(r.port_pct), f(r.ew_pct), f(r.w_pct), ...bench.tickers.map(t => { const x = bench.by[r.date + "|" + t]; return x ? f(x.pct) : ""; })].join(",")));
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([lines.join("\n")], {type: "text/csv"})); a.download = "apex_benchmark.csv"; a.click();
};
state.openPos = new Set();                                                       // expanded Positions rows (survive the 15 s refresh)
$("#tblPos").onclick = e => { const tr = e.target.closest("tr[data-pid]"); if (!tr) return; const id = Number(tr.dataset.pid); state.openPos.has(id) ? state.openPos.delete(id) : state.openPos.add(id); loadTab("positions"); };
// ---------- Executed tab: every entry the executor filled or failed, per session, with entry / stop / exit drawn on the chart ----------
const exec = {sig: "", charts: [], rows: new Map(), io: new IntersectionObserver(es => es.forEach(e => { if (e.isIntersecting) { exec.io.unobserve(e.target); loadTradeChart(e.target); } }), {rootMargin: "500px"})};
const reasonTxt = d => { const s = String(d || "unknown").replace(/\(.*\)/, "").replace(/_/g, " ").trim(); return s.charAt(0).toUpperCase() + s.slice(1); };
function tradeCardHtml(r) {
  const ok = r.exec_status === "executed", closed = ok && r.pos_status === "closed", tier = tierOf(r), T = state.status.tiers[r.tier] || {};
  const stopPct = ok && r.entry_price ? r.stop_price / r.entry_price - 1 : (r.sig_close ? r.ref_stop / r.sig_close - 1 : null);
  // 3 x 2 grid: label / value / one small line underneath, so nothing overflows or wraps awkwardly
  const m = (l, v, s, f) => `<div${f ? ` data-f="${f}"` : ""}><small>${l}</small><b class="v">${v}</b><em class="s">${s || "&nbsp;"}</em></div>`;
  const rr = x => x == null ? "" : `${x >= 0 ? "+" : ""}${x.toFixed(2)}R`;
  const cells = ok
    ? m("Entry fill", `$${fmt(r.entry_price, 2)}`, `${dmy(r.pos_entry_date || r.entry_date)} at the open`) + m("Stop", `$${fmt(r.stop_price, 2)}`, `${pct(stopPct)} from entry`) +
      m("Shares", fmt(r.shares, 0), r.mt5_volume && r.mt5_volume !== r.shares ? `${fmt(r.mt5_volume, 2)} lots` : "") +
      m("Risk at stop", usd(r.shares * r.stop_distance), r.risk_pct ? `${(r.risk_pct * 100).toFixed(2)}% risk setting` : "") +
      (closed ? m("Exit", `$${fmt(r.exit_price, 2)}`, `${dmy(r.exit_date)} · ${reasonTxt(r.exit_reason)}`) : m("Last close", "...", "", "last")) +
      (closed ? m("Result", pnlCell(r.pnl_total), rr(r.pnl_r)) : m("Open P&amp;L", "...", "", "pnl"))
    : m("Why it failed", reasonTxt(r.exec_detail), "order not placed") + m("Signal close", `$${fmt(r.sig_close, 2)}`, `signal ${dmy(r.signal_date)}`) + m("Stop (ref)", `$${fmt(r.ref_stop, 2)}`, `${pct(stopPct)} from signal close`) +
      m("Planned size", `${fmt(r.est_shares, 0)} sh`, "") + m("Planned risk", usd(r.est_risk), r.risk_pct ? `${(r.risk_pct * 100).toFixed(2)}% risk setting` : "") + m("Session", fmtDate(r.entry_date), "target open");
  return `<div class="chead">${tier ? `<span class="badge b-${tier}">${tier}</span>` : ""}<span class="tk">${r.ticker}</span>
    <span class="badge ${ok ? "b-ok" : "b-bad"}">${ok ? "EXECUTED" : "FAILED"}</span>${ok ? `<span class="badge b-s">${closed ? "CLOSED " + dmy(r.exit_date) : "OPEN"}</span>` : ""}
    <span class="badge b-age">Signal ${dmy(r.signal_date)}</span>
    <span class="right"><a href="https://www.tradingview.com/chart/?symbol=${r.ticker}" target="_blank" rel="noopener">OPEN IN TRADINGVIEW &#8599;</a></span></div>
    <div class="hint-bt">${ok ? `Entered ${dmy(r.pos_entry_date || r.entry_date)} at the US open. Green shading = price above entry (profit), red shading = price below entry (towards the stop).` : `Order was not placed. The line shows the signal close and the planned stop.`}</div>
    <div class="metrics tmx">${cells}</div><div class="chart" data-f="chart"><div class="ph">Loading chart…</div></div>`;
}
async function loadTradeChart(el) {
  const r = exec.rows.get(el.dataset.id), host = el.querySelector('[data-f="chart"]');
  try {
    const d = await api(`/api/chart/${r.ticker}?sid=${encodeURIComponent(r.sid || r.id)}`);
    host.innerHTML = ""; const ch = baseChart(host); exec.charts.push(ch);
    const cs = ch.addCandlestickSeries({upColor: "#26a69a", downColor: "#ef5350", wickUpColor: "#26a69a", wickDownColor: "#ef5350", borderVisible: false});
    cs.setData(d.candles);
    const ok = r.exec_status === "executed", closed = ok && r.pos_status === "closed", times = new Set(d.candles.map(c => c.time));
    const mk = [{time: r.signal_date, position: "belowBar", color: "#7aa2ff", shape: "arrowUp", text: "SIGNAL"}];
    if (ok) {
      const ed = r.pos_entry_date || r.entry_date, after = d.candles.filter(c => c.time >= ed);
      cs.createPriceLine({price: r.entry_price, color: "#5b8cff", lineWidth: 2, lineStyle: 0, title: `Entry ${fmt(r.entry_price, 2)}`});
      cs.createPriceLine({price: r.stop_price, color: "#ff5d73", lineWidth: 2, lineStyle: 2, title: `Stop ${fmt(r.stop_price, 2)}`});
      if (after.length) {                                                          // shade each day's close against the entry price: green = profit side, red = stop side
        const bl = ch.addBaselineSeries({baseValue: {type: "price", price: r.entry_price}, lineWidth: 2, priceLineVisible: false, lastValueVisible: false,
          topLineColor: "#22d39a", topFillColor1: "rgba(34,211,154,.40)", topFillColor2: "rgba(34,211,154,.06)",
          bottomLineColor: "#ff5d73", bottomFillColor1: "rgba(255,93,115,.06)", bottomFillColor2: "rgba(255,93,115,.40)"});
        bl.setData(after.map(c => ({time: c.time, value: c.close})));
      }
      mk.push({time: ed, position: "belowBar", color: "#5b8cff", shape: "arrowUp", text: "ENTRY"});
      if (closed && r.exit_date) {
        cs.createPriceLine({price: r.exit_price, color: "#ffb547", lineWidth: 1, lineStyle: 3, title: `Exit ${fmt(r.exit_price, 2)}`});
        mk.push({time: r.exit_date, position: "aboveBar", color: "#ffb547", shape: "arrowDown", text: "EXIT"});
      }
      const last = d.candles[d.candles.length - 1], lc = el.querySelector('[data-f="last"]'), pl = el.querySelector('[data-f="pnl"]');
      if (last && lc && pl) {
        const put = (c, v, s) => { c.querySelector(".v").innerHTML = v; c.querySelector(".s").innerHTML = s || "&nbsp;"; };
        const chg = last.close / r.entry_price - 1, usdPl = (last.close - r.entry_price) * r.shares, rm = r.stop_distance ? (last.close - r.entry_price) / r.stop_distance : null;
        const col = `var(--${chg >= 0 ? "ok" : "bad"})`;
        if (after.length) {
          put(lc, `$${fmt(last.close, 2)}`, `<span style="color:${col}">${chg >= 0 ? "+" : ""}${(chg * 100).toFixed(1)}%</span> vs entry · ${fmtDate(last.time)}`);
          put(pl, pnlCell(usdPl), rm == null ? "" : `${rm >= 0 ? "+" : ""}${rm.toFixed(2)}R`);
        } else {                                                                   // entry day's candle is not in the data yet (EOD data): nothing to compare
          put(lc, `$${fmt(last.close, 2)}`, `${fmtDate(last.time)} · before entry`); put(pl, "&ndash;", "starts with the next daily candle");
        }
      }
    } else {
      cs.createPriceLine({price: r.sig_close, color: "#cfd8ee", lineWidth: 1, lineStyle: 3, title: "Signal close"});
      cs.createPriceLine({price: r.ref_stop, color: "#ff5d73", lineWidth: 1, lineStyle: 2, title: "Stop (ref)"});
    }
    cs.setMarkers(mk.filter(x => times.has(x.time)).sort((a, b) => (a.time < b.time ? -1 : a.time > b.time ? 1 : 0)));
    const vol = ch.addHistogramSeries({priceFormat: {type: "volume"}, priceScaleId: "vol"});
    ch.priceScale("vol").applyOptions({scaleMargins: {top: 0.82, bottom: 0}}); vol.setData(d.volume);
    const n = d.candles.length, i0 = d.candles.findIndex(c => c.time >= r.signal_date);
    ch.timeScale().setVisibleLogicalRange({from: Math.max(0, (i0 < 0 ? n - 60 : i0) - 20), to: n + 6});
    new ResizeObserver(() => ch.applyOptions({width: host.clientWidth})).observe(host);
  } catch (e) { host.innerHTML = `<div class="ph" style="animation:none">Chart unavailable: ${e.message}</div>`; }
}
async function loadExec() {
  if (exec.busy) return; exec.busy = true;                                         // tab click and the 15 s poll must never overlap (duplicate cards)
  try { await loadExecInner(); } finally { exec.busy = false; }
}
async function loadExecInner() {
  const rows = await api("/api/trades"), key = rows.map(r => [r.sid || r.id, r.exec_status, r.pos_status, r.exit_date, r.entry_price].join("|")).join(";");
  if (key === exec.sig) return;                                                    // nothing changed: keep the charts (this tab refreshes every 15 s)
  exec.sig = key; exec.charts.forEach(c => { try { c.remove(); } catch (e) {} }); exec.charts = []; exec.rows.clear();
  const wrap = $("#execWrap"); wrap.innerHTML = "";
  rows.forEach(r => r._ord = r.exec_status === "executed" ? 0 : 1);
  const sorted = sortBy(rows, "-entry_date", "_ord", "ticker");                    // newest session first, executed before failed, A-Z within each
  $("#execEmpty").classList.toggle("hidden", sorted.length > 0);
  let last = null;
  sorted.forEach(r => {
    if (r.entry_date !== last) {
      last = r.entry_date; const day = sorted.filter(x => x.entry_date === last), ok = day.filter(x => x._ord === 0).length;
      const g = document.createElement("div"); g.className = "grp"; g.innerHTML = `<b>Session of ${dmy(last)}</b><span>${ok} executed &middot; ${day.length - ok} failed</span>`; wrap.appendChild(g);
    }
    const el = document.createElement("div"); el.dataset.id = String(r.sid || r.id); exec.rows.set(el.dataset.id, r);
    el.className = "card t" + (r.tier || "C") + (r.exec_status === "failed" ? " skip" : " trade"); el.innerHTML = tradeCardHtml(r);
    wrap.appendChild(el); exec.io.observe(el);
  });
}
document.querySelectorAll(".tab").forEach(b => b.onclick = () => {
  document.querySelectorAll(".tab").forEach(x => x.classList.toggle("active", x === b)); state.tab = b.dataset.tab;
  ["signals", "exec", "positions", "bench", "closed", "history", "audit"].forEach(t => $("#view-" + t).classList.toggle("hidden", t === "signals" ? !sv() : t !== state.tab));
  $("#dock").classList.toggle("hidden", !sv());
  if (sv() && state.status) { state.limit = 40; state.filter = "tradable"; renderHero(); renderChips(); renderList(true); } else loadTab(state.tab);
});

// ---------- batch + controls ----------
$("#btnConfirm").onclick = async () => {
  const p = await api("/api/batch/preview"), by = {};
  state.signals.filter(s => s.decision === "trade" && s.exec_status === "none" && isTradable(s)).forEach(s => by[s.tier] = (by[s.tier] || 0) + 1);
  $("#modalBody").innerHTML = `<div class="sumgrid"><div><small>Trades</small><b>${p.count}</b></div><div><small>Estimated risk</small><b>${usd(p.est_risk)}</b></div><div><small>Notional</small><b>${usd(p.est_notional)}</b></div></div>
    <p class="muted">By tier: ${Object.entries(by).map(([k, v]) => `${k} ${v}`).join("  ·  ") || "-"}  ·  Free slots: ${p.free_slots}  ·  Gross exposure after this batch: ${fmt(p.est_gross_x, 2)}x</p><p>${p.tickers.join(", ")}</p>` + (p.warnings || []).map(w => `<div class="warnbox">${w}</div>`).join("");
  $("#modal").classList.remove("hidden");
};
$("#mCancel").onclick = () => $("#modal").classList.add("hidden");
$("#mOk").onclick = async () => { try { const r = await api("/api/batch/confirm", {body: {by: reviewer()}}); toast(`Batch #${r.batch_id} is queued for the open: ${r.count} trades.`); } catch (e) { toast(e.message, true); } $("#modal").classList.add("hidden"); refresh(); };
$("#btnUnlock").onclick = async () => { try { const r = await api("/api/batch/unlock", {body: {by: reviewer()}}); toast(`Batch unlocked: ${r.unlocked} setups can be changed again.`); } catch (e) { toast(e.message, true); } refresh(); };
$("#btnScan").onclick = async () => { await api("/api/scan", {body: {}}); toast(window.DESK_CLOUD ? "Scan requested. The Work PC picks it up within a minute." : "Scan started. Results appear in about a minute."); };
$("#search").oninput = e => { state.search = e.target.value; renderList(true); };
$("#setupSel").onchange = e => { state.setup = e.target.value; renderList(true); };
$("#sort").onchange = e => { state.sort = e.target.value; renderList(true); };
$("#cols").onchange = () => renderList(true);
document.addEventListener("keydown", e => {
  if (["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName) || !state.hover || !isTradable(state.hover.s) || state.hover.s.locked_reason) return;
  const k = e.key.toLowerCase(), {s, el} = state.hover;
  if (k === "t") decide(s, "trade", el); else if (k === "d") decide(s, "skip", el); else if (k === "c") decide(s, "none", el);
});

// ---------- refresh loop ----------
async function refresh() {
  try {
    const t0 = Date.now(); const s = await api("/api/status"); offsetMs = new Date(s.now_utc) - (t0 + Date.now()) / 2;
    state.status = s; state.signals = await api("/api/signals?session=" + s.session_date);
    try { state.pnlDaily = await api("/api/pnl/daily"); } catch (e) { state.pnlDaily = state.pnlDaily || []; }      // optional: older backends / v5 SQL not run yet
    $("#modePill").textContent = s.mode === "live" ? "LIVE" : "DRY RUN"; $("#modePill").className = "pill" + (s.mode === "live" ? " live" : "");
    $("#brandName").textContent = s.name.toUpperCase();
    const sel = $("#reviewer"); if (!sel.options.length) { s.reviewers.forEach(n => sel.add(new Option(n, n))); sel.value = localStorage.getItem("desk_reviewer") || s.reviewers[0]; sel.onchange = () => localStorage.setItem("desk_reviewer", sel.value); }
    const bdv = state.status.board_date, bset = new Set(state.signals.filter(x => !bdv || x.signal_date >= bdv).map(x => x.ticker));
    $("#tbSig").textContent = state.signals.filter(x => !bdv || x.signal_date >= bdv).filter(isTradable).length;
    $("#tbPos").textContent = s.exposure.open_positions;
    api("/api/positions?status=closed").then(c => { $("#tbClosed").textContent = c.length; }).catch(() => {});
    $("#tbWatch").textContent = state.signals.filter(x => bdv && x.signal_date < bdv && isTradable(x) && !bset.has(x.ticker)).length;
    const who = greetName().split(" ")[0]; if (who && s.reviewers.includes(who) && sel.value !== who) { sel.value = who; localStorage.setItem("desk_reviewer", who); }
    greet(); renderAcct(); tick(); renderHero(); renderKpis(); fitAc(); renderChips(); renderList(false); renderAction(); fitHeader();      // tab badges change the tab widths
  } catch (e) { toast("Cannot load the desk data: " + e.message, true); }
}
const poll = async () => { if (document.hidden || poll.busy) return; poll.busy = true; try { await refresh(); if (!sv()) await loadTab(state.tab); } catch (e) { /* refresh() reports its own errors */ } finally { poll.busy = false; } };
// ---------- local-only filtered view (the route exists only on the local API; Netlify / cloud never shows it) ----------
async function initView() {
  if (window.DESK_CLOUD) return;
  let v; try { const r = await fetch("/api/view"); if (!r.ok) return; v = await r.json(); } catch (e) { return; }
  const chip = $("#viewChip"), bar = $("#viewBar");
  const paint = x => {
    chip.classList.remove("hidden"); chip.classList.toggle("on", x.on); chip.textContent = x.on ? "FILTERED VIEW" : "REAL DATA";
    bar.classList.toggle("hidden", !x.on);
    bar.innerHTML = x.on ? `<b>FILTERED VIEW:</b> ${x.n} closed trades left out (${x.tickers.join(", ")}; ${x.reason}, ${x.pnl < 0 ? "-" : "+"}$${Math.abs(x.pnl).toLocaleString("en-US", {maximumFractionDigits: 0})} realised). ` +
      `Closed list, Live PnL, Benchmark and portfolio are recomputed without them. The S&P 500 is unchanged and the MT5 Equity card is the real account. Click <b>FILTERED VIEW</b> (top right) to return to the real data.` : "";
  };
  paint(v);
  chip.onclick = async () => {
    try { v = await (await fetch("/api/view", {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify({on: !v.on})})).json(); } catch (e) { toast(e.message, true); return; }
    paint(v); await refresh(); if (!sv()) await loadTab(state.tab);
  };
}
initView();
(window.DESK_READY || Promise.resolve()).then(() => { refresh(); setInterval(poll, 15000); document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); }); });
})();

"use strict";
// VolMarker front end - plain JS, no dependencies.

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const clone = (x) => JSON.parse(JSON.stringify(x));
const STATE_KEYS = ["pair", "mode", "bases", "key", "skew_expiry", "weights", "atm_type", "lock_rr10f", "lock_bf10f",
  "follow_market", "alert_tol", "alert_tenors", "alerts_off", "alerts_smile_off", "group", "spread_ref", "follow_parent", "cut", "dc_factor", "excel", "rr_put", "inverse", "market_source", "follow_bases",
  "skew_wings", "deltas", "extra_tenors", "removed_tenors", "wing_locks", "tenors"];
// pair settings the Setup tab saves on its own (service.SETTING_KEYS)
const SETUP_KEYS = ["mode", "bases", "key", "group", "spread_ref", "follow_parent", "follow_bases", "cut", "dc_factor",
  "atm_type", "follow_market", "excel", "alert_tol", "alert_tenors", "alerts_off", "alerts_smile_off", "inverse",
  "market_source", "deltas", "extra_tenors", "removed_tenors"];
// marks with a market quote: ATM and the RR and BF of every delta (rr25, rr10, a pair's extra rr5 ...)
const isMark = (f) => /^(atm|rr\d+|bf\d+)$/.test(f);
// owned by the feed on Follow market pairs: the marks and the wings' factors
const isFollowField = (f) => f === "atm" || /^(rr|bf)\d+f?$/.test(f);
// a pair's deltas: 25D, 10D and its extra ones (e.g. 5D, 1D for steep wings, or 30D), inside out
const allDeltas = (d = app.draft) => [25, 10, ...(d?.deltas || [])].sort((a, b) => b - a);
const wingDeltas = (d = app.draft) => allDeltas(d).filter((x) => x !== 25);
const allMarks = (d = app.draft) => ["atm", ...allDeltas(d).map((x) => "rr" + x), ...allDeltas(d).map((x) => "bf" + x)];
const markLabel = (m) => (m === "atm" ? "ATM" : `${m.slice(2)}D ${m.slice(0, 2).toUpperCase()}`);
// the standard tenors the pair marks (removed_tenors left out) and its extra ones (e.g. 3W over an event), by maturity
const STD_TENOR_DAYS = { ON: 1, "1W": 7, "2W": 14, "1M": 30, "2M": 61, "3M": 91, "6M": 182, "9M": 273, "1Y": 365, "2Y": 730, "3Y": 1095, "4Y": 1461, "5Y": 1826 };
function tenorDays(t) {
  if (STD_TENOR_DAYS[t]) return STD_TENOR_DAYS[t];
  const m = /^(\d+)([WMY])$/.exec(t);
  return m ? Math.round(+m[1] * { W: 7, M: 30.4375, Y: 365 }[m[2]]) : 1e9;
}
const tenorList = (d = app.draft) => [...Object.keys(STD_TENOR_DAYS).filter((t) => !(d?.removed_tenors || []).includes(t)),
  ...Object.keys(d?.extra_tenors || {})].sort((a, b) => tenorDays(a) - tenorDays(b));
// the lock of a wing: lock_rr10f / lock_bf10f, an extra delta's in wing_locks ({rr5: true})
function getLock(k, s = app.draft) {
  const m = /^lock_(rr|bf)(\d+)f$/.exec(k);
  if (!m || m[2] === "10") return s[k];
  return s.wing_locks?.[m[1] + m[2]] !== false;
}
function setLock(k, v, s = app.draft) {
  const m = /^lock_(rr|bf)(\d+)f$/.exec(k);
  if (!m || m[2] === "10") s[k] = v;
  else s.wing_locks = { ...(s.wing_locks || {}), [m[1] + m[2]]: v };
}
// marks from outside VolMarker (surface.external); a derived pair's correlation is then implied by them
const external = (d = app.draft) => !!(d.excel || d.follow_market);
// a derived pair whose ATMs move with the bases at a fixed correlation (else the correlation follows)
const movesWithBases = (d = app.draft) => d.mode === "derived" && d.follow_bases && !external(d);
// "15:00, Fri 12:00 Jerusalem": a cut with its weekday exceptions (config cuts.<name>.times)
const cutLabel = (c) => [c.time, ...Object.entries(c.times || {}).map(([d, t]) => `${d} ${t}`)].join(", ") +
  " " + c.tz.split("/").pop().replace("_", " ");
const MARK_LABEL = { atm: "ATM", rr25: "25D RR", rr10: "10D RR", bf25: "25D BF", bf10: "10D BF" };
// favour puts (pair setting rr_put): the GUI shows and takes RRs as put − call; stored and exported RRs stay call − put
const isRR = (f) => /^rr\d+$/.test(f) || f === "skew_rr" || f === "skew_rr10";
// the Fenics skew: typed on ATM, 25D RR and 10D BF; the 10D RR and 25D BF follow through the factors
// (surface.skews) unless they have their own skew (pair flag skew_wings; null = follows)
const OWN_SKEW = { skew_rr10: "rr10", skew_bf25: "bf25" };
function impliedSkew(row, f) {
  if (f === "skew_rr10") return (row.skew_rr || 0) * (row.rr10f ?? 1.9);
  const f10 = row.bf10f ?? 3.3;
  return Math.abs(f10) > 1e-9 ? (row.skew_bf10 || 0) / f10 : 0;
}
// a cell's text: zero skews blank; an own skew blank only when it follows (its own 0 is a value)
function cellText(col, f, v) {
  if (col?.skew && (OWN_SKEW[f] ? v == null : !v)) return "";
  return fmt(v == null ? v : rrSign(f) * v, col?.dp ?? 3);
}
function rrSign(f, put = app.draft?.rr_put) { return put && isRR(f) ? -1 : 1; }
function rrFlip(q) {               // a call − put quote in put − call terms: bid and offer swap
  const neg = (v) => (v == null ? v : -v);
  return { ...q, bid: neg(q.offer), offer: neg(q.bid), mid: neg(q.mid) };
}
const DEFAULT_WEIGHTS = { weekdays: [1, 1, 1, 1, 1, 0, 0], holiday1: 0.4, holiday2: 0.4, events: [] };
const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
function normaliseWeights(w) {     // as calendar.normalise_weights: old weekend1/weekend2 -> weekday weights
  const out = { ...clone(DEFAULT_WEIGHTS), ...(w || {}) };
  if (!(w?.weekdays?.length === 7) && w && ("weekend1" in w || "weekend2" in w)) {
    const we = Math.min(+w.weekend1 || 0, +w.weekend2 || 0);
    out.weekdays = [1, 1, 1, 1, 1, we, we];
  }
  delete out.weekend1; delete out.weekend2;
  return out;
}

const app = {
  me: null, tenors: [], pairs: [], current: null,
  view: null,        // server view of the published version
  baseVersion: null, // version the draft is based on
  draft: null, preview: null, dirty: false, tab: "surface",
  alerts: [], alertCfg: null,
  prefs: {},         // this user's own settings (sidebar layout, spread references), saved on the shared drive
};

// ---------------------------------------------------------------- api
async function api(path, body) {
  const opt = body === undefined ? {} : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  };
  const r = await fetch(path, opt);
  const data = await r.json();
  if (!r.ok) { const e = new Error(data.error || r.statusText); e.status = r.status; e.data = data; throw e; }
  return data;
}

// a tooltip next to the mouse; the text-size setting zooms <html>, the mouse is in screen px
function placeTip(tip, ev) {
  const z = +document.documentElement.style.zoom || 1;
  tip.style.left = Math.min(ev.clientX + 14, window.innerWidth - tip.offsetWidth * z - 8) / z + "px";
  tip.style.top = (ev.clientY + 14) / z + "px";
}

// ---------------------------------------------------------------- formatting
function fmt(v, dp = 3) {
  if (v === null || v === undefined || v === "") return "";
  return Number(v).toFixed(dp);
}
function age(min) {
  if (min < 1) return "now";
  if (min < 60) return Math.round(min) + "m";
  if (min < 60 * 48) return Math.round(min / 60) + "h";
  return Math.round(min / 1440) + "d";
}
function localTime(iso) {
  const d = new Date(iso);
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
}
function esc(s) { return String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

// ---------------------------------------------------------------- user preferences
let prefsTimer = null;
function savePrefs() {
  clearTimeout(prefsTimer);
  prefsTimer = setTimeout(() => api("/api/prefs", app.prefs).catch(() => {}), 400);
}

// ---------------------------------------------------------------- sidebar
// The group is a pair setting (shared); the order of groups and pairs and which groups are folded are per user.
const UNGROUPED = "Ungrouped";
const groupOf = (p) => p.group || UNGROUPED;
function rankBy(list) { return (x) => { const i = (list || []).indexOf(x); return i < 0 ? 1e9 : i; }; }
function orderedGroups(rows) {
  const r = rankBy(app.prefs.group_order);
  return [...new Set(rows.map(groupOf))].sort((a, b) =>
    r(a) - r(b) || (a === UNGROUPED) - (b === UNGROUPED) || a.localeCompare(b));
}
function orderedPairs(group, rows) {
  const r = rankBy((app.prefs.pair_order || {})[group]);
  return rows.filter((p) => groupOf(p) === group).sort((a, b) => r(a.pair) - r(b.pair) || a.pair.localeCompare(b.pair));
}
let sbDrag = null, sbPending = false;
function renderPairs(flashPair) {
  if (sbDrag) { sbPending = true; return; }       // don't rebuild under the mouse while dragging
  const q = $("#filter").value.trim().toUpperCase();
  const rows = app.pairs.filter((p) => !q || p.pair.includes(q));
  const folded = app.prefs.collapsed || {};
  const html = orderedGroups(rows).map((g) => {
    const ps = orderedPairs(g, rows), fold = !q && folded[g] && !ps.some((p) => p.pair === flashPair);
    const nStale = ps.filter((p) => p.stale).length, nAl = ps.reduce((n, p) => n + p.alerts, 0);
    const nNew = ps.reduce((n, p) => n + p.alerts_new, 0);
    const sum = fold ? (nStale ? `<span class="tag stale" title="${nStale} stale">${nStale} stale</span>` : "") +
      (nAl ? `<span class="tag alert${nNew ? "" : " acked"}" title="${nAl} market alert(s)">⚠${nAl}</span>` : "") +
      (ps.some((p) => p.pair === app.current) ? `<span class="tag" title="The selected pair is in this group">●</span>` : "") : "";
    return `<div class="gblock" data-group="${esc(g)}"><div class="group${fold ? " folded" : ""}" draggable="true" data-group="${esc(g)}" title="Click to ${fold ? "unfold" : "fold"} · drag to move">` +
      `<span class="caret">▾</span>${esc(g)} <span class="cnt">${ps.length}</span>${sum}</div>` +
      (fold ? "" : ps.map((p) => pairRow(p, flashPair)).join("")) + `</div>`;
  }).join("");
  $("#pairlist").innerHTML = html || `<div class="muted" style="padding:8px">No pairs</div>`;
}
function pairRow(p, flashPair) {
  const tags = [
    p.key ? `<span class="tag key" title="Key pair">K</span>` : "",
    p.mode === "derived" ? `<span class="tag" title="Derived from ${esc((p.bases || []).join(" × "))}">D</span>` : "",
    p.skew ? `<span class="tag" title="Skew active in Fenics">skew</span>` : "",
    p.stale ? `<span class="tag stale" title="Not marked for ${age(p.age_minutes)}">stale</span>` : "",
    p.warnings ? `<span class="tag" title="${p.warnings} check(s)">!${p.warnings}</span>` : "",
    p.follow ? `<span class="tag follow ${p.follow}" title="Follows ${p.market_source === "BBG" ? "Bloomberg" : "FMD"} (${p.follow})">${p.market_source === "BBG" ? "BBG" : "FMD"}</span>` : "",
    p.follow_parent ? `<span class="tag" title="Moves with ${esc(p.spread_ref)}">P</span>` : "",
    p.excel ? `<span class="tag xl${p.excel_error ? " bad" : ""}" title="${esc(p.excel_error ? "Excel file not readable: " + p.excel_error : "Marked in Excel, read from its export file")}">XL</span>` : "",
    p.excel_foreign ? `<span class="tag xl bad" title="Its export file was changed outside VolMarker: is it still marked in Excel?">XL?</span>` : "",
    p.alerts ? `<span class="tag alert${p.alerts_new ? "" : " acked"}" title="${p.alerts} market alert(s)${p.alerts_new ? "" : ", acknowledged"}">⚠${p.alerts}</span>` : "",
  ].join("");
  const ageTitle = `Marked ${localTime(p.marked_ts)} · last update ${localTime(p.ts)} by ${p.user}`;
  return `<div class="prow${p.pair === app.current ? " sel" : ""}${p.pair === flashPair ? " flash" : ""}" data-pair="${p.pair}" draggable="true">
    <span><span class="name">${p.pair}</span>${tags}</span>
    <span class="atm" title="1M ATM">${fmt(p.atm_1m, 2)}</span>
    <span class="age" title="${esc(ageTitle)}">${age(p.age_minutes)}</span></div>`;
}
function wireSidebar() {
  const list = $("#pairlist");
  const clearMarks = () => $$(".drop-before, .drop-after", list).forEach((el) => el.classList.remove("drop-before", "drop-after"));
  const target = (e) => {   // element to drop next to, and on which side
    if (!sbDrag) return null;
    const el = sbDrag.type === "group" ? e.target.closest(".gblock")
      : e.target.closest(`.gblock[data-group="${CSS.escape(sbDrag.group)}"] .prow`);
    if (!el || el.dataset[sbDrag.type === "group" ? "group" : "pair"] === sbDrag.id) return null;
    const r = el.getBoundingClientRect();
    const mid = sbDrag.type === "group" ? r.top + Math.min(r.height / 2, 14) : r.top + r.height / 2;
    return { el, after: e.clientY > mid };
  };
  list.addEventListener("dragstart", (e) => {
    const g = e.target.closest?.(".group"), r = e.target.closest?.(".prow");
    if (g) sbDrag = { type: "group", id: g.dataset.group };
    else if (r) sbDrag = { type: "pair", id: r.dataset.pair, group: r.closest(".gblock").dataset.group };
    else return;
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", sbDrag.id);
    (g || r).classList.add("dragging");
  });
  list.addEventListener("dragover", (e) => {
    const t = target(e); clearMarks();
    if (!t) return;
    e.preventDefault(); e.dataTransfer.dropEffect = "move";
    t.el.classList.add(t.after ? "drop-after" : "drop-before");
  });
  list.addEventListener("drop", (e) => {
    const t = target(e); clearMarks();
    if (!t) return;
    e.preventDefault();
    const q = $("#filter").value.trim().toUpperCase();
    if (sbDrag.type === "group") {
      const order = orderedGroups(app.pairs).filter((g) => g !== sbDrag.id);
      order.splice(order.indexOf(t.el.dataset.group) + (t.after ? 1 : 0), 0, sbDrag.id);
      app.prefs.group_order = order;
    } else {
      const g = sbDrag.group;
      const order = orderedPairs(g, app.pairs).map((p) => p.pair).filter((p) => p !== sbDrag.id);
      order.splice(order.indexOf(t.el.dataset.pair) + (t.after ? 1 : 0), 0, sbDrag.id);
      (app.prefs.pair_order ||= {})[g] = order;
    }
    savePrefs();
  });
  list.addEventListener("dragend", () => {
    clearMarks(); sbDrag = null;
    sbPending = false; renderPairs();
  });
  list.addEventListener("click", (e) => {
    const g = e.target.closest(".group");
    if (g) {
      if ($("#filter").value.trim()) return;      // all groups are open while filtering
      const c = (app.prefs.collapsed ||= {});
      if (c[g.dataset.group]) delete c[g.dataset.group]; else c[g.dataset.group] = true;
      savePrefs(); renderPairs(); return;
    }
    const r = e.target.closest(".prow"); if (r) selectPair(r.dataset.pair);
  });
  $("#layout-reset").onclick = () => {
    if (!window.confirm("Reset your sidebar order and unfold all groups?")) return;
    delete app.prefs.group_order; delete app.prefs.pair_order; delete app.prefs.collapsed;
    savePrefs(); renderPairs();
  };
}
async function loadPairs(flashPair) {
  app.pairs = await api("/api/pairs");
  renderPairs(flashPair);
  fillPairSelects();
  if (app.view) renderFollow();      // the changed-outside-VolMarker bar
}
function fillPairSelects() {
  $("#group-list").innerHTML = [...new Set(app.pairs.map((p) => p.group).filter(Boolean))].sort()
    .map((g) => `<option value="${esc(g)}"></option>`).join("");
  const opts = app.pairs.map((p) => `<option>${p.pair}</option>`).join("");
  for (const id of ["#np-b1", "#np-b2", "#su-b1", "#su-b2"]) {
    const el = $(id), v = el.value; el.innerHTML = `<option value="">—</option>` + opts; el.value = v;
  }
}

// ---------------------------------------------------------------- pair loading
function showTab(tab, render = true) {
  app.tab = tab;
  $$(".tabs button").forEach((x) => x.classList.toggle("active", x.dataset.tab === tab));
  $$("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== tab));
  if (!render || !app.view) return;
  if (tab === "weights") renderWeights(true);
  if (tab === "history") renderHistory();
  if (tab === "changes") loadChanges();
  if (tab === "setup") renderSetup();
  if (tab === "surface") renderTermChart();
  if (tab === "s3d") render3D();
}
async function selectPair(pair) {
  if (app.dirty && pair !== app.current && !confirmDiscard()) return;
  if (pair !== app.current) {      // keep the open tab, except Setup and History (pair-specific chores)
    app.defEvents = []; app.testRows = [];
    if (app.tab === "setup" || app.tab === "history") showTab("surface", false);
  }
  app.current = pair;
  history.replaceState(null, "", "#" + pair);
  await reloadView();
  renderPairs();
}
function confirmDiscard() {
  return window.confirm(`Discard unpublished edits on ${app.current}?`);
}
async function reloadView() {
  const v = await api(`/api/pairs/${app.current}`);
  app.view = v;
  app.baseVersion = v.record.version;
  app.published = pick(v.record);
  app.draft = pick(v.record);
  app.tenors = tenorList();
  app.preview = { state: v.record, resolved: v.resolved, warnings: v.record.warnings || [] };
  app.dirty = false;
  hideBanner();
  $("#empty").hidden = true; $("#pane").hidden = false;
  await Promise.all([loadMarket(false), loadParent()]);
  buildGrid(); renderAll();
  if (app.tab === "weights") renderWeights(true);
  if (app.tab === "history") renderHistory();
  if (app.tab === "changes") loadChanges();
  if (app.tab === "setup") renderSetup();
}
// spread parent: the grid shows this pair's ATM minus the parent's published ATM
async function loadParent() {
  const ref = app.draft?.spread_ref;
  if (!ref) { app.parent = null; return; }
  try {
    const v = await api(`/api/pairs/${ref}`);
    app.parent = { pair: ref, version: v.record.version, ts: v.record.ts,
      atm: Object.fromEntries(Object.entries(v.resolved).map(([t, r]) => [t, r.mid.atm])) };
  } catch { app.parent = { pair: ref, atm: {}, missing: true }; }
}
function pick(rec) {
  const s = {};
  for (const k of STATE_KEYS) s[k] = clone(rec[k] ?? null);
  s.weights = normaliseWeights(s.weights);
  // an event without a currency (calibrated before the split): half to each currency, a row each
  const cc = rec.pair ? [rec.pair.slice(0, 3), rec.pair.slice(3)] : null;
  if (cc && s.weights.events) s.weights.events = s.weights.events.flatMap((e) => e.ccy ? [e]
    : cc.map((c) => ({ ...e, ccy: c, weight: Math.round((Number(e.weight) || 0) / 2 * 1e4) / 1e4 })));
  for (const k of ["lock_rr10f", "lock_bf10f"]) s[k] = s[k] === null ? true : !!s[k];
  s.atm_type = s.atm_type || "DNS";
  s.follow_market = !!s.follow_market; s.alerts_off = !!s.alerts_off; s.alerts_smile_off = !!s.alerts_smile_off; s.rr_put = !!s.rr_put; s.inverse = !!s.inverse; s.market_source = s.market_source === "BBG" ? "BBG" : null;
  s.follow_bases = s.follow_bases !== false;
  s.skew_wings = !!s.skew_wings;
  for (const r of Object.values(s.tenors)) {   // records from before 2026-12: the BF skew on the 25D (surface.skews)
    if (r.skew_bf10 == null) r.skew_bf10 = Math.round((r.skew_bf || 0) * (r.bf10f ?? 3.3) * 1e10) / 1e10;
    delete r.skew_bf;
    for (const f of Object.keys(OWN_SKEW)) if (!s.skew_wings || r[f] === undefined) r[f] = null;
  }
  for (const r of Object.values(s.tenors)) {   // records from before the 10D values were stored
    for (const d of wingDeltas(s)) for (const w of ["rr", "bf"])
      if (r[`${w}${d}`] == null && r[`${w}${d}f`] != null) r[`${w}${d}`] = r[`${w}25`] * r[`${w}${d}f`];
  }
  return s;
}

// ---------------------------------------------------------------- grid
// the RR and BF columns of each delta the pair marks: 25D, then each wing with its factor
function wingCols(w, group, toggle) {
  const out = [];
  allDeltas().forEach((d, i) => {
    const head = i ? {} : { group, sep: true, groupToggle: toggle };
    const extra = d !== 25 && d !== 10;
    if (d === 25) out.push({ f: `${w}25`, label: "25D", dp: 3, ...head });
    else out.push({ f: `${w}${d}`, label: `${d}D`, dp: 3, lock: `lock_${w}${d}f`, role: "tenD", delta: d, extra, ...head });
    out.push({ diff: `${w}${d}`, label: "Δ", dp: 3, title: "Draft − published" });
    if (d !== 25) out.push({ f: `${w}${d}f`, label: `${d}D fac`, dp: 3, lock: `lock_${w}${d}f`, role: "factor", delta: d, extra });
  });
  return out;
}
function gridCols() {
  return [
    { f: "corr", label: "Corr", dp: 3, derived: true, group: "" },
    { f: "atm", label: "ATM", dp: 3, group: "ATM", sep: true },
    { f: "psprd", label: "vs", dp: 3, parentCol: true },
    { diff: "atm", label: "Δ", dp: 3, title: "Draft − published" },
    { f: "spread", label: "Spread", dp: 2 },
    { calc: (r) => r.quoted.atm_bid, label: "Bid", dp: 3, q: true, title: "Fenics ATM bid (incl. skew)" },
    { calc: (r) => r.quoted.atm_offer, label: "Offer", dp: 3, q: true, title: "Fenics ATM offer (incl. skew)" },
    ...wingCols("rr", "Risk reversal", true),
    ...wingCols("bf", "Butterfly", false),
    { f: "skew_atm", label: "ATM", dp: 2, group: "Skew → Fenics only", sep: true, skew: true, groupToggle: "skew" },
    { f: "skew_rr", label: "25D RR", dp: 2, skew: true, title: "Skew on the 25D RR; the 10D RR gets it × the 10D RR factor" },
    { f: "skew_rr10", label: "10D RR", dp: 2, skew: true, own: true },
    { f: "skew_bf25", label: "25D BF", dp: 2, skew: true, own: true },
    { f: "skew_bf10", label: "10D BF", dp: 2, skew: true, title: "Skew on the 10D BF; the 25D BF gets it ÷ the 10D BF factor" },
  ];
}
function showDiff() { try { return localStorage.getItem("vm-diff") !== "0"; } catch { return true; } }
function visibleCols() {
  return gridCols().filter((c) => (!c.derived || app.draft.mode === "derived") && (!c.parentCol || app.draft.spread_ref) && (!c.diff || showDiff()) &&
    (!c.own || app.draft.skew_wings));
}
// an extra tenor's hover: until when the pair carries it
function extraTitle(t) {
  if (!(t in (app.draft.extra_tenors || {}))) return "";
  const until = app.draft.extra_tenors[t];
  return `\nExtra tenor: ${until ? `removed on ${new Date(until + "T00:00:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}` : "kept until removed"} (toolbar above)`;
}

// the tenor's expiry date (FX convention, from the server), for the hover on the tenor
function expiryTitle(t) {
  const iso = app.view?.expiries?.[t];
  if (!iso) return "";
  const d = new Date(iso + "T00:00:00"), today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Math.round((d - today) / 864e5);
  return `Expiry ${d.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" })} (${days} day${days === 1 ? "" : "s"})`;
}
function buildGrid() {
  const cols = visibleCols();
  const groups = [];
  for (const c of cols) {
    if (c.group !== undefined || !groups.length) groups.push({ label: c.group || "", n: 1, sep: c.sep, toggle: c.groupToggle });
    else groups[groups.length - 1].n++;
  }
  const putTitle = "Favour puts (this pair, for everyone): RRs are shown and typed as put − call.\nExports and FMD stay call − put.";
  const wingTitle = "Ticked (this pair): the 10D RR and the 25D BF get their own skew columns.\nEmpty, they follow: 10D RR = 25D RR skew × factor, 25D BF = 10D BF skew ÷ factor.\nUnticking drops their own skews.";
  let h = `<thead><tr><th class="tn"></th>${groups.map((g) => `<th class="grp" colspan="${g.n}">` + (g.toggle === "skew" ?
    `${esc(g.label)}<label class="lock put" title="${esc(wingTitle)}"><input type="checkbox" data-lock="skew_wings"> 10D RR, 25D BF</label>` : g.toggle ?
    `<span id="rr-head">${esc(g.label)}</span><label class="lock put" title="${esc(putTitle)}"><input type="checkbox" data-lock="rr_put"> favour puts</label>` :
    esc(g.label)) + `</th>`).join("")}</tr>`;
  const lockTitle = (d) => `Ticked: type the factor; ${d}D = 25D × factor (${d}D locked).\nUnticked: type the ${d}D quote; factor = ${d}D / 25D.`;
  h += `<tr><th class="tn">Tenor</th>${cols.map((c) => `<th class="${c.sep ? "sep" : ""}${c.extra ? " xd" : ""}" title="${esc(c.title || (c.extra ? "Extra delta of this pair" : ""))}">` +
    (c.role === "factor" ? `<label class="lock" title="${esc(lockTitle(c.delta))}"><input type="checkbox" data-lock="${c.lock}"> lock</label>` : "") +
    `${c.parentCol ? `vs ${esc(app.draft.spread_ref)}` : c.label}</th>`).join("")}</tr></thead><tbody>`;
  for (const t of app.tenors) {
    const xt = t in (app.draft.extra_tenors || {});
    h += `<tr data-t="${t}"${xt ? ' class="xt"' : ""}><td class="tn">${t}</td>`;
    cols.forEach((c, i) => {
      const cls = c.sep ? "sep" : "";
      if (c.calc) h += `<td class="calc ${c.q ? "q" : ""} ${cls}" data-t="${t}" data-c="${i}"></td>`;
      else if (c.diff) h += `<td class="diff ${cls}" data-t="${t}" data-d="${c.diff}"></td>`;
      else {
        const mk = isMark(c.f) ? c.f : null;
        h += `<td class="${cls}${mk ? " mk" : ""}"${mk ? ` data-t="${t}" data-m="${mk}"` : ""}><input class="cell${c.skew ? " skew" : ""}" data-t="${t}" data-f="${c.f}" inputmode="decimal" autocomplete="off" ${c.skew ? 'placeholder=" "' : ""}>` +
          (mk ? `<div class="mq" data-t="${t}" data-m="${mk}"></div>` : "") + `</td>`;
      }
    });
    h += `</tr>`;
  }
  $("#grid").innerHTML = h + "</tbody>";
  fillShiftControls();
  renderExtras();
}

const gridShape = () => JSON.stringify([app.tenors, allDeltas(), !!app.draft?.skew_wings]);
// ATM and the 25Ds before the wings, so a wing's factor is calibrated to the new 25D
const marksBaseFirst = () => ["atm", "rr25", "bf25", ...allMarks().filter((m) => m !== "atm" && m.slice(2) !== "25")];
// the shift toolbar's fields and tenor range follow the pair's deltas and tenors
function fillShiftControls() {
  const f = $("#sh-field"), cur = f.value;
  const fields = [["atm", "ATM"], ["spread", "ATM spread"],
    ...["rr", "bf"].flatMap((w) => allDeltas().map((d) => [`${w}${d}`, `${d}D ${w.toUpperCase()}${d === 25 ? "" : " (unlocked)"}`])),
    ["corr", "Correlation"], ["skew_atm", "Skew ATM"], ["skew_rr", "Skew 25D RR"], ["skew_bf10", "Skew 10D BF"],
    ...(app.draft.skew_wings ? [["skew_rr10", "Skew 10D RR (own)"], ["skew_bf25", "Skew 25D BF (own)"]] : [])];
  f.innerHTML = fields.map(([v, l]) => `<option value="${v}">${l}</option>`).join("");
  f.value = fields.some(([v]) => v === cur) ? cur : "atm";
  for (const el of [$("#sh-from"), $("#sh-to")]) {
    const v = el.value || el.dataset.v;
    el.innerHTML = app.tenors.map((t) => `<option>${t}</option>`).join("");
    el.value = app.tenors.includes(v) ? v : app.tenors.includes(el.dataset.v) ? el.dataset.v
      : app.tenors[el.id === "sh-from" ? 0 : app.tenors.length - 1];
  }
}

// ---- extra tenors and deltas (Setup tab): in the draft, saved with the settings
function renderExtras() {
  const d = app.draft, el = $("#extras");
  if (!el || !d) return;
  const off = !!d.excel, dis = off ? "disabled" : "";
  const xt = Object.entries(d.extra_tenors || {});
  el.innerHTML =
    `<div class="su-row"><span class="lbl" title="Extra tenors of this pair, e.g. 3W over an event between 2W and 1M. Marked and exported like the others until removed with ×, or on an end date if one is set">Extra tenors</span>` +
    xt.map(([t, until]) => `<span class="chip" title="${esc(expiryTitle(t))}">${t} <span class="muted">ends</span>` +
      `<input type="date" max="9999-12-31" data-xt-until="${t}" value="${until || ""}" title="Optional: removed on this date by the leader app (empty: kept until removed with ×)">` +
      `<button class="ghost x" data-xt-del="${t}" title="Remove ${t}">×</button></span>`).join("") +
    `<input id="xt-new" class="tenor-in" placeholder="3W" title="A week, month or year tenor, e.g. 3W, 4M, 18M" ${dis}>` +
    `<button id="xt-add" class="ghost" ${dis}>+ Tenor</button></div>` +
    `<div class="su-row"><span class="lbl" title="Standard tenors this pair doesn't mark (e.g. beyond 2Y): left out of the grid, the checks and the exports. ↺ brings one back">Removed tenors</span>` +
    (d.removed_tenors || []).map((t) => `<span class="chip">${t} <button class="ghost x" data-xt-back="${t}" title="Mark ${t} again">↺</button></span>`).join("") +
    `<select id="xt-rm" title="Remove a standard tenor from this pair" ${dis}><option value="">− Tenor</option>` +
    app.tenors.filter((t) => STD_TENOR_DAYS[t]).map((t) => `<option>${t}</option>`).join("") + `</select></div>` +
    `<div class="su-row"><span class="lbl" title="Extra deltas of this pair, e.g. 5D or 1D for steep wings: RR and BF like the 10D, typed or as a factor of the 25D">Extra deltas</span>` +
    (d.deltas || []).map((x) => `<span class="chip">${x}D <button class="ghost x" data-xd-del="${x}" title="Remove ${x}D">×</button></span>`).join("") +
    `<input id="xd-new" class="tenor-in" placeholder="5" title="Delta 1–45, e.g. 5, 1 or 30" ${dis}>` +
    `<button id="xd-add" class="ghost" ${dis}>+ Delta</button></div>` +
    (off ? `<div class="muted">Marked in Excel: standard tenors and 25D/10D only</div>` : "");
}
async function addExtraTenor(txt = $("#xt-new").value.trim().toUpperCase()) {
  if (!txt) return;
  try {
    const r = await api(`/api/pairs/${app.current}/tenor-row`, { state: app.draft, tenor: txt });
    if (app.tenors.includes(r.tenor)) throw new Error(`${r.tenor} is already a tenor of ${app.current}`);
    if (STD_TENOR_DAYS[r.tenor]) {              // a standard tenor the pair had removed: marked again
      const rest = (app.draft.removed_tenors || []).filter((t) => t !== r.tenor);
      app.draft.removed_tenors = rest.length ? rest : null;
    } else app.draft.extra_tenors = { ...(app.draft.extra_tenors || {}), [r.tenor]: null };     // no end date unless one is set
    app.draft.tenors[r.tenor] = r.row;
    app.view.expiries = { ...app.view.expiries, [r.tenor]: r.expiry };
    hideBanner("error");
    $("#xt-new").value = "";
  } catch (e) { showBanner(`Extra tenor: ${esc(e.message)}`, [["OK", () => hideBanner()]], "error"); return; }
  reshape();
}
function addExtraDelta() {
  const x = Number($("#xd-new").value.trim());
  if (!Number.isInteger(x) || x < 1 || x > 45 || x === 25 || x === 10 || (app.draft.deltas || []).includes(x)) {
    showBanner("Extra delta: a whole number from 1 to 45 that the pair doesn't mark yet, e.g. 5, 1 or 30.", [["OK", () => hideBanner()]], "error");
    return;
  }
  app.draft.deltas = [...(app.draft.deltas || []), x].sort((a, b) => b - a);
  $("#xd-new").value = "";
  for (const r of Object.values(app.draft.tenors)) Object.assign(r, { [`rr${x}`]: null, [`rr${x}f`]: null, [`bf${x}`]: null, [`bf${x}f`]: null });
  reshape();       // the preview fills them: 25D × the starting factor
}
function removeExtra(kind, key) {
  const d = app.draft;
  if (kind === "tenor") {
    const { [key]: _, ...rest } = d.extra_tenors; d.extra_tenors = Object.keys(rest).length ? rest : null;
    delete d.tenors[key];
  } else if (kind === "std") {                  // a standard tenor the pair doesn't mark
    if (app.tenors.length <= 2) return;
    d.removed_tenors = [...(d.removed_tenors || []), key].sort((a, b) => tenorDays(a) - tenorDays(b));
    delete d.tenors[key];
  } else {
    const x = +key;
    d.deltas = (d.deltas || []).filter((v) => v !== x); if (!d.deltas.length) d.deltas = null;
    for (const r of Object.values(d.tenors)) for (const f of [`rr${x}`, `rr${x}f`, `bf${x}`, `bf${x}f`]) delete r[f];
    if (d.wing_locks) { delete d.wing_locks[`rr${x}`]; delete d.wing_locks[`bf${x}`]; }
  }
  reshape();
}
async function reshape() {
  app.tenors = tenorList();
  app.dirty = true; updateButtons();
  buildGrid();
  await runPreview();
}

// a tenor the published version doesn't have (an extra one just added) compares with nothing
function publishedRow(t) { return app.published.tenors[t] || {}; }
function same(a, b) {
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (typeof a === "boolean" || typeof b === "boolean") return !!a === !!b;
  return a !== null && b !== null && Math.abs(a - b) < 1e-9;
}

function renderGrid() {
  const cols = visibleCols();
  const resolved = app.preview.resolved;
  for (const el of $$("#grid thead input[data-lock]")) {
    const k = el.dataset.lock;
    el.checked = !!getLock(k);
    el.parentElement.classList.toggle("dirty", !!getLock(k) !== !!getLock(k, app.published));
  }
  for (const td of $$("#grid tbody td.tn")) td.title = expiryTitle(td.parentElement.dataset.t) + extraTitle(td.parentElement.dataset.t);   // refreshed with each update of the pair
  $("#rr-head").textContent = app.draft.rr_put ? "Risk reversal (put − call)" : "Risk reversal";
  for (const el of $$("#grid tbody input")) {
    const t = el.dataset.t, f = el.dataset.f;
    if (f === "psprd") { renderParentCell(el, t); continue; }
    const v = app.draft.tenors[t][f], pub = publishedRow(t)[f];
    const changed = !same(v, pub);
    const col = cols.find((c) => c.f === f);
    if (document.activeElement !== el) el.value = cellText(col, f, v);
    if (col.own) {                         // empty: follows the typed skew through the factor, shown greyed
      const imp = impliedSkew(app.draft.tenors[t], f), base = f === "skew_rr10" ? "25D RR skew × the 10D RR factor" : "10D BF skew ÷ the 10D BF factor";
      el.placeholder = Math.abs(imp) >= 0.005 ? fmt(rrSign(f) * imp, col.dp) : " ";
      el.classList.toggle("own", v != null);
      el.title = v != null ? `Own skew of the ${markLabel(OWN_SKEW[f])} (empty the cell to follow the ${base} again)`
        : `Follows the ${base}: ${fmt(rrSign(f) * imp, 3)}. Type a value to give the ${markLabel(OWN_SKEW[f])} its own skew`;
    }
    el.classList.toggle("dirty", changed);
    // ATM, RR and BF: green above the published value, red below (as shown, so in put − call on favour-puts pairs)
    const dir = changed && isMark(f) && v != null && pub != null ? Math.sign(rrSign(f) * (v - pub)) : 0;
    el.classList.toggle("up", dir > 0); el.classList.toggle("down", dir < 0);
    const xl = !!app.draft.excel && (isFollowField(f) || f === "spread");
    const fol = (app.draft.follow_market && isFollowField(f)) || xl;
    const held = f === "corr" && !movesWithBases();
    if (col.lock || fol || held || el.readOnly) {
      const lockRo = !!col.lock && (col.role === "factor") !== !!getLock(col.lock);
      const ro = fol || lockRo || held;
      el.readOnly = ro; el.tabIndex = ro ? -1 : 0;
      el.classList.toggle("ro", ro);
      el.title = xl ? "Marked in Excel: read from its export file (untick Marked in Excel in Setup to mark here)" :
        held ? (external() ? `Implied by the ATM ${app.draft.excel ? "from Excel" : "from FMD"} and the bases; it moves when either is published`
          : "Implied by the ATM and the bases (tick Move with bases in Setup to keep the correlation instead)") :
        fol ? `Follows ${srcName()}: published by the feed (untick Follow market in Setup to mark by hand)` :
        lockRo ? (col.role === "factor" ? `Calibrated from the ${col.delta}D quote (untick lock to edit)` : `25D × factor (untick lock to type the ${col.delta}D)`) : "";
    }
    el.classList.toggle("follow", fol);
    if (f === "atm") el.classList.toggle("derived", movesWithBases() || !!app.draft.follow_parent);
    if (f === "atm" && app.draft.follow_parent) el.title = `Moves with ${app.draft.spread_ref}: ATM = ${app.draft.spread_ref} + spread. Type an ATM to recalibrate the spread`;
    if (f === "atm" && app.draft.mode === "derived" && !external()) {
      el.title = app.draft.follow_bases ? "Moves with the bases; type a value to calibrate the correlation" : "Kept as typed while the bases move; the correlation follows";
    }
  }
  for (const td of $$("#grid td.calc")) {
    const col = cols[+td.dataset.c], r = resolved[td.dataset.t];
    td.textContent = r ? fmt(col.calc(r), col.dp) : "";
  }
  // draft − published, as shown (put − call on favour-puts pairs); blank when unchanged
  for (const td of $$("#grid td.diff")) {
    const t = td.dataset.t, f = td.dataset.d, v = app.draft.tenors[t][f], pub = publishedRow(t)[f];
    const d = v == null || pub == null ? 0 : rrSign(f) * (v - pub), on = Math.abs(d) >= 0.0005;
    td.textContent = on ? (d > 0 ? "+" : "") + fmt(d, 3) : "";
    td.classList.toggle("up", on && d > 0); td.classList.toggle("down", on && d < 0);
  }
}

function parentSpread(t, atm) {
  const pa = app.parent?.atm?.[t];
  return pa == null || atm == null ? null : atm - pa;
}
function renderParentCell(el, t) {
  const p = app.parent, pa = p?.atm?.[t], row = app.draft.tenors[t], fp = !!app.draft.follow_parent;
  const v = fp && row.psprd != null ? row.psprd : parentSpread(t, row.atm);
  if (document.activeElement !== el) el.value = fmt(v, 3);
  const pub = fp && publishedRow(t).psprd != null ? publishedRow(t).psprd : parentSpread(t, app.view.resolved[t]?.mid.atm);
  el.classList.toggle("dirty", !same(v, pub));
  const ro = app.draft.follow_market || !!app.draft.excel || pa == null;
  el.readOnly = ro; el.tabIndex = ro ? -1 : 0; el.classList.toggle("ro", ro);
  el.title = pa == null ? `${app.draft.spread_ref} has no ${t} ATM` :
    `${app.current} ATM − ${p.pair} ATM ${fmt(pa, 3)} (published v${p.version})\nType a spread to set the ATM to ${p.pair} + spread` +
    (fp ? `\nMoves with ${p.pair}: the spread is kept when ${p.pair} is published` : "");
}
function onCellInput(el) {
  const t = el.dataset.t, f = el.dataset.f, row = app.draft.tenors[t];
  const txt = el.value.trim();
  const v = txt === "" ? null : Number(txt);
  if (txt !== "" && !Number.isFinite(v)) { el.classList.add("dirty"); return; }
  if (f === "psprd") {                    // ATM = parent ATM + spread
    const pa = app.parent?.atm?.[t];
    if (v === null || pa == null) return;
    setDraftValue(t, "atm", Math.round((pa + v) * 1e6) / 1e6);
    if (app.draft.follow_parent) app.draft.tenors[t].psprd = v;      // kept when the parent moves
    return changed();
  }
  setDraftValue(t, f, v === null ? v : rrSign(f) * v);
  changed();
}
function setDraftValue(t, f, v) {
  const row = app.draft.tenors[t];
  if (f === "atm" && app.draft.follow_parent) {
    row.atm = v; row.psprd = null;         // calibrate the spread to the parent to this ATM
  } else if (f === "atm" && movesWithBases()) {
    row.atm = v; row.corr = null;          // calibrate correlation to this ATM
  } else if (f === "corr") {
    row.corr = v;
  } else {
    // an empty wing: 25D × factor; an empty own skew: follows the typed one
    row[f] = v === null && f !== "atm" && !/^(rr|bf)(?!25$)\d+$/.test(f) && !OWN_SKEW[f] ? 0 : v;
  }
}
function revertDraftValue(t, f) {
  app.draft.tenors[t][f] = clone(publishedRow(t)[f]);
  if (f === "atm" && app.draft.mode === "derived") app.draft.tenors[t].corr = clone(publishedRow(t).corr);
  if (f === "atm" && app.draft.follow_parent) app.draft.tenors[t].psprd = clone(publishedRow(t).psprd);
}

// a cell's value and the cells calculated from it, restored together by Esc
const LINKED = new Proxy({
  atm: ["atm", "corr", "psprd"], corr: ["corr", "atm"], psprd: ["psprd", "atm"],
}, { get: (o, f) => {
  const m = /^(rr|bf)(\d+)(f?)$/.exec(f);        // a wing's quote and its factor: 10D, extra deltas
  if (m && m[2] !== "25") return m[3] ? [f, f.slice(0, -1)] : [f, f + "f"];
  return o[f] ?? [f];
} });
let focusSnap = null;

function moveFocus(el, dRow) {
  const f = el.dataset.f;
  const i = app.tenors.indexOf(el.dataset.t) + dRow;
  if (i < 0 || i >= app.tenors.length) return;
  const next = $(`#grid input[data-t="${app.tenors[i]}"][data-f="${f}"]`);
  if (next) { next.focus(); next.select(); }
}

// ---------------------------------------------------------------- preview / dirty
let previewTimer = null, previewSeq = 0;
function changed() {
  app.dirty = true;
  defaultSkewExpiry();
  updateButtons();
  if (app.tab === "weights") weightsCalc();
  previewSeq++;                    // a preview still in flight was computed from the old draft: drop it
  clearTimeout(previewTimer);
  previewTimer = setTimeout(runPreview, 120);
}
async function runPreview() {
  const seq = ++previewSeq;
  try {
    const p = await api(`/api/pairs/${app.current}/preview`, { state: app.draft });
    if (seq !== previewSeq) return;
    app.preview = p;
    // copy calculated values into the draft, all but the cell being typed in, so its linked cell
    // (10D quote/factor, ATM/spread, ATM/corr) updates at once
    const a = document.activeElement, typing = a?.matches?.("#grid input.cell") ? a : null;
    const sync = (t, f) => { if (!(typing && typing.dataset.t === t && typing.dataset.f === f)) app.draft.tenors[t][f] = p.state.tenors[t][f]; };
    for (const t of app.tenors) {
      if (!p.state.tenors[t]) continue;
      for (const d of wingDeltas()) for (const f of [`rr${d}`, `rr${d}f`, `bf${d}`, `bf${d}f`]) sync(t, f);   // the calculated side of each wing
      if (app.draft.follow_parent) { sync(t, "atm"); sync(t, "psprd"); }     // ATM/spread computed from the parent
      if (app.draft.mode === "derived") { sync(t, "atm"); sync(t, "corr"); } // derived ATM/corr
    }
    hideBanner("error");
  } catch (e) {
    showBanner(`Draft is invalid: ${esc(e.message)}`, [], "error");
  }
  renderAll();
}
function updateButtons() {
  const sd = setupDirty();
  $("#su-save").disabled = !sd;
  $("#su-save").textContent = sd ? "Save ●" : "Save";
  $("#su-status").textContent = sd ? "Unsaved settings" : "";
  const oe = app.dirty && app.draft ? otherEdits() : null, pd = !!oe && (oe.keys.length + oe.cells.length > 0);
  $("#publish").disabled = !pd;
  $("#discard").disabled = !app.dirty;
  $("#publish").textContent = pd ? "Publish ●" : "Publish";
  $("#publish").title = pd && sd ? "Publishes your edits and the unsaved settings (Ctrl/Cmd+S)" : "Ctrl/Cmd+S";
  wxButton();
}

async function publish() {
  if (!app.dirty || $("#publish").disabled) return;      // settings alone are saved in Setup
  const open = (app.draft.weights?.events || []).filter((e) => !e.deleted && (!/^\d{4}-\d{2}-\d{2}$/.test(e.date || "") || !e.ccy || e.weight == null || e.weight === ""));
  if (open.length) {
    showBanner("A new event needs a date, a currency and a weight (Weights tab). Fill them in or remove the row with ✕.", [["OK", () => hideBanner()]], "error");
    return;
  }
  clearTimeout(previewTimer);
  $("#publish").disabled = true;
  app.publishing = true;          // our own version's live event may come before the reply: not someone else's
  try {
    await api(`/api/pairs/${app.current}/publish`, {
      state: app.draft, expected_version: app.baseVersion, comment: $("#comment").value,
    });
    $("#comment").value = "";
    await reloadView();
    await loadPairs();
    return true;
  } catch (e) {
    if (e.status === 409) {
      const l = e.data.latest;
      showBanner(`<b>${esc(l.user)}</b> published ${l.pair} v${l.version} at ${localTime(l.ts)} while you were editing. Nothing was saved.`, [
        ["Load theirs (discard mine)", () => reloadView()],
        ["Publish mine over it", () => rebase(l)],
      ]);
    } else {
      showBanner(`Publish failed: ${esc(e.message)}`, [], "error");
    }
    updateButtons();
    return false;
  } finally { app.publishing = false; }
}
async function rebase(latest) {
  // keep the draft, but compare against / build on the latest version
  const v = await api(`/api/pairs/${app.current}`);
  app.view = v; app.baseVersion = latest.version; app.published = pick(v.record);
  hideBanner(); renderAll(); changed();
}

async function loadExportFile() {
  if (app.dirty && !confirmDiscard()) return;
  let r;
  try { r = await api(`/api/pairs/${app.current}/load-export`, { state: app.draft }); }
  catch (e) { showBanner(`Last export: ${esc(e.message)}`, [["OK", () => hideBanner()]], "error"); return; }
  app.draft = pick(r.state); app.tenors = tenorList();
  const at = localTime(new Date(r.mtime * 1000).toISOString());
  $("#comment").value = `From ${r.file} (${at})`;
  changed(); buildGrid(); renderAll();
  showBanner(`Loaded ${esc(r.file)}, written ${at}` +
    (r.ours ? " <span class=\"muted\">(VolMarker's own last export)</span>" : "") +
    (r.missing.length ? `. <span class="warn">Not in the file, kept as they were: ${r.missing.join(", ")}</span>` : "") +
    ". Check the draft and Publish to take it over.", [["OK", () => hideBanner()]]);
}

// ---------------------------------------------------------------- banner
function showBanner(html, actions = [], kind = "") {
  const b = $("#banner");
  b.className = "banner " + kind; b.dataset.kind = kind;
  b.innerHTML = `<span>${html}</span>`;
  for (const [label, fn] of actions) {
    const btn = document.createElement("button"); btn.textContent = label; btn.onclick = fn; b.appendChild(btn);
  }
  b.hidden = false;
}
function hideBanner(kind) {
  const b = $("#banner");
  if (kind === undefined || b.dataset.kind === kind) b.hidden = true;
}

// ---------------------------------------------------------------- header / checks
function renderHeader() {
  const r = app.view.record, d = app.draft;
  $("#ph-pair").textContent = r.pair;
  const mode = d.mode === "derived" ? `Derived from ${d.bases.join(" × ")}` : "Marked";
  const by = r.source === "propagation" ? `auto-updated (${esc(r.comment)})` : `by ${esc(r.user)}`;
  $("#ph-sub").innerHTML = `${d.group ? esc(d.group) + " · " : ""}${mode}${d.key ? " · key pair" : ""} · v${r.version} ${by} at ${localTime(r.ts)}` +
    (r.source === "propagation" ? ` · last marked ${localTime(r.marked_ts)}` : "") +
    (app.view.dependents.length ? ` · feeds ${app.view.dependents.join(", ")}` : "") +
    (d.spread_ref ? (d.follow_parent ? ` · moves with ${esc(d.spread_ref)}` : ` · spread vs ${esc(d.spread_ref)}`) : "");
}
function renderWarnings() {
  const w = app.preview.warnings || [];
  $("#warnings").innerHTML = w.length ? w.map((x) => `<li>${esc(x)}</li>`).join("") : `<li class="ok">✓ No issues</li>`;
}
// a skew typed without an expiry expires at 17:30 today (the next weekday once 17:30 has passed),
// unless the published version already skews or the expiry was emptied by hand (= never)
const SKEW_F = ["skew_atm", "skew_rr", "skew_bf10", "skew_rr10", "skew_bf25"];
const hasSkew = (st) => Object.values(st?.tenors || {}).some((r) => SKEW_F.some((f) => r?.[f]));
function skewEod() {
  const d = new Date(); d.setHours(17, 30, 0, 0);
  if (d <= new Date()) do d.setDate(d.getDate() + 1); while (d.getDay() === 0 || d.getDay() === 6);
  return d.toISOString().replace(/\.\d+Z$/, "+00:00");
}
function defaultSkewExpiry() {
  const d = app.draft;
  if (!d || d.skew_expiry || app.skewNever === d || !hasSkew(d)) return;
  if (app.published?.pair === d.pair && hasSkew(app.published) && !app.published.skew_expiry) return;
  d.skew_expiry = skewEod(); renderSkewExpiry();
}
function renderSkewExpiry() {
  const v = app.draft.skew_expiry;
  $("#skew-exp").value = v ? toLocalInput(new Date(v)) : "";
}
function toLocalInput(d) {
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

// ---------------------------------------------------------------- broker market (FMD)
async function loadMarket(render = true) {
  if (!app.current) return;
  try {
    const src = app.draft?.pair === app.current ? `&source=${app.draft.market_source === "BBG" ? "BBG" : "FMD"}` : "";
    app.market = await api(`/api/pairs/${app.current}/market?brand=${encodeURIComponent($("#mkt-brand").value)}${src}`);
  } catch { app.market = null; }
  renderFeed(app.market && app.market.feed);
  const sel = $("#mkt-brand"), cur = sel.value;
  const brands = (app.market && app.market.brands) || [];
  sel.innerHTML = `<option value="auto">Auto (${srcName()} first)</option><option value="best">Best of brands</option>` +
    brands.map((b) => `<option value="${esc(b)}">${esc(b)}</option>`).join("");
  sel.value = [...sel.options].some((o) => o.value === cur) ? cur : "auto";
  if (app.market?.bbg) renderBbgFeed(app.market.bbg);
  if (render && app.view) { renderMarket(); renderFollow(); renderTermChart(); }
}
// the pair's market source, as the draft has it (Setup)
const srcName = (d = app.draft) => d?.market_source === "BBG" ? "Bloomberg" : "FMD";
// ---------------------------------------------------------------- Bloomberg feed (one for the desk, stops at 18:00)
async function loadBbg() {
  try { app.bbg = await api("/api/bbg"); } catch { app.bbg = null; }
  renderBbg();
}
function renderBbg() {
  const b = app.bbg, btn = $("#bbg-btn");
  if (!b) { btn.textContent = "Bloomberg"; btn.title = "VolMarker did not answer about Bloomberg"; return; }
  const due = b.running ? b.stop_due : b.other ? b.other.stop_due : b.stop_due;
  const until = due ? ` until ${localTime(due)}` : "";
  btn.classList.toggle("on", !!b.running);
  btn.classList.toggle("other", !!b.other);
  renderFenics();                     // the interval field is live while Bloomberg runs too
  if (b.running) {
    btn.textContent = "BBG: you";
    btn.title = `Bloomberg runs from this VolMarker for the desk${until}, every ${everyText(b.seconds)}: ${b.pairs ?? 0} pair(s), ${b.tickers ?? 0} tickers` +
      ` · last fetch ${b.last_msg ? localTime(b.last_msg) : "–"}` + (b.last_error ? ` · ${b.last_error}` : "") + ". Click to stop";
  } else if (b.other) {
    btn.textContent = `BBG: ${b.other.user}`;
    btn.title = `Bloomberg runs from ${b.other.user}'s VolMarker (${b.other.host})${until}, every ${everyText(b.other.seconds)} · last fetch ${b.other.last_msg ? localTime(b.other.last_msg) : "–"}`;
  } else {
    btn.textContent = "Bloomberg";
    btn.title = `Start Bloomberg for the desk from this PC's Terminal${until} (download limits): the pairs whose Setup prefers Bloomberg` +
      (b.stopped ? `. Last run: ${b.stopped}` : "");
  }
}
function renderBbgFeed(st) {     // from the market status every app reads: someone else may have started or stopped it
  const was = app.bbg && (app.bbg.running || !!app.bbg.other), now = st.state === "live";
  if (was !== now) loadBbg();
}
async function clickBbg() {
  await loadBbg();
  const b = app.bbg;
  if (!b) return;
  if (b.other) {
    showBanner(`Bloomberg is already running for the desk from ${esc(b.other.user)}'s VolMarker (${esc(b.other.host)}).`, [["OK", () => hideBanner()]]);
    return;
  }
  if (b.running) {
    if (!window.confirm("Stop Bloomberg for the whole desk? Bloomberg pairs then show FMD levels, and those that follow the market keep their last levels.")) return;
    try { app.bbg = await api("/api/bbg/stop", {}); } catch (err) { showBanner(esc(err.message), [["OK", () => hideBanner()]], "error"); }
    renderBbg(); return;
  }
  $("#bbg-btn").disabled = true; $("#bbg-btn").textContent = "Starting…";
  try { app.bbg = await api("/api/bbg/start", { seconds: fenicsSeconds() }); }
  catch (err) { showBanner(`Bloomberg not started: ${esc(err.message)}`, [["OK", () => hideBanner()]], "error"); }
  $("#bbg-btn").disabled = false;
  renderBbg();
  loadMarket();
}
function renderFeed(st) {
  const el = $("#fmd"); if (!st) return;
  el.classList.toggle("off", st.state === "off");
  el.classList.toggle("warn", st.state === "down");
  el.textContent = st.state === "live" ? "● FMD live" : st.state === "down" ? "● FMD down" : "FMD off";
  el.title = st.state === "off" ? "No market data feed running" :
    `${st.transport === "xml" ? "FMD 1.0 from the Fenics XML poster" : "Fenics Market Data"} ${st.host || ""} · last message ${st.last_msg ? localTime(st.last_msg) : "–"}` + (st.last_error ? ` · ${st.last_error}` : "");
}
// ---------------------------------------------------------------- Fenics login (FMD 1.0 via the XML poster)
async function loadFenics() {
  try { app.fenics = await api("/api/fenics"); } catch { app.fenics = null; }
  renderFenics();
}
function renderFenics() {
  const f = app.fenics, on = !!f?.logged_in, btn = $("#fenics-btn");
  btn.textContent = on ? `Fenics: ${f.user}` : "Fenics login";
  btn.classList.toggle("on", on);
  btn.title = on ? `Logged in to Fenics ${f.url}: FMD 1.0 vols every ${everyText(f.seconds)}. Click to log out` :
    "Log in to Fenics to fetch the FMD 1.0 vols (XML poster)";
  $("#wx-pass").placeholder = on ? "(your Fenics login)" : "Password";
  // the interval field: whole minutes in min, anything else in s (not while it is being typed in)
  const sec = fenicsSeconds();
  if (!$(".fx-every").contains(document.activeElement)) {
    const unit = sec % 60 ? 1 : 60;
    $("#fx-unit").value = unit; $("#fx-int").value = sec / unit;
  }
  const live = on || !!app.bbg?.running;
  $(".fx-every").classList.toggle("on", live);
  $(".fx-every").title = (live ? "How often the FMD 1.0 vols (Fenics login) and Bloomberg are fetched; changes apply at once"
    : "How often to fetch the FMD 1.0 vols (Fenics login) and Bloomberg once started") + " (at least 10 s)";
}
// the Fenics user: the Windows login, or the name of the last login that worked if it differs
const fenicsUserDefault = () => app.prefs.fenics_login || app.me?.user || "";
function rememberFenicsUser(name) {
  const keep = name && name !== app.me?.user ? name : undefined;
  if (app.prefs.fenics_login !== keep || "fenics_user" in app.prefs) {
    app.prefs.fenics_login = keep; delete app.prefs.fenics_user; savePrefs();
  }
}
const everyText = (sec) => sec % 60 ? `${sec} s` : `${sec / 60} min`;
const fenicsSeconds = () => (app.fenics?.logged_in ? app.fenics.seconds : app.bbg?.running ? app.bbg.seconds : app.prefs.fenics_seconds) || 300;
async function setFenicsInterval() {
  const el = $("#fx-int"), sec = Number(el.value) * Number($("#fx-unit").value);
  const bad = !(sec >= 10);
  el.classList.toggle("bad", bad);
  if (bad) { el.title = "At least 10 seconds"; return; }
  el.title = "";
  app.prefs.fenics_seconds = sec; savePrefs();
  if (app.fenics?.logged_in) {
    try { app.fenics = await api("/api/fenics/interval", { seconds: sec }); }
    catch (err) { el.classList.add("bad"); el.title = err.message; return; }
  }
  if (app.bbg?.running) {             // Bloomberg fetches as often as FMD 1.0
    try { app.bbg = await api("/api/bbg/interval", { seconds: sec }); }
    catch (err) { el.classList.add("bad"); el.title = err.message; return; }
    renderBbg();
  }
  renderFenics();
}
async function openFenics() {
  await loadFenics();                  // current status and server (config.json may have changed)
  const f = app.fenics || {}, on = !!f.logged_in;
  $("#fx-user").value = on ? f.user : fenicsUserDefault();
  $("#fx-user").readOnly = on;
  $("#fx-pass").value = ""; $("#fx-pass").closest("label").hidden = on;
  $("#fx-ok").hidden = on;
  $("#fx-logout").hidden = !on;
  $("#fx-err").textContent = "";
  $("#fx-state").textContent = !app.fenics ? "VolMarker did not answer about the Fenics login: restart VolMarker (it may be older than this page)" :
    !f.url ? "No Fenics server set (config.json: fmd.xml.url)" :
    (on ? `${f.url} · every ${everyText(f.seconds)} · ${f.connected ? `last fetch ${f.last_msg ? localTime(f.last_msg) : "–"}` : "not answering"}${f.last_error ? ` · ${f.last_error}` : ""}` +
      (f.no_vols?.length ? ` · no vols in Fenics (asked again hourly): ${f.no_vols.join(", ")}` : "")
      : `${f.url} · every ${everyText(fenicsSeconds())} (the field at the top)`);
  $("#dlg-fenics").showModal();
  if (!on) ($("#fx-user").value ? $("#fx-pass") : $("#fx-user")).focus();
}
async function submitFenics(e) {
  e.preventDefault();
  const username = $("#fx-user").value.trim();
  $("#fx-ok").disabled = true; $("#fx-err").textContent = "Logging in…";
  try {
    app.fenics = await api("/api/fenics/login", { username, password: $("#fx-pass").value, seconds: fenicsSeconds() });
    rememberFenicsUser(username);
    $("#dlg-fenics").close();
  } catch (err) { $("#fx-err").textContent = err.message; }
  $("#fx-pass").value = "";
  $("#fx-ok").disabled = false;
  renderFenics();
}

function mktQuote(t, m) {
  if (!app.market || !$("#mkt-show").checked || (app.market.feed.state === "off" && !app.market.live)) return null;
  return app.market.view?.[t]?.[m] || null;
}
function renderMarket() {
  const res = app.preview.resolved;
  for (const td of $$("#grid td.mk")) {
    const t = td.dataset.t, m = td.dataset.m, sg = rrSign(m), mq = mktQuote(t, m), el = $(".mq", td);
    td.classList.remove("out");
    if (!mq) { el.textContent = ""; el.title = ""; continue; }
    const q = sg < 0 ? rrFlip(mq) : mq;
    const two = (v) => (v == null ? "–" : (Math.abs(v) < 0.005 ? 0 : v).toFixed(2));
    el.textContent = (q.bid != null || q.offer != null) && q.bid !== q.offer ? `${two(q.bid)} / ${two(q.offer)}` : `mid ${two(q.mid)}`;
    if (q.alt_atm) el.textContent += "*";
    el.classList.toggle("stale", !!q.stale);
    const v = res[t]?.mid[m] == null ? null : sg * res[t].mid[m];
    let side = "";                   // only a real range: a source quoting bid = offer gives a mid, not a range
    const ranged = q.bid != null && q.offer != null && q.offer - q.bid > 1e-9;
    if (v != null && ranged && v < q.bid - 1e-9) side = `below bid by ${(q.bid - v).toFixed(3)}`;
    if (v != null && ranged && v > q.offer + 1e-9) side = `above offer by ${(v - q.offer).toFixed(3)}`;
    td.classList.toggle("out", !!side);
    const al = app.alerts.find((a) => a.key === `${app.current}|${t}|${m}`);
    td.classList.toggle("alert", !!al);
    el.title = `${q.brand}${q.ptype ? " " + q.ptype : ""} · mid ${fmt(q.mid, 3)}` +
      (q.age_min != null ? ` · ${age(q.age_min)} old` : "") + (q.alt_atm ? ` · *other ATM convention than ${app.draft.atm_type}` : "") +
      (side ? `\nYour mark is ${side}` : "") +
      (al ? `\nALERT since ${localTime(al.since)}: published ${fmt(sg * al.value, 2)} vs FMD ${fmt(sg * al.mkt, 2)} (${sg * al.dev > 0 ? "+" : ""}${fmt(sg * al.dev, 2)}, tol ${fmt(al.tol, 2)})` : "") +
      (app.draft.follow_market ? "" : "\nClick, or press M in the cell, to set the draft to the broker mid");
  }
}
function setFromMarket(t, m, v, force = false) {
  const row = app.draft.tenors[t];
  if (v == null || ((app.draft.follow_market || app.draft.excel) && !force)) return;
  if (m === "atm") setDraftValue(t, "atm", v);      // as typed: recalibrates the correlation / spread to the parent
  else if (/^(rr|bf)\d+$/.test(m) && m.slice(2) !== "25") {
    const w = m.slice(0, 2);
    row[m] = v;                                     // the wing's quote itself (input when unlocked or following FMD)
    if (Math.abs(row[`${w}25`]) > 1e-12) row[`${m}f`] = v / row[`${w}25`];   // locked: calibrate the factor
  } else row[m] = v;
}

function renderFollow() {
  const bar = $("#followbar"), d = app.draft, pub = app.published;
  if (d.excel || pub.excel) {
    const r = app.view.record, sum = app.pairs.find((p) => p.pair === app.current) || {};
    let html = !pub.excel ? "<b>Marked in Excel</b> is switched on in the draft. Publish to hand the marks to Excel: from then on VolMarker reads the pair's export file and stops writing it."
      : !d.excel ? "<b>Marked in Excel</b> switched off in the draft. Publish to mark the pair here again; VolMarker then writes its export files."
      : `<b>Marked in Excel</b> · ` + (r.excel_file ? `last export read ${localTime(new Date(r.excel_mtime * 1000).toISOString())}`
        : `waiting for Excel's next export of ${[app.current.slice(0, 3), app.current.slice(3)].map((c) => app.me.fa_ccy?.[c] || c).join("")}volsurface.txt`) +
        (r.excel_file ? ` <span class="muted">(${esc(r.excel_file.split(/[\\/]/).pop())})</span>` : "") +
        ` · VolMarker doesn't write this pair's files.` + (sum.excel_error ? ` <span class="warn">Last file not readable: ${esc(sum.excel_error)}</span>` : "");
    bar.className = "followbar" + (sum.excel_error ? " down" : ""); bar.innerHTML = html; bar.hidden = false;
    return;
  }
  const sum = app.pairs.find((p) => p.pair === app.current) || {};
  if (sum.excel_foreign && !d.follow_market && !pub.follow_market) {
    bar.className = "followbar held";
    bar.innerHTML = "<b>The export file was changed outside VolMarker</b> (Excel?). Load it into the draft to take those marks over, " +
      "or tick Marked in Excel in Setup if Excel keeps marking this pair. ";
    const btn = document.createElement("button"); btn.textContent = "Last export"; btn.onclick = loadExportFile;
    bar.appendChild(btn); bar.hidden = false;
    return;
  }
  if (!d.follow_market && !pub.follow_market) { bar.hidden = true; return; }
  bar.hidden = false;
  const f = (app.market && app.market.follow) || {};
  let cls = "", html;
  const src = srcName(pub);
  if (d.follow_market && !pub.follow_market) html = `<b>Follow market</b> (${srcName()}) is switched on in the draft. Publish to hand ATM, RR and BF to the feed.`;
  else if (!d.follow_market) html = "<b>Follow market</b> switched off in the draft. Publish to take the surface back; the current values stay as your marks.";
  else {
    const h = f.health || "down";
    cls = h === "ok" || h === "starting" ? "" : h;
    const v = app.view.record;
    const feedUp = (src === "Bloomberg" ? app.market?.bbg?.state : app.market?.feed?.state) === "live";
    html = h === "stopped" ? `<b>Follows Bloomberg, which is not running</b> (stopped for the evening). Fenics keeps v${v.version} from ${localTime(v.ts)} until someone starts Bloomberg again.`
      : h === "down" ? `<b>Follows ${src}, but it is not updating</b> (${!feedUp ? `${src} feed down` : "follower not running"}). Fenics keeps v${v.version} from ${localTime(v.ts)}.`
      : h === "starting" ? `<b>Follows ${src}.</b> Waiting for the follower in the feed process…`
      : `<b>Follows ${src}</b> · last ${src} publish ${f.last_publish ? localTime(f.last_publish) : "–"} · checked ${f.last_check ? localTime(f.last_check) : "–"}` +
        (f.waiting ? " · next publish due (throttled)" : "");
    const live = h !== "down" && h !== "stopped";
    if (live && f.missing) html += ` · <span title="${esc((f.missing_list || []).join(", "))}">${f.missing} mark(s) without a fresh ${src} quote keep their last value</span>`;
    for (const j of (live && f.held) || [])
      html += `<br>Held: ${j.tenor} ${markLabel(j.mark)}${rrSign(j.mark) < 0 ? " (P−C)" : ""} ${fmt(rrSign(j.mark) * j.from, 2)} → ${fmt(rrSign(j.mark) * j.to, 2)}, taken in ${j.accept_in}s unless it reverts`;
    html += " · You keep spread, skew and event weights." +
      (d.mode === "derived" ? ` The correlation is implied from the ${src} ATMs and the bases.` : "");
  }
  bar.className = "followbar " + cls; bar.innerHTML = html;
}

function renderAll() {
  renderHeader(); renderFollow(); renderGrid(); renderMarket(); renderWarnings(); renderSkewExpiry(); renderTermChart(); updateButtons();
  if (app.tab === "s3d") render3D();
  if (app.tab === "changes") renderChanges();
}

// ---------------------------------------------------------------- charts
const tip = $("#tooltip");
function lineChart(el, { n, xLabel, xTicks, series, yLabel, markers = [] }) {
  const W = el.clientWidth || 600, H = el.clientHeight || 240;
  const m = { l: 44, r: 64, t: 10, b: 24 };
  const all = series.flatMap((s) => s.values.concat((s.whiskers || []).flat()).filter((v) => v !== null && v !== undefined));
  if (!all.length) { el.innerHTML = `<div class="muted" style="padding:20px">No data</div>`; return; }
  let lo = Math.min(...all), hi = Math.max(...all);
  const pad = Math.max((hi - lo) * 0.1, 0.1); lo -= pad; hi += pad;
  const step = niceStep((hi - lo) / 5);
  const x = (i) => m.l + (n === 1 ? 0 : (i * (W - m.l - m.r)) / (n - 1));
  const y = (v) => m.t + ((hi - v) * (H - m.t - m.b)) / (hi - lo);
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(yLabel || "chart")}">`;
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
    s += `<line x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}" stroke="var(--grid)" stroke-width="1"/>`;
    s += `<text x="${m.l - 6}" y="${y(v) + 4}" text-anchor="end">${v.toFixed(step < 0.1 ? 2 : 1)}</text>`;
  }
  s += `<line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" stroke="var(--axis)"/>`;
  const rowEnd = [];   // stack event labels in rows so close events don't collide
  for (const mk of [...markers].sort((a, b) => a.i - b.i)) {
    const w = mk.label.length * 6.5 + 14;
    let row = rowEnd.findIndex((end) => x(mk.i) > end);
    if (row < 0) { row = rowEnd.length; rowEnd.push(0); }
    rowEnd[row] = x(mk.i) + w;
    const ly = m.t + 8 + row * 13;
    s += `<line x1="${x(mk.i)}" x2="${x(mk.i)}" y1="${ly + 4}" y2="${H - m.b}" stroke="var(--muted)" stroke-dasharray="2 3"/>`;
    s += `<text x="${x(mk.i) + 3}" y="${ly}">${esc(mk.label)}</text>`;
  }
  for (const [i, label] of xTicks) s += `<text x="${x(i)}" y="${H - 6}" text-anchor="middle">${esc(label)}</text>`;
  for (const se of [...series].reverse()) {   // first series drawn on top
    let d = "", pen = false;
    se.values.forEach((v, i) => {
      if (v === null || v === undefined) { pen = false; return; }
      d += `${pen ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`; pen = true;
    });
    if (se.whiskers) se.whiskers.forEach((w, i) => {
      if (w) s += `<line x1="${x(i)}" x2="${x(i)}" y1="${y(w[0])}" y2="${y(w[1])}" stroke="${se.color}" stroke-width="2" stroke-linecap="round"/>`;
    });
    if (se.noLine) { se.values.forEach((v, i) => { if (v != null) s += `<circle cx="${x(i)}" cy="${y(v)}" r="4" fill="${se.color}" stroke="var(--surface)" stroke-width="2"/>`; }); continue; }
    s += `<path d="${d}" fill="none" stroke="${se.color}" stroke-width="2" stroke-linejoin="round" ${se.dash ? 'stroke-dasharray="5 4"' : ""}/>`;
    if (se.dots) se.values.forEach((v, i) => { if (v != null) s += `<circle cx="${x(i)}" cy="${y(v)}" r="3.5" fill="${se.color}" stroke="var(--surface)" stroke-width="2"/>`; });
  }
  // direct labels at the last point, nudged apart so they never overlap
  const labels = series.filter((se) => se.label !== false).map((se) => {
    const li = se.values.map((v, i) => (v == null ? -1 : i)).filter((i) => i >= 0).pop();
    return li === undefined ? null : { name: se.name, x: x(li) + 8, y: y(se.values[li]) + 4 };
  }).filter(Boolean).sort((a, b) => a.y - b.y);
  for (let k = 1; k < labels.length; k++) labels[k].y = Math.max(labels[k].y, labels[k - 1].y + 13);
  for (const l of labels) s += `<text x="${l.x}" y="${l.y}" style="fill:var(--ink-2)">${esc(l.name)}</text>`;
  s += `<line class="xh" x1="0" x2="0" y1="${m.t}" y2="${H - m.b}" stroke="var(--axis)" visibility="hidden"/>`;
  s += `<rect x="${m.l}" y="0" width="${W - m.l - m.r}" height="${H}" fill="transparent"/></svg>`;
  el.innerHTML = s;
  const svg = el.firstChild, xh = $(".xh", svg);
  svg.addEventListener("mousemove", (ev) => {
    const r = svg.getBoundingClientRect();
    const px = ((ev.clientX - r.left) * W) / r.width;
    const i = Math.max(0, Math.min(n - 1, Math.round(((px - m.l) * (n - 1)) / (W - m.l - m.r))));
    xh.setAttribute("x1", x(i)); xh.setAttribute("x2", x(i)); xh.setAttribute("visibility", "visible");
    tip.innerHTML = `<b>${esc(xLabel(i))}</b>` + series.map((se) =>
      `<div class="row"><span class="sw" style="background:${se.color}"></span>${esc(se.name)}<span class="v">${fmt(se.values[i], 3)}</span></div>`).join("");
    tip.hidden = false;
    placeTip(tip, ev);
  });
  svg.addEventListener("mouseleave", () => { tip.hidden = true; xh.setAttribute("visibility", "hidden"); });
}
function niceStep(raw) {
  const p = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / p;
  return (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * p;
}

function renderTermChart() {
  const res = app.preview.resolved, T = app.tenors.filter((t) => res[t]);
  const series = [{ name: app.dirty ? "Draft" : "Mid", color: "var(--s1)", values: T.map((t) => res[t].mid.atm), dots: true }];
  if (app.dirty) series.push({ name: "Published", color: "var(--muted)", dash: true, values: T.map((t) => app.view.resolved[t]?.mid.atm ?? null) });
  if (T.some((t) => Math.abs(res[t].quoted.atm - res[t].mid.atm) > 1e-9))
    series.push({ name: "Fenics", color: "var(--s2)", values: T.map((t) => res[t].quoted.atm) });
  if (app.draft.mode === "derived") {
    ["var(--s3)", "var(--s4)"].forEach((color, k) => {
      const b = app.draft.bases[k], bv = app.view.bases[b];
      if (bv) series.push({ name: b, color, values: T.map((t) => bv.atm[t] ?? null) });
    });
  }
  if (app.parent && app.draft.mode !== "derived" && !app.parent.missing)
    series.push({ name: app.parent.pair, color: "var(--s3)", values: T.map((t) => app.parent.atm[t] ?? null) });
  if (T.some((t) => mktQuote(t, "atm")))
    series.push({ name: "Market", color: "var(--s5)", noLine: true, label: false,
      values: T.map((t) => mktQuote(t, "atm")?.mid ?? null),
      whiskers: T.map((t) => { const q = mktQuote(t, "atm"); return q && q.bid != null && q.offer != null ? [q.bid, q.offer] : null; }) });
  $("#legend").innerHTML = series.length > 1 ? series.map((s) =>
    `<span><i class="${s.dash ? "dash" : ""}" style="background:${s.color}"></i>${esc(s.name)}</span>`).join("") : "";
  lineChart($("#chart"), {
    n: T.length, xLabel: (i) => T[i], xTicks: T.map((t, i) => [i, t]), series, yLabel: "ATM vol by tenor",
  });
}

// ---------------------------------------------------------------- 3D surface
// smile points left to right: the puts from the far wing in, ATM, the calls out (10P 25P ATM 25C 10C)
const smileLabels = (ds) => [...[...ds].reverse().map((d) => `${d}D P`), "ATM", ...ds.map((d) => `${d}D C`)];
const SEQ = ["#cde2fb", "#b7d3f6", "#9ec5f4", "#86b6ef", "#6da7ec", "#5598e7", "#3987e5", "#2a78d6", "#256abf", "#1c5cab", "#184f95", "#104281", "#0d366b"];
const view3d = { yaw: -0.65, pitch: 0.55 };

function smile(r, ds = allDeltas()) {   // pillar vols, as smileLabels
  if (!r || r.atm == null) return null;
  const v = (d, s) => (r[`bf${d}`] == null ? null : r.atm + r[`bf${d}`] + (s * r[`rr${d}`]) / 2);
  return [...[...ds].reverse().map((d) => v(d, -1)), r.atm, ...ds.map((d) => v(d, 1))];
}
function hexRgb(h) { return [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16)); }
function mix(a, b, t) { const A = hexRgb(a), B = hexRgb(b); return `rgb(${A.map((v, i) => Math.round(v + (B[i] - v) * t)).join(",")})`; }
function seqColor(t) {
  t = Math.max(0, Math.min(1, t)) * (SEQ.length - 1);
  const i = Math.min(SEQ.length - 2, Math.floor(t));
  return mix(SEQ[i], SEQ[i + 1], t - i);
}
function isDark() {
  const th = document.documentElement.dataset.theme;
  return th ? th === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
}
function divColor(t) {   // t in [-1, 1]: blue (down) - gray - red (up)
  const mid = isDark() ? "#383835" : "#f0efec";
  return t < 0 ? mix(mid, "#1c5cab", Math.min(1, -t)) : mix(mid, "#c53a39", Math.min(1, t));
}

function surfaceData() {
  const src = $('input[name="s3-src"]:checked').value;
  const res = app.preview.resolved;
  const T = app.tenors.filter((t) => res[t]?.mid.atm != null);
  const ds = allDeltas(), n = 2 * ds.length + 1;
  let grid;
  if (src === "diff") {
    grid = T.map((t) => {
      const a = smile(res[t].mid, ds), b = smile(app.view.resolved[t]?.mid, ds);
      return a && b ? a.map((v, j) => (v == null || b[j] == null ? 0 : v - b[j])) : Array(n).fill(0);
    });
  } else {
    grid = T.map((t) => smile(src === "quoted" ? res[t].quoted : res[t].mid, ds));
  }
  return { T, grid, diff: src === "diff", labels: smileLabels(ds) };
}

function render3D() {
  const el = $("#surf3d");
  const { T, grid, diff, labels } = surfaceData();
  const N = labels.length;
  if (T.length < 2) { el.innerHTML = `<div class="muted" style="padding:20px">Need at least two tenors with an ATM</div>`; return; }
  const W = el.clientWidth || 900, H = el.clientHeight || 560;
  const flat = grid.flat();
  let lo = Math.min(...flat), hi = Math.max(...flat);
  if (diff) { const m = Math.max(Math.abs(lo), Math.abs(hi), 0.01); lo = -m; hi = m; }
  else if (hi - lo < 0.2) { const c = (hi + lo) / 2; lo = c - 0.1; hi = c + 0.1; }
  const color = (v) => (diff ? divColor(v / hi) : seqColor((v - lo) / (hi - lo)));

  // model coordinates: x = delta (-1..1), y = tenor (-1 short .. 1 long), z = vol (-0.42..0.42)
  const ax = $("#s3-axis").value;
  const tpos = T.map((t) => (ax === "sqrt" ? Math.sqrt(tenorDays(t)) : T.indexOf(t)));
  const ty = (i) => -1 + (2 * (tpos[i] - tpos[0])) / (tpos[tpos.length - 1] - tpos[0]);
  const dx = (j) => -1 + (2 * j) / (N - 1);
  const vz = (v) => -0.42 + (0.84 * (v - lo)) / (hi - lo);

  const { yaw, pitch } = view3d, cy = Math.cos(yaw), sy = Math.sin(yaw), cp = Math.cos(pitch), sp = Math.sin(pitch);
  const scale = Math.min(W, H * 1.3) * 0.27, ox = W / 2, oy = H / 2 - 10;
  const P = (x, y, z) => {
    const x1 = x * cy - y * sy, y1 = x * sy + y * cy;
    const depth = y1 * cp - z * sp;          // larger = farther from the viewer (camera above, in front)
    const up = z * cp + y1 * sp;
    return [ox + x1 * scale, oy - up * scale, depth];
  };

  let s = `<svg viewBox="0 0 ${W} ${H}">`;
  // floor grid + back walls
  const zf = -0.42;
  const line = (a, b, attrs) => `<line x1="${a[0]}" y1="${a[1]}" x2="${b[0]}" y2="${b[1]}" ${attrs}/>`;
  for (let j = 0; j < N; j++) s += line(P(dx(j), -1, zf), P(dx(j), 1, zf), `stroke="var(--grid)"`);
  T.forEach((_, i) => (s += line(P(-1, ty(i), zf), P(1, ty(i), zf), `stroke="var(--grid)"`)));
  // vertical axis on the back corner (the one farthest from the viewer)
  const corners = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
  const back = corners.reduce((b, c) => (P(c[0], c[1], 0)[2] > P(b[0], b[1], 0)[2] ? c : b));
  const step = niceStep((hi - lo) / 5);
  let vlabels = "";   // drawn after the surface so they stay readable
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) {
    const a = P(back[0], back[1], vz(v));
    s += line(a, P(back[0] === 1 ? -1 : 1, back[1], vz(v)), `stroke="var(--grid)" stroke-dasharray="2 3"`);
    vlabels += `<text x="${a[0] - 6}" y="${a[1] + 4}" text-anchor="end">${(diff && v > 0 ? "+" : "") + v.toFixed(step < 0.1 ? 2 : 1)}</text>`;
  }
  s += line(P(back[0], back[1], zf), P(back[0], back[1], 0.42), `stroke="var(--axis)"`);

  // quads, painted back to front
  const quads = [];
  for (let i = 0; i < T.length - 1; i++) for (let j = 0; j < N - 1; j++) {
    const pts = [[i, j], [i, j + 1], [i + 1, j + 1], [i + 1, j]].map(([a, b]) => P(dx(b), ty(a), vz(grid[a][b])));
    const avg = (grid[i][j] + grid[i][j + 1] + grid[i + 1][j] + grid[i + 1][j + 1]) / 4;
    quads.push({ pts, depth: pts.reduce((m, p) => m + p[2], 0) / 4, fill: color(avg) });
  }
  quads.sort((a, b) => b.depth - a.depth);
  for (const q of quads) s += `<polygon points="${q.pts.map((p) => p[0].toFixed(1) + "," + p[1].toFixed(1)).join(" ")}" fill="${q.fill}" stroke="var(--surface)" stroke-width="1" stroke-linejoin="round"/>`;

  // axis labels on the front floor edges
  const front = corners.reduce((b, c) => (P(c[0], c[1], 0)[2] < P(b[0], b[1], 0)[2] ? c : b));
  const yEdge = front[1], xEdge = front[0];
  labels.forEach((d, j) => { const a = P(dx(j), yEdge * 1.12, zf); s += `<text x="${a[0]}" y="${a[1] + 12}" text-anchor="middle">${d}</text>`; });
  T.forEach((t, i) => {
    if (ax === "sqrt" && (["1W", "2W", "2M", "9M", "4Y"].includes(t) || !STD_TENOR_DAYS[t])) return;   // crowded at the short end
    const a = P(xEdge * 1.12, ty(i), zf); s += `<text x="${a[0]}" y="${a[1] + 12}" text-anchor="middle">${t}</text>`;
  });
  const da = P(0, yEdge * 1.32, zf), ta = P(xEdge * 1.36, 0, zf);
  s += `<text class="axis" x="${da[0]}" y="${da[1] + 14}" text-anchor="middle">Delta</text>`;
  s += `<text class="axis" x="${ta[0]}" y="${ta[1] + 14}" text-anchor="middle">Tenor</text>`;
  s += vlabels;
  s += `<circle class="hov" r="5" fill="none" stroke="var(--ink)" stroke-width="2" visibility="hidden"/></svg>`;
  el.innerHTML = s;

  // hover: nearest vertex
  const verts = [];
  T.forEach((t, i) => grid[i].forEach((v, j) => { const p = P(dx(j), ty(i), vz(v)); verts.push({ t, d: labels[j], v, x: p[0], y: p[1], depth: p[2] }); }));
  const svg = el.firstChild, hov = $(".hov", svg);
  svg.onmousemove = (ev) => {
    if (drag3d) return;
    const r = svg.getBoundingClientRect(), mx = ((ev.clientX - r.left) * W) / r.width, my = ((ev.clientY - r.top) * H) / r.height;
    let best = null, bd = 18 * 18;
    for (const v of verts) { const d = (v.x - mx) ** 2 + (v.y - my) ** 2; if (d < bd || (best && d === bd && v.depth < best.depth)) { bd = d; best = v; } }
    if (!best) { tip.hidden = true; hov.setAttribute("visibility", "hidden"); return; }
    hov.setAttribute("cx", best.x); hov.setAttribute("cy", best.y); hov.setAttribute("visibility", "visible");
    tip.innerHTML = `<b>${best.t} · ${best.d}</b><div class="row">${diff ? "Change" : "Vol"}<span class="v">${diff && best.v > 0 ? "+" : ""}${fmt(best.v, 3)}</span></div>`;
    tip.hidden = false;
    placeTip(tip, ev);
  };
  svg.onmouseleave = () => { tip.hidden = true; hov.setAttribute("visibility", "hidden"); };

  // colour scale
  const stops = diff ? [-1, -0.5, 0, 0.5, 1].map((t) => divColor(t)) : SEQ;
  $("#s3-scale").innerHTML = `<span>${diff ? "−" + fmt(hi, 2) : fmt(lo, 2)}</span><span class="bar" style="background:linear-gradient(90deg,${stops.join(",")})"></span><span>${diff ? "+" + fmt(hi, 2) : fmt(hi, 2)}</span><span class="muted">${diff ? "vol change vs published" : "vol"}</span>`;
}

let drag3d = null;
function wire3d() {
  const el = $("#surf3d");
  el.addEventListener("pointerdown", (e) => { drag3d = { x: e.clientX, y: e.clientY, ...view3d }; el.classList.add("drag"); el.setPointerCapture(e.pointerId); tip.hidden = true; });
  el.addEventListener("pointermove", (e) => {
    if (!drag3d) return;
    view3d.yaw = drag3d.yaw + (e.clientX - drag3d.x) * 0.008;
    view3d.pitch = Math.max(0.05, Math.min(1.5, drag3d.pitch + (e.clientY - drag3d.y) * 0.006));
    render3D();
  });
  const end = () => { drag3d = null; el.classList.remove("drag"); };
  el.addEventListener("pointerup", end); el.addEventListener("pointercancel", end);
  $$('input[name="s3-src"]').forEach((r) => (r.onchange = render3D));
  $("#s3-axis").onchange = render3D;
  $("#s3-reset").onclick = () => { view3d.yaw = -0.65; view3d.pitch = 0.55; render3D(); };
}

// ---------------------------------------------------------------- weights tab
const isoToday = () => { const d = new Date(), p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`; };
const useDefaults = () => app.draft.weights.use_defaults !== false;
function renderWeights(reload) {
  const w = app.draft.weights, [c1, c2] = [app.current.slice(0, 3), app.current.slice(3)];
  $("#factors").innerHTML = WEEKDAYS.map((d, i) =>
    `<label>${d}<input class="num wf" data-wd="${i}" value="${fmt(w.weekdays[i], 2)}"></label>`).join("") +
    `<span class="fsep"></span>` + [["holiday1", `${c1} holiday`], ["holiday2", `${c2} holiday`]].map(([k, l]) =>
    `<label title="Multiplies the weekday weight on a ${l}">${l}<input class="num wf" data-k="${k}" value="${fmt(w[k], 2)}"></label>`).join("");
  const cut = (app.me.cuts || {})[app.draft.cut || "NYC"];
  $("#cut-note").textContent = cut ? `Expiry cut ${app.draft.cut || "NYC"}: ${cutLabel(cut)} (Setup)` : "";
  $("#ev-usedef").checked = useDefaults();
  renderEvents();
  renderTestDates();
  if (reload) { loadDefEvents(); loadDefaults(); loadCcyEvents(); }
  loadWeightsExport();
  weightsCalc(0);
}
// one row per date: desk default, pair override of a default, or the pair's own event
// one row per date and currency (calendar.effective_events): an own event with a currency replaces
// that currency's default on its date, one without (older events, calibrated weights) the whole day
// events just added, kept at the top of their table until described and left (then sorted into place)
const evPending = new WeakSet(), dfPending = new WeakSet();
// re-render a table of inputs once focus has moved on (Tab, Enter, click), keeping the cursor in the same cell
const cellKey = (el) => [el.dataset.i, el.dataset.date, el.dataset.ccy, el.dataset.k].join("|");
function rerenderKeepFocus(table, render) {
  setTimeout(() => {
    const a = document.activeElement, key = table.contains(a) && a.dataset.k ? cellKey(a) : null;
    render();
    const el = key && [...table.querySelectorAll("[data-k]")].find((x) => cellKey(x) === key);
    if (el) { el.focus(); el.select?.(); }
  }, 0);
}
// a pinned row is let go when focus leaves it (described): it then jumps to its sorted place
function releaseOnLeave(table, pinned, render) {
  table.addEventListener("focusout", (e) => {
    const i = e.target.dataset?.i; if (i == null || i === "") return;
    setTimeout(() => {
      const a = document.activeElement, r = pinned(+i);
      if (!r || (table.contains(a) && a.dataset.i === i)) return;   // gone, or still in the row
      if (r.release()) rerenderKeepFocus(table, render);
    }, 0);
  });
}
function eventRows() {
  const w = app.draft.weights, groups = new Map(), defs = useDefaults() ? app.defEvents || [] : [];
  // deleted events, kept with their weight for ↺: desk defaults (by date and currency) and the pair's own
  const dels = new Map(), ownDel = [];
  (w.events || []).forEach((e, i) => {
    if (e.deleted) { if (e.of === "own") ownDel.push({ ...e, i }); else dels.set(`${e.date}|${e.ccy}`, { ...e, i }); return; }
    const pending = evPending.has(e), k = pending ? `new|${i}` : `${e.date}|${e.ccy || ""}`;   // a new event is a row of its own
    if (!groups.has(k)) groups.set(k, { date: e.date, ccy: e.ccy || "", pending, es: [] });
    groups.get(k).es.push({ ...e, i });
  });
  const own = new Set([...groups.values()].map((g) => `${g.date}|${g.ccy}`));
  const whole = new Set([...groups.values()].filter((g) => !g.ccy && !g.pending).map((g) => g.date));
  const rows = defs.filter((d) => !whole.has(d.date) && !own.has(`${d.date}|${d.ccy}`))
    .map((d) => {
      const m = dels.get(`${d.date}|${d.ccy}`);
      return { date: d.date, desc: d.desc, def: d.weight, weight: m ? m.weight ?? d.weight : d.weight, parts: d.parts, ccy: d.ccy,
        kind: m ? "deleted" : "default", mi: m?.i };
    });
  for (const m of ownDel) rows.push({ date: m.date, ccy: m.ccy || "", desc: m.desc || "", def: null, weight: m.weight, kind: "deleted", mi: m.i, own: true });
  const ccyOrder = [app.current.slice(0, 3), app.current.slice(3)];
  for (const g of groups.values()) {
    const ds = g.date ? defs.filter((x) => x.date === g.date && (!g.ccy || x.ccy === g.ccy)) : [];
    const d = ds.length ? { weight: ds.reduce((s, x) => s + x.weight, 0), desc: ds.map((x) => x.desc).join(", "), parts: ds.flatMap((x) => x.parts || []), ccy: ds[0].ccy } : null;
    rows.push({ date: g.date, desc: g.es.map((e) => e.desc).filter(Boolean).join(", "), def: d ? d.weight : null, defDesc: d?.desc, parts: d?.parts,
      weight: g.es.some((e) => e.weight != null && e.weight !== "") ? g.es.reduce((s, e) => s + (Number(e.weight) || 0), 0) : null,
      kind: d ? "override" : "pair", idx: g.es.map((e) => e.i), ccy: g.pending ? g.ccy : g.ccy || d?.ccy || "", ownCcy: g.ccy,
      pending: g.pending });
  }
  // new rows first, then by expiry; on a day the live rows before the deleted ones (they share the day total)
  return rows.sort((a, b) => !!b.pending - !!a.pending || a.date.localeCompare(b.date) ||
    (a.kind === "deleted") - (b.kind === "deleted") || ccyOrder.indexOf(a.ccy) - ccyOrder.indexOf(b.ccy));
}
// events a trader flags (click the name): shaded and bold in the pair it was flagged in, until unflagged or past
const evFlagKey = (r) => `${r.date}|${r.ccy || ""}|${r.desc || r.defDesc || ""}`;
function evFlags() {
  const all = app.prefs.ev_flags;
  return new Set(all && !Array.isArray(all) ? all[app.current] || [] : []);
}
function toggleEvFlag(key) {
  const today = isoToday(), f = evFlags();
  if (f.has(key)) f.delete(key); else f.add(key);
  const all = app.prefs.ev_flags && !Array.isArray(app.prefs.ev_flags) ? app.prefs.ev_flags : {};
  all[app.current] = [...f];
  for (const pr of Object.keys(all)) {          // past flags go, in every pair
    all[pr] = all[pr].filter((k) => k.slice(0, 10) >= today);
    if (!all[pr].length) delete all[pr];
  }
  app.prefs.ev_flags = all;
  savePrefs();
  return f.has(key);
}
function renderEvents() {
  const flags = evFlags();
  const today = isoToday(), all = eventRows(), cmp = !!evCmp();
  const flagOnly = app.prefs.ev_flag_only === true;
  $("#ev-flagonly").checked = flagOnly;
  const rows = all.filter((r) => r.pending || (r.date >= today && (r.kind !== "deleted" || app.evShowDeleted) && (!flagOnly || flags.has(evFlagKey(r)))));
  const past = all.filter((r) => r.date < today && r.kind !== "default" && r.kind !== "deleted").length;
  const nDel = all.filter((r) => r.kind === "deleted" && r.date >= today).length;
  const wd = (d) => /^\d{4}-\d{2}-\d{2}$/.test(d || "") ? new Date(d + "T12:00:00").toLocaleDateString(undefined, { weekday: "short" }) : "";
  const ccys = [app.current.slice(0, 3), app.current.slice(3)];
  // the day's total over both currencies, in one cell spanning the expiry's rows
  const day = {};
  for (const r of rows) if (!r.pending && r.kind !== "deleted") (day[r.date] ||= []).push(r);
  $("#events").innerHTML = `<thead><tr><th class="tn" title="Option expiry the event weighs on">Expiry</th><th class="tn">Day</th><th class="tn" title="Release time (${esc(app.me.calendar_tz || "")})">Release</th><th class="tn">Ccy</th><th class="tn" title="Hover a name for every event on that expiry. Click it to flag it in ${app.current} (shaded and bold until it has passed, also in Test dates); double-click the pair's own to rename">Description</th><th title="Desk default">Default</th><th>Weight</th><th title="All events on this expiry, both currencies: what the day weighs on top of its weekday weight">Day total</th>` +
    `<th title="Interpolated ATM vol to this expiry (draft)">ATM</th>${cmp ? `<th title="ATM now − at the EOD compared with (that day's version, valued on that day: it includes a roll of the term structure)">Δ</th>` : ""}` +
    `<th title="Overnight forward vol: the vol of this expiry day alone, from the expiry before it (draft)">O/N fwd</th>${cmp ? `<th title="O/N fwd now − at the EOD compared with: how the event's own vol moved">Δ</th>` : ""}<th></th></tr></thead><tbody>` +
    (rows.length ? rows.map((r, k) => {
      const i = r.idx ? r.idx[0] : "", extra = r.idx ? r.idx.slice(1).join(",") : "";
      const attrs = r.kind === "default" || r.kind === "deleted" ? `data-date="${r.date}" data-ccy="${r.ccy}" data-desc="${esc(r.desc)}"` : `data-i="${i}" data-extra="${extra}"`;
      // the pair's own rows (new ones, its own events, overrides of a desk default) stay editable until they have passed
      const editable = !!r.idx;
      // plain text in the same yyyy-mm-dd as the other rows (a date picker would show the PC's regional format)
      const date = editable ? `<input class="ev evdate" ${attrs} data-k="date" data-mask="date" value="${r.date}" placeholder="yyyy-mm-dd" maxlength="10" size="10" title="Expiry date, yyyy-mm-dd">` : r.date;
      const breakdown = (r.parts || []).length > 1 ? r.parts.map((x) => `${x.desc}  ${fmt(x.weight, 2)}`).join("\n") + `\n= ${fmt(r.def, 2)}` : "";
      const shown = r.ccy && (r.desc || "").startsWith(r.ccy + " ") ? r.desc.slice(4) : r.desc;
      // the name: click flags it; an editable one (the pair's own or an override) is typed in after a double click
      const fk = evFlagKey(r), flagged = !r.pending && flags.has(fk);
      const editing = r.pending || (r.idx && app.evEditDesc === r.idx[0]);
      const name = r.desc || r.defDesc || "", nameShown = r.ccy && name.startsWith(r.ccy + " ") ? name.slice(4) : name;
      // hover: every event on this expiry (both currencies), with weight and release
      const evTip = (r.kind === "deleted" ? `Deleted for this pair: not in the curve, Fenics or Front Arena. ↺ brings it back with weight ${fmt(r.weight, 2)}\n\n` : "") +
        dayEvents(r.date) + (flagged ? "\n\n⚑ Flagged (click to unflag)" : "");
      const desc = r.kind === "default" || r.kind === "deleted" ? `<span class="ev-name muted" data-flag="${esc(fk)}" title="${esc(evTip)}">${esc(shown)}</span>`
        : editing ? `<input class="ev" ${attrs} data-k="desc" value="${esc(r.desc)}" placeholder="${esc(r.defDesc || "")}">`
        : `<span class="ev-name" data-flag="${esc(fk)}" data-edit="${i}" title="${esc(evTip)}">${esc(nameShown) || '<span class="muted">–</span>'}</span>`;
      const delDef = `<button class="ghost ev-deldef" tabindex="-1" data-date="${r.date}" data-ccy="${r.ccy}" data-idx="${(r.idx || []).join(",")}" data-w="${r.weight}" data-desc="${esc(r.desc)}" title="Delete this desk default for ${app.current}, keeping its weight (Show deleted, ↺ brings it back)">✕</button>`;
      const act = r.kind === "pair" ? `<button class="ghost ev-del" tabindex="-1" data-idx="${r.idx.join(",")}"${r.pending ? "" : ' data-own="1"'} title="${r.pending ? "Remove" : "Delete, keeping its weight (Show deleted, ↺ brings it back)"}">✕</button>`
        : r.kind === "override" ? `<button class="ghost ev-del" tabindex="-1" data-idx="${r.idx.join(",")}" title="Back to the desk default (${fmt(r.def, 2)})">↺</button>${delDef}`
        : r.kind === "deleted" ? `<button class="ghost ev-undel" tabindex="-1" data-mi="${r.mi}" title="Bring it back, weight ${fmt(r.weight, 2)}">↺</button>`
        : delDef;
      const rel = (r.parts || [])[0]?.release || "";
      const relTxt = rel.slice(0, 10) === r.date ? rel.slice(11) : rel ? `${wd(rel.slice(0, 10))} ${rel.slice(8, 10)}. ${rel.slice(11)}` : "";
      const relTitle = (r.parts || []).map((x) => `${x.desc}: released ${x.release}${x.why ? `\n  ${x.why}` : ""}` +
        (x.desk_moved ? `\n  moved by ${x.desk_moved.user || "the desk"} from ${x.desk_moved.date}${x.desk_moved.time ? " " + x.desk_moved.time : ""} (Currency events)` : "")).join("\n");
      const ccy = editable ? `<select class="ev" ${attrs} data-k="ccy">${r.ownCcy ? "" : `<option value="" selected>–</option>`}${ccys.map((c) => `<option${c === r.ownCcy ? " selected" : ""}>${c}</option>`).join("")}</select>` : esc(r.ccy || "");
      const weight = r.kind === "deleted" ? `<td class="muted">${fmt(r.weight, 2)}</td>`
        : `<td><input class="ev num${r.kind === "override" ? " ovr" : ""}" ${attrs} data-k="weight" value="${fmt(r.weight, 2)}"${r.pending ? ' placeholder="weight"' : ""} title="${r.kind === "default" ? "Desk default; type to override for this pair" : r.kind === "override" ? "Overrides the desk default for this pair" : "This pair's own event"}"></td>`;
      return `<tr class="ev-${r.kind}${r.pending ? " newrow" : ""}${flagged ? " ev-flag" : ""}"${r.pending ? ' title="New: type the date, currency, description and weight. Sorted into place once all are filled in and you leave the row"' : ""}><td class="tn">${date}</td><td class="tn">${wd(r.date)}</td><td class="tn small${rel && rel.slice(0, 10) !== r.date ? " moved" : ""}" title="${esc(relTitle)}">${esc(relTxt)}</td><td class="tn">${ccy}</td><td class="tn">${desc}</td>
        <td class="muted"${breakdown ? ` title="${esc(breakdown)}"` : ""}>${r.def == null ? "" : fmt(r.def, 2) + (breakdown ? " Σ" : "")}</td>
        ${weight}
        ${dayTotal(r, k)}<td>${act}</td></tr>`;
    }).join("") : `<tr><td colspan="13" class="muted tn">${flagOnly ? "No flagged upcoming events" : "No upcoming events"}</td></tr>`) + "</tbody>";
  loadEventVols();
  // all events weighing on an expiry, one line each: the desk defaults' parts, the pair's own, overrides
  function dayEvents(date) {
    const lines = [], tag = (c, d) => c && !(d || "").startsWith(c + " ") ? `${c} ${d}` : d;
    let tot = 0;
    for (const x of all.filter((x) => x.date === date && !x.pending && x.kind !== "deleted")) {
      tot += Number(x.weight) || 0;
      const ps = x.parts || [];
      for (const p of ps) lines.push(`${tag(p.ccy || x.ccy, p.desc)}   ${fmt(p.weight, 2)}${p.release ? `   (${p.release.slice(0, 10) === date ? p.release.slice(11) : p.release})` : ""}`);
      if (x.kind === "override") lines.push(`  ${x.ccy || "all"}: ${x.desc ? `"${x.desc}" ` : ""}set to ${fmt(x.weight, 2)} for ${app.current} (default ${fmt(x.def, 2)})`);
      else if (x.kind === "pair") lines.push(`${tag(x.ccy, x.desc || "(no name)")}   ${fmt(x.weight, 2)}   (${app.current} only)`);
    }
    return lines.length ? `${date}:\n${lines.join("\n")}\nDay total ${fmt(tot, 2)}` : date;
  }
  function dayTotal(r, k) {
    if (r.pending || r.kind === "deleted") return `<td class="daytot"></td><td></td><td></td>` + (cmp ? "<td></td><td></td>" : "");
    if (k > 0 && !rows[k - 1].pending && rows[k - 1].date === r.date) return "";
    const rs = day[r.date], tot = rs.reduce((s, x) => s + (Number(x.weight) || 0), 0);
    const title = rs.map((x) => `${x.ccy || ""} ${fmt(Number(x.weight) || 0, 2)}`).join(" + ") + ` = ${fmt(tot, 2)}`;
    const span = `rowspan="${rs.length}" data-vdate="${r.date}"`;
    return `<td class="daytot${rs.length > 1 ? " multi" : ""}" rowspan="${rs.length}" title="${esc(title)}">${fmt(tot, 2)}</td>` +
      `<td class="evvol" ${span} data-v="atm"></td>${cmp ? `<td class="evvol d" ${span} data-v="datm"></td>` : ""}` +
      `<td class="evvol" ${span} data-v="on"></td>${cmp ? `<td class="evvol d" ${span} data-v="don"></td>` : ""}`;
  }
  const nDef = rows.filter((r) => r.kind === "default").length, nOvr = rows.filter((r) => r.kind === "override").length;
  $("#ev-note").innerHTML = (useDefaults() ? `${nDef} from desk defaults, ${nOvr} overridden. ` +
    (nDel ? `${nDel} deleted <button class="ghost" id="ev-showdel">${app.evShowDeleted ? "Hide deleted" : "Show deleted"}</button> ` : "") : "Desk defaults off for this pair. ") +
    (past ? `${past} past event(s) hidden <button class="ghost" id="ev-prune">Remove past</button>` : "");
}
async function loadDefEvents() {
  const pair = app.current;
  try {
    const d = await api(`/api/pairs/${pair}/default-events?cut=${encodeURIComponent(app.draft.cut || "NYC")}`);
    if (pair === app.current) app.defEvents = d;
  } catch { app.defEvents = []; }
  if (app.tab === "weights") renderEvents();
}
// interpolated ATM and overnight forward on each event expiry (draft), filled into the Events table in place,
// with their change since an earlier EOD (personal pref ev_cmp: "" = off, the default, prev, week or date)
let evvSeq = 0, evvTimer = null;
function evCmp() {
  const kind = ["prev", "week", "date"].includes(app.prefs.ev_cmp) ? app.prefs.ev_cmp : "";
  $("#ev-cmp").value = kind;
  $("#ev-cmp-date").hidden = !kind;
  if (kind === "date" && !$("#ev-cmp-date").value && app.prefs.ev_cmp_date) $("#ev-cmp-date").value = app.prefs.ev_cmp_date;
  const day = kind ? eodRefDay(kind, $("#ev-cmp-date")) : null;
  if (!day) { $("#ev-cmp-date").title = "The day whose EOD to compare with"; return null; }
  const p = (n) => String(n).padStart(2, "0");
  return { ref_before: new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).toISOString(),
    ref_day: `${day.getFullYear()}-${p(day.getMonth() + 1)}-${p(day.getDate())}` };
}
function loadEventVols() {
  clearTimeout(evvTimer);
  evvTimer = setTimeout(async () => {
    const pair = app.current, seq = ++evvSeq, today = isoToday();
    const dates = [...new Set([...$$("#events td.evvol[data-v=atm]")].map((c) => c.dataset.vdate))].filter((d) => d > today).slice(0, MAX_TEST_DATES);
    if (!pair || !dates.length) return;
    let rows, res;
    const ref = evCmp();
    try {
      res = await api(`/api/pairs/${pair}/testdates`, { dates, state: app.dirty ? app.draft : null, ...(ref || {}) });
      rows = res.rows;
    } catch { return; }
    if (seq !== evvSeq || pair !== app.current) return;
    const by = Object.fromEntries(rows.map((r) => [r.date, r]));
    const rec = res.ref, eod = ref && `EOD ${new Date(ref.ref_day + "T12:00").toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short" })}` +
      (rec ? ` (v${rec.version}, ${localTime(rec.ts)} by ${rec.user})` : "");
    if (ref) $("#ev-cmp-date").title = rec ? `Compared with the ${eod}. Pick another day to compare with it` : `${pair} was not published before the end of that day`;
    const delta = (c, now, was, what) => {
      const d = now != null && was != null ? now - was : null, on = d != null && Math.abs(d) >= 0.0005;
      c.textContent = d == null ? "" : on ? (d > 0 ? "+" : "") + fmt(d, 3) : "0.000";
      c.classList.toggle("up", on && d > 0); c.classList.toggle("down", on && d < 0);
      c.title = was == null ? `No ${what} at the ${eod || "EOD"}` : `${what}: ${fmt(was, 3)} at the ${eod}, now ${fmt(now, 3)}`;
    };
    for (const c of $$("#events td.evvol")) {
      const r = by[c.dataset.vdate]; if (!r) continue;
      if (c.dataset.v === "atm") { c.textContent = fmt(r.atm, 3); c.title = `ATM to ${r.date}${app.dirty ? ` (draft; published ${fmt(r.published, 3)})` : ""}`; }
      else if (c.dataset.v === "on") { c.textContent = fmt(r.on_fwd, 3); c.title = `Forward vol ${r.on_from} → ${r.date}: the vol of this expiry day alone`; }
      else if (c.dataset.v === "datm") delta(c, r.atm, r.ref_atm, `ATM to ${r.date}`);
      else delta(c, r.on_fwd, r.ref_on_fwd, `O/N fwd to ${r.date}`);
    }
  }, 150);
}
let wcTimer = null;
function weightsCalc(delay = 200) {    // everything on the weights tab that depends on the draft
  clearTimeout(wcTimer);
  wcTimer = setTimeout(() => { if (app.tab !== "weights" || !app.current) return; loadTestDates(); loadEventVols(); renderCurve(); loadDailies(); renderWeightsExport(); }, delay);
}

// ---------------------------------------------------------------- test dates
const MAX_TEST_DATES = 120;    // service.MAX_TEST_DATES
function addTestDateRange() {
  const from = $("#td-from").value, to = $("#td-to").value, today = isoToday();
  if (!from || !to) return;
  const [a, b] = from <= to ? [from, to] : [to, from], out = [];
  const p = (n) => String(n).padStart(2, "0");
  for (const d = new Date(a + "T12:00:00"); ; d.setDate(d.getDate() + 1)) {
    const iso = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    if (iso > b) break;
    if (![0, 6].includes(d.getDay()) && iso > today) out.push(iso);
  }
  const all = [...new Set([...testDates(), ...out])].sort();
  if (all.length > MAX_TEST_DATES) {
    showBanner(`That would make ${all.length} test dates; the limit is ${MAX_TEST_DATES}. Pick a shorter range or clear some dates.`, [["OK", () => hideBanner()]], "error");
    return;
  }
  setTestDates(all);
}
function testDates() { return ((app.prefs.test_dates || {})[app.current] || []).filter((d) => d > isoToday()); }
function setTestDates(list) {
  const ds = [...new Set(list)].sort();
  (app.prefs.test_dates ||= {})[app.current] = ds;
  const q = testQuotes();                       // drop the quotes of removed dates
  for (const d of Object.keys(q)) if (!ds.includes(d)) delete q[d];
  savePrefs(); renderTestDates(); loadTestDates();
}
// external bid/offer per test date (e.g. from a bank's single-dealer platform), saved for you per pair
function testQuotes() { return ((app.prefs.test_quotes ||= {})[app.current] ||= {}); }
function quoteMid(q) {
  const vs = [q?.bid, q?.offer].filter((v) => v != null);
  return vs.length ? vs.reduce((a, b) => a + b, 0) / vs.length : null;
}
let tdSeq = 0;
async function loadTestDates() {
  const dates = testDates(), seq = ++tdSeq;
  if (!dates.length) { app.testRows = []; return renderTestDates(); }
  try {
    const r = await api(`/api/pairs/${app.current}/testdates`, { dates, state: app.dirty ? app.draft : null });
    if (seq === tdSeq) { app.testRows = r.rows; renderTestDates(); }
  } catch (e) { if (seq === tdSeq) { app.testRows = []; renderTestDates(e.message); } }
}
function renderTestDates(err) {
  const rows = (app.testRows || []).filter((r) => testDates().includes(r.date));
  const dirty = app.dirty, qs = testQuotes();
  const flagDays = new Set([...evFlags()].map((k) => k.slice(0, 10)));   // expiries of the events flagged in this pair
  const act = document.activeElement, focus = act?.matches?.("#td-table input.tq") ? [act.dataset.date, act.dataset.k, act.selectionStart, act.value] : null;
  // forward vol between two consecutive quoted rows, comparable with Fwd when both rows are quoted
  const extFwd = rows.map((r, i) => {
    const m = quoteMid(qs[r.date]), p = rows[i - 1], pm = p ? quoteMid(qs[p.date]) : null;
    if (m == null || pm == null || r.days <= p.days) return null;
    const fv = (m * m * r.days - pm * pm * p.days) / (r.days - p.days);
    return fv > 0 ? Math.sqrt(fv) : NaN;
  });
  const nq = rows.filter((r, i) => extFwd[i] != null && !Number.isNaN(extFwd[i])).length;
  $("#td-calib").disabled = !nq;
  $("#td-clear-q").disabled = !Object.keys(qs).length;
  $("#td-floor").checked = app.prefs.td_no_negative !== false;
  $("#td-calib").title = nq ? `Set the event weights so the forward vol between each two consecutive quoted dates matches the external quotes (${nq} interval${nq > 1 ? "s" : ""})`
    : "Type bid/offer on at least two consecutive test dates";
  $("#td-table").innerHTML = `<thead><tr><th class="tn">Expiry</th><th class="tn">Day</th><th title="Calendar days">Days</th><th title="Weighted days from today">W. days</th><th title="Weight of the expiry day itself">Day wt</th>` +
    `<th>${dirty ? "Draft ATM" : "ATM"}</th>${dirty ? "<th>Published</th><th>Δ</th>" : ""}<th title="Forward vol from the row above">Fwd</th>` +
    `<th class="sep" title="External bid (typed)">Ext bid</th><th title="External offer (typed)">Ext offer</th><th title="ATM minus the external mid">vs mid</th>` +
    `<th title="External forward vol from the row above (both rows quoted)">Ext fwd</th><th class="tn">Events</th><th></th></tr></thead><tbody>` +
    (rows.length ? rows.map((r, i) => {
      const q = qs[r.date] || {}, m = quoteMid(q), vm = m != null && r.atm != null ? r.atm - m : null, ef = extFwd[i];
      const ext = `<td class="sep"><input class="tq num" data-date="${r.date}" data-k="bid" value="${q.bid ?? ""}" inputmode="decimal" autocomplete="off"></td>` +
        `<td><input class="tq num" data-date="${r.date}" data-k="offer" value="${q.offer ?? ""}" inputmode="decimal" autocomplete="off"></td>` +
        `<td class="${vm == null ? "muted" : ""}">${vm == null ? "" : (vm > 0 ? "+" : "") + fmt(vm, 2)}</td>` +
        `<td${ef != null && r.fwd != null && Math.abs(ef - r.fwd) >= 0.05 ? ' class="chg"' : ""}>${Number.isNaN(ef) ? '<span class="warn" title="The quotes imply negative forward variance">neg.</span>' : fmt(ef, 3)}</td>`;
      const prev = rows[i - 1], gap = prev && (new Date(r.date + "T12:00:00") - new Date(prev.date + "T12:00:00")) > 1.5 * 864e5;
      let d = r.atm != null && r.published != null ? r.atm - r.published : null;
      if (d != null && Math.abs(d) < 0.0005) d = 0;
      // a gap between date groups: an empty row of its own, so there is a line above and below it
      return `${gap ? `<tr class="td-gap" aria-hidden="true"><td colspan="${dirty ? 15 : 13}"></td></tr>` : ""}<tr class="${r.good_day ? "" : "muted"}${flagDays.has(r.date) ? " ev-flag" : ""}"${r.good_day ? (flagDays.has(r.date) ? ' title="A flagged event weighs on this expiry"' : "") : ' title="Weekend: no expiry"'}><td class="tn">${r.date}${r.pillar ? ` <span class="tag" title="Expiry of the ${r.pillar} mark: quote it to set the shift to the external quotes from your mark">${r.pillar}</span>` : ""}</td><td class="tn">${r.weekday}</td><td>${r.days}</td>
        <td>${fmt(r.weighted_days, 2)}</td><td>${fmt(r.day_weight, 2)}</td><td><b>${fmt(r.atm, 3)}</b></td>
        ${dirty ? `<td>${fmt(r.published, 3)}</td><td class="${d && Math.abs(d) >= 0.0005 ? "chg" : "muted"}">${d == null ? "" : (d > 0 ? "+" : "") + fmt(d, 3)}</td>` : ""}
        <td>${fmt(r.fwd, 3)}</td>${ext}<td class="tn small">${esc(r.events.join(", "))}</td>
        <td><button class="ghost td-del" data-date="${r.date}" title="Remove" tabindex="-1">✕</button></td></tr>`;
    }).join("") : `<tr><td colspan="15" class="muted tn">${esc(err || "Add expiry dates above, e.g. + Event dates for each event and the weekday before and after it")}</td></tr>`) + "</tbody>";
  if (focus) {
    const el = $(`#td-table input.tq[data-date="${focus[0]}"][data-k="${focus[1]}"]`);
    if (el) { el.value = focus[3]; el.focus(); try { el.setSelectionRange(focus[2], focus[2]); } catch {} }
  }
}
function onTestQuote(el) {
  const txt = el.value.trim(), v = Number(txt), qs = testQuotes();
  if (txt !== "" && !(v > 0)) return;
  const q = { ...(qs[el.dataset.date] || {}) };
  if (txt === "") delete q[el.dataset.k]; else q[el.dataset.k] = v;
  if (q.bid == null && q.offer == null) delete qs[el.dataset.date]; else qs[el.dataset.date] = q;
  savePrefs(); renderTestDates();
}
async function calibrateTestQuotes() {
  const qs = testQuotes(), quotes = testDates().filter((d) => qs[d]).map((d) => ({ date: d, ...qs[d] }));
  let r;
  const floor = app.prefs.td_no_negative !== false;
  try { r = await api(`/api/pairs/${app.current}/testdates-calibrate`, { quotes, state: app.draft, floor }); }
  catch (e) { showBanner(`Calibrate to quotes: ${esc(e.message)}`, [["OK", () => hideBanner()]], "error"); return; }
  if (!r.events.length) { showBanner(esc((r.warnings || []).join(" · ") || "Nothing to calibrate"), [["OK", () => hideBanner()]], "error"); return; }
  const w = app.draft.weights, dates = new Set(r.events.map((e) => e.date));
  w.events = (w.events || []).filter((e) => !dates.has(e.date)).concat(r.events.map((e) => ({ ...e })));
  changed(); renderWeights(false);
  // list the weights that moved (a daily fit touches every day)
  const moved = r.intervals.filter((iv) => Math.abs(iv.weight - iv.weight_before) >= 0.05);
  const lines = moved.slice(0, 12).map((iv) => `${iv.date} ${esc(iv.desc)}: ${fmt(iv.weight_before, 2)} → <b>${fmt(iv.weight, 2)}</b>`);
  if (moved.length > 12) lines.push(`… and ${moved.length - 12} more`);
  const sh = (r.anchors || []).map((a) => `${(a.shift > 0 ? "+" : "") + fmt(a.shift, 3)} at ${a.tenor || a.date}`).join(", ");
  const fit = r.fit ? ` ${r.fit.floor ? "Best fit, no negative weights" : "Exact fit"}: within ${fmt(r.fit.max_gap, 3)} vol of every quote (${r.fit.worst}), rms ${fmt(r.fit.rms, 3)}.` : "";
  showBanner(`Event weights set from the external quotes${sh ? ` (our level vs theirs: ${sh})` : ""}.${fit} ${moved.length} weight(s) changed by 0.05 or more. Review and publish.` +
    (lines.length ? `<br>${lines.join("<br>")}` : "") +
    (r.warnings.length ? `<br><span class="warn">${r.warnings.map(esc).join("<br>")}</span>` : ""), [["OK", () => hideBanner()]]);
}
// the expiry of each upcoming event (next 3 months) and the weekday before and after it (holidays count)
function addEventTestDates() {
  const today = isoToday(), lim = new Date(); lim.setMonth(lim.getMonth() + 3);
  const end = lim.toISOString().slice(0, 10);
  const evs = [...new Set(eventRows().filter((r) => r.kind !== "deleted" && r.date > today && r.date <= end && r.weight > 0).map((r) => r.date))];
  if (!evs.length) return;
  const p = (n) => String(n).padStart(2, "0");
  const weekday = (iso, step) => {
    const d = new Date(iso + "T12:00:00");
    do d.setDate(d.getDate() + step); while ([0, 6].includes(d.getDay()));
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  };
  const out = [...testDates()];
  for (const d of evs) out.push(weekday(d, -1), d, weekday(d, 1));
  const all = [...new Set(out.filter((d) => d > today))].sort();
  if (all.length > MAX_TEST_DATES) {
    showBanner(`That would make ${all.length} test dates; the limit is ${MAX_TEST_DATES}. Clear some dates first.`, [["OK", () => hideBanner()]], "error");
    return;
  }
  setTestDates(all);
}

// ---------------------------------------------------------------- desk defaults for recurring events
async function loadDefaults() {
  if (app.dfDirty) return renderDefaults();          // keep the unsaved edits, show them for this pair
  try { app.defaults = await api("/api/event-defaults"); } catch { return; }
  app.dfRows = clone(app.defaults.rows);
  renderDefaults();
}
// hover on Upcoming / Next release: every upcoming release the event matches
function upTip(r) {
  const u = r.upcoming || [];
  if (!u.length) return "";
  const more = (r.matches || 0) - u.length;
  return ` title="${esc(`Upcoming (${r.matches}):\n` + u.join("\n") + (more > 0 ? `\n… and ${more} more` : ""))}"`;
}
function renderDefaults() {
  const d = app.defaults || {}, q = ($("#df-filter").value || "").trim().toLowerCase();
  // this pair's currencies (and events for any currency) unless All currencies is ticked
  const all = app.prefs?.df_all === true || !app.current, ccys = all ? [] : [app.current.slice(0, 3), app.current.slice(3)];
  $("#df-all").checked = all;
  const mine = (r) => all || !r.ccy || r.ccy === "*" || ccys.includes(r.ccy.toUpperCase());
  // new rows on top whatever the filter; the rest by weight, biggest first
  const rows = (app.dfRows || []).map((r, i) => ({ ...r, i, pending: dfPending.has(r) }))
    .filter((r) => r.pending || (mine(r) && (!q || `${r.ccy} ${r.event} ${r.ticker || ""}`.toLowerCase().includes(q))))
    .sort((a, b) => b.pending - a.pending || ((b.weight ?? 0) - (a.weight ?? 0)) || (a.ccy || "").localeCompare(b.ccy || "") ||
      (a.event || "").localeCompare(b.event || "") || a.i - b.i);
  $("#df-table").innerHTML = `<thead><tr><th class="tn">Ccy</th><th class="tn">Event</th><th class="tn">Ticker</th><th title="Sorted by weight, biggest first">Weight ▾</th><th title="Upcoming calendar events this one matches">Upcoming</th><th class="tn">Next release</th><th></th></tr></thead><tbody>` +
    (rows.length ? rows.map((r) => `<tr${r.pending ? ' class="newrow" title="New: type the currency (* for any), event and weight. Sorted into place once they are filled in and you leave the row"' : ""}><td class="tn"><input class="df" data-i="${r.i}" data-k="ccy" value="${esc(r.ccy)}" maxlength="3" size="4" placeholder="${r.pending ? "ccy" : "any"}"></td>
      <td class="tn"><input class="df" data-i="${r.i}" data-k="event" value="${esc(r.event)}" placeholder="e.g. FOMC Rate Decision (Upper Bound)" size="34"></td>
      <td class="tn"><input class="df" data-i="${r.i}" data-k="ticker" value="${esc(r.ticker || "")}" placeholder="optional" size="14"></td>
      <td><input class="df num" data-i="${r.i}" data-k="weight" value="${fmt(r.weight, 2)}"${r.pending ? ' placeholder="weight"' : ""}></td>
      <td${r.matches === 0 ? ' class="warn" title="Not in the calendar: check the name, or import the Bloomberg file"' : upTip(r)}>${r.matches ?? ""}</td><td class="tn muted small"${upTip(r)}>${esc(r.next || "")}</td>
      <td><button class="ghost df-del" tabindex="-1" data-i="${r.i}" title="Remove">✕</button></td></tr>`).join("")
      : `<tr><td colspan="7" class="muted tn">${q ? "No match" : all ? "No relevant events yet" : `No relevant events for ${ccys.join(" or ")} yet`}</td></tr>`) + "</tbody>";
  $("#df-save").disabled = $("#df-revert").disabled = !app.dfDirty;
  const hidden = (app.dfRows || []).filter((r) => !mine(r) && !dfPending.has(r)).length;
  $("#df-meta").textContent = (app.dfDirty ? "Unsaved changes" : d.ts ? `Saved by ${d.user} at ${localTime(d.ts)}` : "") +
    (hidden ? ` · ${ccys.join(" and ")} only (${hidden} other events hidden)` : "");
  const imp = d.imports || {};
  $("#cal-imports").textContent = Object.keys(imp).length ? "Bloomberg: " + Object.entries(imp).map(([c, x]) =>
    `${c} ${localTime(x.ts)} by ${x.user} (${x.events})`).join(" · ") : "No Bloomberg import yet";
}

// ---------------------------------------------------------------- Bloomberg calendar import
async function previewImport(file) {
  const buf = new Uint8Array(await file.arrayBuffer());
  let bin = ""; for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  const payload = { name: file.name, data: btoa(bin) };
  try {
    const p = await api("/api/calendar/preview", payload);
    app.imp = { payload, p, rows: p.events.map((x) => ({ ...x, on: x.relevant, weight: x.weight ?? 0 })) };
    $("#defaults-card").open = true; $("#cal-preview").hidden = false;
    renderImport();
  } catch (e) { showBanner(`Import failed: ${esc(e.message)}`, [], "error"); }
}
function renderImport() {
  const { p, rows } = app.imp, q = $("#cal-p-filter").value.trim().toLowerCase(), only = $("#cal-p-only").checked;
  $("#cal-p-title").textContent = `${p.file}: ${p.ccys.join(", ")}`;
  const on = rows.filter((r) => r.on).length;
  $("#cal-p-sub").textContent = `${p.count} releases ${p.from} → ${p.to}, ${rows.length} different events, ${on} relevant · times in ${p.source_tz}` +
    (p.downloaded ? ` · downloaded ${p.downloaded}` : "");
  const shown = rows.map((r, i) => ({ ...r, i })).filter((r) => (!only || r.on) && (!q || `${r.name} ${r.ticker}`.toLowerCase().includes(q)));
  $("#cal-p-table").innerHTML = `<thead><tr><th></th><th class="tn">Event</th><th class="tn">Ticker</th><th title="Bloomberg relevance">Rel.</th><th>Count</th><th class="tn">Next</th><th class="tn">Times</th><th>Weight</th></tr></thead><tbody>` +
    shown.map((r) => `<tr class="${r.on ? "" : "muted"}"><td><input type="checkbox" class="ip" data-i="${r.i}" data-k="on"${r.on ? " checked" : ""}></td>
      <td class="tn">${esc(r.name)}</td><td class="tn small">${esc(r.ticker)}</td><td>${r.relevance ?? ""}</td><td>${r.count}</td>
      <td class="tn small">${esc(r.next || "")}</td><td class="tn small">${esc(r.times.join(" "))}</td>
      <td><input class="ip num" data-i="${r.i}" data-k="weight" value="${fmt(r.weight, 2)}"${r.on ? "" : " disabled"}></td></tr>`).join("") + "</tbody>";
  const notes = [];
  if (p.missing.length) notes.push(`On the list but not in this file (kept): ${p.missing.map((r) => r.event).join(", ")}.`);
  if (p.skipped) notes.push(`${p.skipped} release(s) without a fixed day yet are left out (e.g. ${p.skipped_list.slice(0, 2).map((x) => x.event).join(", ")}).`);
  if (Object.keys(p.assumed).length) notes.push(`Country codes ${Object.keys(p.assumed).join(", ")} counted as ${[...new Set(Object.values(p.assumed))].join(", ")}.`);
  notes.push("Ticked events become the list of relevant events for these currencies, with these weights. The whole file is kept, so ticking another event later needs no new import.");
  $("#cal-p-note").textContent = notes.join(" ");
}
async function saveImport() {
  if (app.dfDirty && !window.confirm("Your unsaved changes to the relevant events list will be replaced. Continue?")) return;
  const { payload, rows } = app.imp;
  try {
    app.defaults = await api("/api/calendar/import", { ...payload, expected_version: app.defaults?.version ?? null,
      selection: rows.filter((r) => r.on).map((r) => ({ ccy: r.ccy, name: r.name, ticker: r.ticker, weight: r.weight })) });
    app.dfRows = clone(app.defaults.rows); app.dfDirty = false; app.imp = null;
    $("#cal-preview").hidden = true; renderDefaults();
    if (app.current) { await loadDefEvents(); weightsCalc(0); }
    showBanner("Bloomberg calendar imported. Every pair now uses it.", [["OK", () => hideBanner()]]);
  } catch (e) {
    showBanner(e.status === 409 ? `${esc(e.message)}. Nothing was imported; load the list again and retry.` : `Import failed: ${esc(e.message)}`, [], "error");
  }
}

// ---------------------------------------------------------------- currency events (moved for every pair)
// Every upcoming relevant event of one of the pair's currencies, one line per release. A new date or time is
// staged here and saved for the whole desk: every pair in that currency then has the event on its new expiry.
const ceKey = (r) => `${r.ccy}|${r.desc}|${r.orig_date}`;
app.ceEdits = new Map();          // ceKey -> {row, date, time, undo}
function ceCcy() {
  const ccys = [app.current.slice(0, 3), app.current.slice(3)];
  if (!ccys.includes(app.ceCcy)) app.ceCcy = ccys[0];
  return app.ceCcy;
}
async function loadCcyEvents() {
  if (!app.current) return;
  const pair = app.current, ccy = ceCcy();
  try {
    const d = await api(`/api/event-moves?ccy=${ccy}&pair=${pair}`);
    if (pair === app.current && ccy === ceCcy()) app.ce = d;
  } catch { app.ce = null; }
  renderCcyEvents();
}
function renderCcyEvents() {
  const ccy = app.current ? ceCcy() : "", d = app.ce && app.ce.ccy === ccy ? app.ce : { rows: [], stale: [] };
  $("#ce-ccy").innerHTML = app.current ? [app.current.slice(0, 3), app.current.slice(3)]
    .map((c) => `<option${c === ccy ? " selected" : ""}>${c}</option>`).join("") : "";
  const movedOnly = app.prefs.ce_moved_only === true;
  $("#ce-movedonly").checked = movedOnly;
  const wd = (x) => /^\d{4}-\d{2}-\d{2}$/.test(x || "") ? new Date(x + "T12:00:00").toLocaleDateString(undefined, { weekday: "short" }) : "";
  const rows = d.rows.filter((r) => !movedOnly || r.moved || app.ceEdits.has(ceKey(r)));
  const head = `<thead><tr><th class="tn" title="Release date (calendar_tz); type a new one to move the event for every ${ccy} pair">Date</th><th class="tn">Day</th>` +
    `<th class="tn" title="Release time (${esc(d.tz || app.me.calendar_tz || "")}, 24-hour); empty: no time, weighs on its own date">Time</th><th class="tn">Event</th>` +
    `<th title="Desk default weight">Weight</th><th class="tn" title="The option expiry it weighs on in ${app.current} (its expiry cut)">Expiry ${app.current}</th>` +
    `<th class="tn" title="Where the calendar has it, when the desk moved it">Moved from</th><th></th></tr></thead><tbody>`;
  const body = rows.map((r) => {
    const k = ceKey(r), e = app.ceEdits.get(k), date = e?.undo ? r.orig_date : e?.date ?? r.date, time = e?.undo ? r.orig_time : e?.time ?? r.time;
    const chg = (f, v) => e && v !== r[f] ? " ovr" : "";
    const from = r.moved ? `${r.moved.date}${r.moved.time ? " " + r.moved.time : ""}` : "";
    const fromTitle = r.moved ? `Moved by ${r.moved.user || "?"}${r.moved.ts ? " at " + localTime(r.moved.ts) : ""}; the calendar has it on ${from}` : "";
    const act = e ? `<button class="ghost ce-drop" tabindex="-1" data-k="${esc(k)}" title="Forget this unsaved change">✕</button>`
      : r.moved ? `<button class="ghost ce-undo" tabindex="-1" data-k="${esc(k)}" title="Back to where the calendar has it (${esc(from)}), for every ${ccy} pair (on Save)">↺</button>` : "";
    const src = r.source === "manual" ? "manual event (calendar/events.csv)" : r.ticker ? `Bloomberg ${r.ticker}` : "Bloomberg";
    return `<tr class="${r.moved ? "ce-moved" : ""}${e ? " ce-dirty" : ""}"><td class="tn"><input class="ce${chg("date", date)}" data-k="${esc(k)}" data-f="date" data-mask="date" value="${esc(date)}" maxlength="10" size="10" placeholder="yyyy-mm-dd"></td>` +
      `<td class="tn">${wd(date)}</td><td class="tn"><input class="ce${chg("time", time)}" data-k="${esc(k)}" data-f="time" data-mask="time" value="${esc(time)}" maxlength="5" size="5" placeholder="hh:mm"></td>` +
      `<td class="tn" title="${esc(src)}">${esc(r.desc)}</td><td>${fmt(r.weight, 2)}</td>` +
      `<td class="tn${r.expiry !== r.date ? " moved" : ""}">${e ? '<span class="muted">on Save</span>' : `${esc(r.expiry)} ${wd(r.expiry)}`}</td>` +
      `<td class="tn small" title="${esc(fromTitle)}">${esc(from)}${r.moved ? ` <span class="muted">${esc(r.moved.user || "")}</span>` : ""}</td><td>${act}</td></tr>`;
  });
  // moves whose event the calendar no longer has on that date (e.g. a new Bloomberg import already moved it)
  const stale = (d.stale || []).map((m) => {
    const k = `${m.ccy}|${m.desc}|${m.date}`, gone = app.ceEdits.get(k)?.undo;
    return `<tr class="muted${gone ? " ce-dirty" : ""}"><td class="tn">${esc(m.new_date)}</td><td class="tn">${wd(m.new_date)}</td><td class="tn">${esc(m.new_time || "")}</td>` +
      `<td class="tn" colspan="3" title="The calendar no longer has ${esc(m.desc)} on ${esc(m.date)}, so this move does nothing (the calendar may have it on its new date already)">${esc(m.desc)}: not in the calendar on ${esc(m.date)} any more</td>` +
      `<td class="tn small">${esc(m.date)}</td><td>${gone ? "" : `<button class="ghost ce-forget" tabindex="-1" data-k="${esc(k)}" title="Remove this move (on Save)">✕</button>`}</td></tr>`;
  });
  $("#ce-table").innerHTML = head + ([...body, ...stale].join("") ||
    `<tr><td colspan="8" class="muted tn">${movedOnly ? `No ${ccy} events moved` : `No upcoming relevant ${ccy} events`}</td></tr>`) + "</tbody>";
  const n = app.ceEdits.size;
  $("#ce-save").disabled = $("#ce-revert").disabled = !n;
  $("#ce-save").textContent = n ? `Save ${n} move${n > 1 ? "s" : ""}` : "Save moves";
  const nm = d.rows.filter((r) => r.moved).length;
  $("#ce-note").textContent = (n ? `Unsaved: ${[...app.ceEdits.values()].map((x) => x.row.desc).join(", ")}. ` : "") +
    (nm ? `${nm} ${ccy} event(s) moved by the desk. ` : "") +
    `Shared by the desk: saving moves the event in every ${ccy} pair, and a pair's own weight on the expiry it leaves goes with it. Times in ${d.tz || app.me.calendar_tz || ""}.`;
}
function onCcyEventChange(el) {
  const k = el.dataset.k, r = (app.ce?.rows || []).find((x) => ceKey(x) === k); if (!r) return;
  let v = el.value.trim();
  if (el.dataset.f === "date") {
    const dt = new Date(v + "T12:00:00");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || isNaN(dt) || dt.toISOString().slice(0, 10) !== v) {
      el.classList.add("bad"); el.title = "Not a date: yyyy-mm-dd, e.g. 2027-04-11"; return;
    }
  } else {
    if (/^\d{1,2}$/.test(v)) v = `${v.padStart(2, "0")}:00`;
    if (v && !/^([01]\d|2[0-3]):[0-5]\d$/.test(v)) { el.classList.add("bad"); el.title = "Not a time: hh:mm, 24-hour, e.g. 20:00"; return; }
  }
  const e = app.ceEdits.get(k) || { row: r };
  delete e.undo;
  e[el.dataset.f] = v;
  if ((e.date ?? r.date) === r.date && (e.time ?? r.time) === r.time) app.ceEdits.delete(k); else app.ceEdits.set(k, e);
  rerenderKeepFocus($("#ce-table"), renderCcyEvents);
}
async function saveCcyEvents() {
  const edits = [...app.ceEdits.values()];
  if (!edits.length) return;
  const changes = edits.map((e) => {
    const r = e.row;
    if (e.undo) return { ccy: r.ccy, desc: r.desc, date: r.orig_date ?? r.date, new_date: "" };
    return { ccy: r.ccy, desc: r.desc, date: r.orig_date, time: r.orig_time, new_date: e.date ?? r.date, new_time: e.time ?? r.time };
  });
  const what = edits.map((e) => e.undo ? `${e.row.ccy} ${e.row.desc}: back to ${e.row.orig_date ?? e.row.date}`
    : `${e.row.ccy} ${e.row.desc}: ${e.row.date} ${e.row.time || ""} → ${e.date ?? e.row.date} ${e.time ?? e.row.time ?? ""}`.replace(/ +/g, " ")).join("\n");
  if (!window.confirm(`Move for every pair in ${[...new Set(edits.map((e) => e.row.ccy))].join(", ")}?\n\n${what}`)) return;
  try {
    const res = await api("/api/event-moves", { changes });
    app.ceEdits.clear();
    const lines = Object.entries(res.pairs || {}).map(([p, ns]) => `<b>${esc(p)}</b>: ${ns.map(esc).join("; ")}`);
    showBanner(`Saved: every pair has the new date.${lines.length ? "<br>" + lines.join("<br>") : ""}`, [["OK", () => hideBanner()]]);
  } catch (e) { showBanner(`Not saved: ${esc(e.message)}`, [], "error"); }
  await loadCcyEvents();
  await loadDefEvents(); weightsCalc(0);
}

// ---------------------------------------------------------------- send weights (Fenics XML poster, Front Arena files)
async function loadWeightsExport() {
  const pair = app.current;
  try { const x = await api(`/api/pairs/${pair}/weights-export`); if (pair === app.current) { app.wx = x; renderWeightsExport(); } } catch {}
}
function renderWeightsExport() {
  const x = app.wx; if (!x) return;
  const l = x.last;
  $("#wx-state").innerHTML = (l ? `Last sent v${l.version} by ${esc(l.user)} at ${localTime(l.ts)}${l.ok ? "" : ` <span class="warn">(${esc(l.error || "failed")})</span>`}` : "Not sent from VolMarker yet") +
    (x.changed ? ` · <b class="warn">weights changed since</b>` : " · up to date") +
    (x.copies?.length ? ` · also sent as ${x.copies.join(", ")}` : "");
  if (!$("#wx-user").value) $("#wx-user").value = fenicsUserDefault();
  wxButton();
  $("#wx-table").innerHTML = `<thead><tr><th class="tn">Expiry</th><th class="tn">Ccy</th><th class="tn">Type</th><th class="tn">Event</th><th>Weight</th><th>Sent value</th></tr></thead><tbody>` +
    `<tr><td class="tn" colspan="4">Weekdays Mon–Sun · holiday ${app.current.slice(0, 3)} / ${app.current.slice(3)}</td><td colspan="2">${x.weekdays.map((v) => fmt(v, 2)).join(" ")} · ${fmt(x.holiday1, 2)} / ${fmt(x.holiday2, 2)}</td></tr>` +
    x.fenics.map((e) => `<tr><td class="tn">${e.date}</td><td class="tn">${e.ccy}</td><td class="tn">${e.type}</td><td class="tn">${esc(e.name)}</td><td>${fmt(e.weight, 3)}</td><td>${fmt(e.value, 4)}</td></tr>`).join("") + "</tbody>";
}
// with unpublished edits the button publishes them first, then sends the version just published
const wxPublishes = () => !!app.dirty && !$("#publish").disabled;
function wxButton() {
  const b = $("#wx-send"); if (!b || b.dataset.busy) return;
  const pub = wxPublishes();
  b.disabled = false;
  b.textContent = pub ? "Publish & send to Fenics & Front Arena" : "Send to Fenics & Front Arena";
  b.title = (pub ? "Publishes your edits, then sends the new version. " : "") +
    (app.wx?.url ? `POST to ${app.wx.url}` : "No Fenics server set in config.json");
}
async function sendWeights() {
  const username = $("#wx-user").value.trim(), password = $("#wx-pass").value;
  if (!password && !app.fenics?.logged_in) { $("#wx-msg").textContent = "User and password needed (or log in to Fenics)"; return; }
  if (!username && password) { $("#wx-msg").textContent = "User needed"; return; }
  const b = $("#wx-send");
  if (wxPublishes()) {
    $("#wx-msg").textContent = "Publishing…"; $("#wx-msg").className = "muted";
    b.disabled = true; b.dataset.busy = "1";
    const ok = await publish();
    delete b.dataset.busy;
    if (!ok) { $("#wx-msg").textContent = "Not sent: the publish did not go through"; $("#wx-msg").className = "warn"; wxButton(); return; }
  }
  b.disabled = true; b.dataset.busy = "1"; $("#wx-msg").textContent = "Sending…"; $("#wx-msg").className = "muted";
  try {
    const r = await api(`/api/pairs/${app.current}/weights-export`, { username, password });
    $("#wx-msg").textContent = r.ok ? "Sent: Fenics accepted, Front Arena files written" : `Front Arena files written; Fenics: ${r.error}`;
    $("#wx-msg").className = r.ok ? "ok" : "warn";
    if (r.ok && password) rememberFenicsUser(username);
    if (!r.ok && r.response) $("#wx-msg").title = r.response;
  } catch (e) { $("#wx-msg").textContent = `Failed: ${e.message}`; $("#wx-msg").className = "warn"; }
  $("#wx-pass").value = "";
  delete b.dataset.busy;
  loadWeightsExport();
}

const dfComplete = (r) => !!(r.event || "").trim() && !!(r.ccy || "").trim() && r.weight != null;
async function saveDefaults() {
  const open = (app.dfRows || []).filter((r) => dfPending.has(r) && !dfComplete(r));
  if (open.length) {
    showBanner("A new relevant event needs a currency (* for any), an event name and a weight. Fill them in or remove the row.", [["OK", () => hideBanner()]], "error");
    return;
  }
  try {
    app.defaults = await api("/api/event-defaults", { rows: app.dfRows, expected_version: app.defaults?.version ?? null });
    app.dfRows = clone(app.defaults.rows); app.dfDirty = false;
    renderDefaults(); await loadDefEvents(); weightsCalc(0);
  } catch (e) {
    if (e.status === 409) showBanner(`${esc(e.message)}. Nothing was saved.`, [
      ["Load theirs (discard mine)", () => { app.dfDirty = false; hideBanner(); loadDefaults(); }],
      ["Keep editing mine", () => { app.defaults = e.data.latest; hideBanner(); }]]);
    else showBanner(`Saving the defaults failed: ${esc(e.message)}`, [], "error");
  }
}
function wireWeights() {
  // Esc in a field on this tab: back to the value it had when you came into it (as in the vol grid).
  // Fields that apply as you type (day weights, test quotes) get an input event so the draft follows.
  const panel = $('[data-panel="weights"]'), onEntry = new WeakMap();
  const isField = (el) => el.matches?.("input") && (el.type === "text" || !el.getAttribute("type"));
  panel.addEventListener("focusin", (e) => { if (isField(e.target)) onEntry.set(e.target, e.target.value); });
  panel.addEventListener("keydown", (e) => {
    const el = e.target;
    if (e.key !== "Escape" || !isField(el) || !onEntry.has(el)) return;
    e.preventDefault();
    if (el.value !== onEntry.get(el)) {
      el.value = onEntry.get(el);
      el.classList.remove("bad");
      el.dispatchEvent(new Event("input", { bubbles: true }));
    }
    el.select();                         // all selected, ready to type over
  });
  $("#factors").addEventListener("input", (e) => {
    const v = Number(e.target.value); if (!Number.isFinite(v)) return;
    if (e.target.dataset.wd !== undefined) app.draft.weights.weekdays[+e.target.dataset.wd] = v;
    else app.draft.weights[e.target.dataset.k] = v;
    changed();
  });
  $("#ev-flagonly").onchange = (e) => { app.prefs.ev_flag_only = e.target.checked; savePrefs(); renderEvents(); };
  $("#ev-usedef").onchange = (e) => { app.draft.weights.use_defaults = e.target.checked; changed(); renderEvents(); };
  $("#events").addEventListener("change", (e) => {
    const el = e.target; if (!el.matches(".ev")) return;
    const evs = (app.draft.weights.events ||= []), k = el.dataset.k;
    let val = el.value;
    if (k === "weight") {
      const t = el.value.trim(); val = t === "" ? null : Number(t);
      if (val !== null && !Number.isFinite(val)) { el.classList.add("bad"); el.title = "Not a number"; return; }
      if (val === null && el.dataset.date) return;          // a desk default left empty: unchanged
    }
    if (k === "date") {
      val = val.trim();
      const d = new Date(val + "T12:00:00");
      if (!/^\d{4}-\d{2}-\d{2}$/.test(val) || isNaN(d) || d.toISOString().slice(0, 10) !== val) {
        el.classList.add("bad"); el.title = "Not a date: use yyyy-mm-dd, e.g. 2026-11-04"; return;
      }
    }
    if (el.dataset.date) {                 // a desk default: typing creates this pair's override
      const def = (app.defEvents || []).find((x) => x.date === el.dataset.date && x.ccy === el.dataset.ccy);
      evs.push({ date: el.dataset.date, desc: k === "desc" ? val : el.dataset.desc, weight: k === "weight" ? val : def?.weight ?? 0, ccy: el.dataset.ccy });
    } else {
      evs[+el.dataset.i][k] = val;
      if ((k === "date" || k === "ccy") && el.dataset.extra)     // several events on one row: they move together
        el.dataset.extra.split(",").forEach((j) => { evs[+j][k] = val; });
      if (k === "weight" && el.dataset.extra)     // several events on one date: keep one carrying the total
        el.dataset.extra.split(",").map(Number).sort((a, b) => b - a).forEach((j) => evs.splice(j, 1));
    }
    changed(); rerenderKeepFocus($("#events"), renderEvents);
  });
  $("#events").addEventListener("click", (e) => {
    const n = e.target.closest(".ev-name");
    if (n) {          // in place: a double click still lands
      n.closest("tr").classList.toggle("ev-flag", toggleEvFlag(n.dataset.flag));
      if (app.prefs.ev_flag_only === true) setTimeout(renderEvents, 300);   // an unflagged row leaves the list
      renderTestDates();
      return;
    }
    const b = e.target, evs = (app.draft.weights.events ||= []);
    if (!b.matches(".ev-del, .ev-deldef, .ev-undel")) return;
    if (b.matches(".ev-undel")) {          // back with the weight it had: the pair's own event, or a desk default (overridden if it was)
      const m = evs.splice(+b.dataset.mi, 1)[0];
      const def = (app.defEvents || []).find((x) => x.date === m.date && x.ccy === m.ccy);
      if (m.of === "own" || (m.weight != null && (!def || Math.abs(m.weight - def.weight) > 1e-9)))
        evs.push({ date: m.date, ccy: m.ccy, desc: m.desc || "", weight: m.weight });
    } else {
      const idx = (b.dataset.idx || "").split(",").filter(Boolean).map(Number), gone = idx.map((j) => evs[j]);
      idx.sort((a, c) => c - a).forEach((j) => evs.splice(j, 1));
      if (b.matches(".ev-deldef")) evs.push({ date: b.dataset.date, ccy: b.dataset.ccy, desc: b.dataset.desc, weight: Number(b.dataset.w), deleted: true, of: "default" });
      else if (b.dataset.own) evs.push({ date: gone[0].date, ccy: gone[0].ccy, desc: gone.map((e) => e.desc).filter(Boolean).join(", "),
        weight: gone.reduce((t, e) => t + (Number(e.weight) || 0), 0), deleted: true, of: "own" });
    }
    changed(); renderEvents();
  });
  $("#events").addEventListener("dblclick", (e) => {
    const n = e.target.closest(".ev-name[data-edit]"); if (!n) return;
    app.evEditDesc = +n.dataset.edit; renderEvents();
    const el = $(`#events input[data-k=desc][data-i="${n.dataset.edit}"]`);
    if (el) { el.focus(); el.select(); }
  });
  $("#events").addEventListener("focusout", (e) => {       // done editing a name: back to text
    if (app.evEditDesc == null || !e.target.matches("input[data-k=desc]")) return;
    setTimeout(() => {
      if (document.activeElement?.matches?.("#events input[data-k=desc]")) return;
      app.evEditDesc = null; renderEvents();
    }, 0);
  });
  $("#ev-note").addEventListener("click", (e) => {
    if (e.target.id === "ev-showdel") { app.evShowDeleted = !app.evShowDeleted; renderEvents(); return; }
    if (e.target.id !== "ev-prune") return;
    const today = isoToday();
    app.draft.weights.events = (app.draft.weights.events || []).filter((x) => x.date >= today);
    changed(); renderEvents();
  });
  // back to the calendar events with the desk default weights: the pair's own (manual, calibrated, deleted) events go
  $("#ev-reset").onclick = () => {
    const w = app.draft.weights, n = (w.events || []).length;
    if (!n && useDefaults()) { showBanner("The events are already the calendar's with the desk default weights.", [["OK", () => hideBanner()]]); return; }
    if (n && !window.confirm(`Reset the events of ${app.current} to the calendar with the desk default weights? ` +
      `This removes the pair's ${n} own or calibrated event(s) from the draft. Discard undoes it until you publish.`)) return;
    w.events = []; w.use_defaults = true;
    $("#ev-usedef").checked = true;
    changed(); renderEvents();
  };
  // a new event starts empty, on top: date, currency, description and weight all typed (nothing to forget to change)
  $("#ev-add").onclick = () => {
    const ev = { date: "", desc: "", weight: null, ccy: "" };
    (app.draft.weights.events ||= []).push(ev); evPending.add(ev);
    changed(); renderEvents();
    $("#events tbody tr.newrow input[data-k=date]")?.focus();
  };
  releaseOnLeave($("#events"), (i) => {
    const ev = app.draft.weights.events?.[i];
    const done = () => !!(ev.desc || "").trim() && /^\d{4}-\d{2}-\d{2}$/.test(ev.date || "") && !!ev.ccy && ev.weight != null && ev.weight !== "";
    return ev && evPending.has(ev) && { release: () => done() && evPending.delete(ev) };
  }, renderEvents);
  // keyboard: ↑ ↓ to the same field in the row above / below, ← → to the previous / next field (from a text field
  // when the caret is at its edge or all is selected), Enter accepts and goes to the weight on the row below
  // (on a new row: to its next field first, so date → currency → description → weight)
  $("#events").addEventListener("keydown", (e) => {
    const el = e.target; if (!el.matches("input.ev, select.ev") || e.altKey || e.ctrlKey || e.metaKey) return;
    const rows = [...$$("#events tbody tr")], tr = el.closest("tr"), r = rows.indexOf(tr);
    const fields = (row) => row ? [...row.querySelectorAll("input.ev, select.ev")] : [];
    const own = fields(tr), c = own.indexOf(el);
    const vertical = (dir, k) => {      // the nearest row above / below that has field k
      for (let j = r + dir; j >= 0 && j < rows.length; j += dir) {
        const x = rows[j].querySelector(`[data-k="${k}"]`);
        if (x) return x;
      }
      return null;
    };
    const isText = el.tagName === "INPUT", len = isText ? el.value.length : 0;
    const all = isText && el.selectionStart === 0 && el.selectionEnd === len;
    let to = null;
    if (e.key === "ArrowUp" || e.key === "ArrowDown") to = vertical(e.key === "ArrowUp" ? -1 : 1, el.dataset.k);
    else if (e.key === "ArrowLeft" && (!isText || all || (el.selectionStart === 0 && el.selectionEnd === 0))) to = own[c - 1];
    else if (e.key === "ArrowRight" && (!isText || all || (el.selectionStart === len && el.selectionEnd === len))) to = own[c + 1];
    else if (e.key === "Enter") {
      to = tr.classList.contains("newrow") && el.dataset.k !== "weight" ? own[c + 1] : vertical(1, "weight");
      if (!to) { e.preventDefault(); el.blur(); el.focus(); el.select?.(); return; }      // last row: accept, stay
    } else return;
    if (!to) { if (e.key.startsWith("Arrow") && !isText) e.preventDefault(); return; }
    e.preventDefault();
    to.focus(); to.select?.();          // leaving the field accepts it (change), the table keeps the focus here
  });
  // currency events
  $("#ce-ccy").onchange = (e) => { app.ceCcy = e.target.value; loadCcyEvents(); };
  $("#ce-movedonly").onchange = (e) => { app.prefs.ce_moved_only = e.target.checked; savePrefs(); renderCcyEvents(); };
  $("#ce-table").addEventListener("change", (e) => { if (e.target.matches("input.ce")) onCcyEventChange(e.target); });
  $("#ce-table").addEventListener("keydown", (e) => {        // Enter accepts and goes to the same field below
    if (e.key !== "Enter" || !e.target.matches("input.ce")) return;
    e.preventDefault();
    const f = e.target.dataset.f, next = e.target.closest("tr").nextElementSibling?.querySelector(`input.ce[data-f="${f}"]`);
    if (next) { next.focus(); next.select(); } else { e.target.blur(); e.target.focus(); e.target.select(); }
  });
  $("#ce-table").addEventListener("click", (e) => {
    const b = e.target, k = b.dataset?.k; if (!k) return;
    if (b.matches(".ce-drop")) app.ceEdits.delete(k);
    else if (b.matches(".ce-undo")) app.ceEdits.set(k, { row: app.ce.rows.find((x) => ceKey(x) === k), undo: true });
    else if (b.matches(".ce-forget")) {
      const m = app.ce.stale.find((x) => `${x.ccy}|${x.desc}|${x.date}` === k);
      app.ceEdits.set(k, { row: { ccy: m.ccy, desc: m.desc, orig_date: m.date }, undo: true });
    } else return;
    renderCcyEvents();
  });
  $("#ce-save").onclick = saveCcyEvents;
  $("#ce-revert").onclick = () => { app.ceEdits.clear(); renderCcyEvents(); };
  // test dates
  $("#td-add").onclick = () => { const v = $("#td-date").value; if (v && v > isoToday()) setTestDates([...testDates(), v]); };
  $("#td-date").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#td-add").click(); });
  $("#td-events").onclick = addEventTestDates;
  $("#td-clear").onclick = () => setTestDates([]);
  $("#ev-cmp").onchange = (e) => { app.prefs.ev_cmp = e.target.value; savePrefs(); renderEvents(); };
  $("#ev-cmp-date").onchange = (e) => {
    if (!e.target.value) return;
    app.prefs.ev_cmp = "date"; app.prefs.ev_cmp_date = e.target.value; savePrefs(); renderEvents();
  };
  $("#td-clear-q").onclick = () => {       // new quotes a few days later on the same dates
    if (!Object.keys(testQuotes()).length) return;
    app.prefs.test_quotes[app.current] = {};
    savePrefs(); renderTestDates();
  };
  $("#td-range").onclick = addTestDateRange;
  $("#td-from").addEventListener("change", () => { if (!$("#td-to").value || $("#td-to").value < $("#td-from").value) $("#td-to").value = $("#td-from").value; });
  $("#td-calib").onclick = calibrateTestQuotes;
  $("#td-floor").addEventListener("change", (e) => { app.prefs.td_no_negative = e.target.checked; savePrefs(); });
  $("#td-table").addEventListener("input", (e) => { if (e.target.matches("input.tq")) onTestQuote(e.target); });
  // bid, Tab, offer, Enter: on to the next date's bid
  $("#td-table").addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !e.target.matches("input.tq")) return;
    e.preventDefault();
    let tr = e.target.closest("tr").nextElementSibling;
    while (tr?.classList.contains("td-gap")) tr = tr.nextElementSibling;     // over the gap between date groups
    tr?.querySelector("input.tq[data-k=bid]")?.select();
  });
  $("#td-table").addEventListener("click", (e) => {
    if (e.target.matches(".td-del")) setTestDates(testDates().filter((d) => d !== e.target.dataset.date));
  });
  // desk defaults
  $("#defaults-card").addEventListener("toggle", () => { if ($("#defaults-card").open) loadDefaults(); });
  $("#df-table").addEventListener("change", (e) => {
    const el = e.target; if (!el.matches(".df")) return;
    const r = app.dfRows[+el.dataset.i], k = el.dataset.k;
    if (k === "weight") {
      const t = el.value.trim(), v = t === "" ? null : Number(t);
      if (v !== null && !Number.isFinite(v)) { el.classList.add("bad"); el.title = "Not a number"; return; }
      r[k] = v;
    } else r[k] = k === "ccy" ? el.value.trim().toUpperCase() : el.value.trim();
    delete r.matches; delete r.next;
    app.dfDirty = true; rerenderKeepFocus($("#df-table"), renderDefaults);
  });
  $("#df-table").addEventListener("click", (e) => {
    if (!e.target.matches(".df-del")) return;
    app.dfRows.splice(+e.target.dataset.i, 1); app.dfDirty = true; renderDefaults();
  });
  // a new desk default starts empty, on top: currency, event and weight all typed
  $("#df-add").onclick = () => {
    const r = { ccy: "", event: "", ticker: "", weight: null };
    (app.dfRows ||= []).push(r); dfPending.add(r); app.dfDirty = true; renderDefaults();
    $("#df-table tbody tr.newrow input[data-k=ccy]")?.focus();
  };
  releaseOnLeave($("#df-table"), (i) => {
    const r = app.dfRows?.[i];
    return r && dfPending.has(r) && { release: () => dfComplete(r) && dfPending.delete(r) };
  }, renderDefaults);
  $("#df-filter").addEventListener("input", renderDefaults);
  $("#df-all").addEventListener("change", (e) => { app.prefs.df_all = e.target.checked; savePrefs(); renderDefaults(); });
  // Bloomberg import
  $("#cal-file").onchange = (e) => { const f = e.target.files[0]; e.target.value = ""; if (f) previewImport(f); };
  $("#cal-p-filter").addEventListener("input", renderImport);
  $("#cal-p-only").onchange = renderImport;
  $("#cal-p-table").addEventListener("change", (e) => {
    const el = e.target; if (!el.matches(".ip")) return;
    const r = app.imp.rows[+el.dataset.i];
    if (el.dataset.k === "on") r.on = el.checked; else r.weight = Number(el.value) || 0;
    renderImport();
  });
  $("#cal-p-save").onclick = saveImport;
  $("#cal-p-cancel").onclick = () => { app.imp = null; $("#cal-preview").hidden = true; };
  // send weights
  $("#wx-send").onclick = sendWeights;
  $("#wx-pass").addEventListener("keydown", (e) => { if (e.key === "Enter") sendWeights(); });
  $("#wx-show").onclick = () => { $("#wx-detail").hidden = !$("#wx-detail").hidden; };
  $("#df-save").onclick = saveDefaults;
  $("#df-revert").onclick = () => { app.dfDirty = false; loadDefaults(); };
}

// ---------------------------------------------------------------- market dailies -> weights
let dlTimer = null;
function loadDailies() {
  clearTimeout(dlTimer);
  dlTimer = setTimeout(async () => {
    if (app.tab !== "weights" || !app.current) return;
    try {
      app.dailies = await api(`/api/pairs/${app.current}/dailies`, { state: app.draft, brand: $("#mkt-brand").value });
    } catch (e) { app.dailies = { rows: [], warnings: [e.message] }; }
    renderDailies();
  }, 150);
}
function renderDailies() {
  const d = app.dailies, rows = (d && d.rows) || [];
  $("#dl-calib").disabled = !(d && d.events !== undefined && rows.length);
  if (!rows.length) {
    $("#dl-note").textContent = d && d.feed && d.feed.state !== "live" ? "Feed not live" : "No daily quotes for this pair";
    $("#dl-chart").innerHTML = ""; $("#dl-table").innerHTML = ""; $("#dl-warn").innerHTML = "";
    return;
  }
  $("#dl-note").textContent = `Forward vol per daily expiry (${d.basis} days): market vs. your current weights`;
  lineChart($("#dl-chart"), {
    n: rows.length, xLabel: (i) => `${rows[i].n}D · ${rows[i].weekday} ${rows[i].date}` + (rows[i].labels.length ? ` · ${rows[i].labels.join(", ")}` : ""),
    xTicks: rows.map((r, i) => [i, `${r.weekday.slice(0, 2)} ${r.date.slice(8)}`]),
    series: [
      { name: "Market fwd", color: "var(--s5)", values: rows.map((r) => r.mkt_fwd), dots: true },
      { name: "Your weights", color: "var(--s1)", values: rows.map((r) => r.model_fwd), dots: true },
    ],
    yLabel: "Forward vol per daily expiry",
  });
  const f2 = (v) => (v == null ? "" : fmt(Math.abs(v) < 0.005 ? 0 : v, 2));
  $("#dl-table").innerHTML = `<thead><tr><th class="tn">Expiry</th><th class="tn">Day</th><th>Mkt ATM</th><th>Your ATM</th><th>Mkt fwd</th><th>Your fwd</th><th>RR25${rrSign("rr25") < 0 ? " P−C" : ""}</th><th>BF25</th><th>Implied event</th><th>Your event</th><th class="tn">Events</th></tr></thead><tbody>` +
    rows.map((r) => {
      const diff = Math.abs(r.implied_event - r.current_event) >= 0.1;
      return `<tr><td class="tn">${r.n}D</td><td class="tn">${r.weekday} ${r.date}</td><td>${f2(r.mkt_atm)}</td><td>${f2(r.model_atm)}</td>
        <td>${f2(r.mkt_fwd)}</td><td>${f2(r.model_fwd)}</td><td>${f2(r.rr25 == null ? null : rrSign("rr25") * r.rr25)}</td><td>${f2(r.bf25)}</td>
        <td${diff ? ' style="color:var(--critical);font-weight:600"' : ""}>${f2(r.implied_event)}</td><td>${f2(r.current_event)}</td>
        <td class="tn">${esc(r.labels.join(", "))}</td></tr>`;
    }).join("") + "</tbody>";
  $("#dl-warn").innerHTML = (d.warnings || []).map((w) => `<li>${esc(w)}</li>`).join("");
}
function calibrateDailies() {
  const d = app.dailies; if (!d || !d.window_end) return;
  const today = new Date().toISOString().slice(0, 10);
  const w = app.draft.weights;
  const kept = (w.events || []).filter((e) => !(e.date > today && e.date <= d.window_end));
  w.events = kept.concat(d.events.map((e) => ({ ...e })));
  changed(); renderWeights(false);
  showBanner(`Event weights up to ${d.window_end} set from the market dailies (${d.events.length} events). Review and publish.`, [["OK", () => hideBanner()]]);
}
let curveSeq = 0;
async function renderCurve() {
  const seq = ++curveSeq;
  let c;
  try { c = await api(`/api/pairs/${app.current}/curve`, { state: app.dirty ? app.draft : null }); } catch { return; }
  if (seq !== curveSeq) return;
  const pts = c.points;
  if (!pts.length) { $("#curve").innerHTML = `<div class="muted" style="padding:20px">No ATM marks</div>`; return; }
  const ticks = [];
  pts.forEach(([d], i) => {
    if (i && d.slice(0, 7) !== pts[i - 1][0].slice(0, 7)) ticks.push([i, new Date(d).toLocaleString(undefined, { month: "short" })]);
  });
  const draft = pts.some((p) => p[2] != null && Math.abs(p[2] - p[1]) > 1e-6);
  const series = draft
    ? [{ name: "Draft", color: "var(--s1)", values: pts.map((p) => p[2]), label: false },
       { name: "Published", color: "var(--muted)", dash: true, values: pts.map((p) => p[1]), label: false }]
    : [{ name: "ATM", color: "var(--s1)", values: pts.map((p) => p[1]), label: false }];
  $("#curve-legend").innerHTML = draft ? series.map((s) => `<span><i class="${s.dash ? "dash" : ""}" style="background:${s.color}"></i>${esc(s.name)}</span>`).join("") : "";
  const evs = c.events.filter((e) => e.weight);
  lineChart($("#curve"), {
    n: pts.length, xLabel: (i) => {
      const d = pts[i][0], ev = evs.filter((e) => e.date === d).map((e) => `${e.desc} ${e.weight > 0 ? "+" : ""}${fmt(e.weight, 2)}`).join(", ");
      return d + (ev ? ` · ${ev}` : "");
    },
    xTicks: ticks, series,
    // label only the biggest days (all events are in the hover text)
    markers: [...evs].sort((a, b) => b.weight - a.weight).slice(0, 10).filter((e) => e.weight >= 0.3)
      .map((e) => ({ i: pts.findIndex((p) => p[0] >= e.date), label: e.desc.replace(/^[A-Z]{3} /, "").replace(/ \+\d+$/, "").slice(0, 24) })).filter((mk) => mk.i >= 0),
    yLabel: "Interpolated ATM vol by expiry date",
  });
}

// ---------------------------------------------------------------- setup tab
const setting = (v) => (v && typeof v === "object" && !Array.isArray(v) && !Object.keys(v).length ? null : v ?? null);
// draft edits that aren't settings, leaving out what switching a setting resets itself
function otherEdits(d = app.draft, p = app.published) {
  const ck = (k) => JSON.stringify(setting(d[k])) !== JSON.stringify(setting(p[k]));
  const skip = new Set([...(ck("mode") || ck("bases") || (d.mode === "derived" && external(d) !== external(p)) ? ["corr"] : []), ...(ck("spread_ref") || ck("follow_parent") ? ["psprd"] : []),
    ]);
  const skipped = (f) => skip.has(f) || (!p.follow_market && d.follow_market && isFollowField(f));
  // wing locks of a delta added or removed in Setup go with the setting
  const locks = (x) => JSON.stringify((p.deltas || []).filter((v) => (d.deltas || []).includes(v)).map((v) => [x?.[`rr${v}`], x?.[`bf${v}`]]));
  const keys = STATE_KEYS.filter((k) => !SETUP_KEYS.includes(k) && k !== "pair" && k !== "tenors" &&
    (k === "wing_locks" ? locks(d[k]) !== locks(p[k]) : JSON.stringify(d[k]) !== JSON.stringify(p[k])));
  // a tenor or delta added in Setup comes with its rows and fields: part of the settings
  const pd = new Set(p.deltas || []), xd = (f) => { const m = /^(?:rr|bf)(\d+)f?$/.exec(f); return m && +m[1] !== 25 && +m[1] !== 10 && !pd.has(+m[1]); };
  const cells = [];
  for (const t of app.tenors) if (p.tenors[t]) for (const [f, v] of Object.entries(d.tenors[t]))
    if (!skipped(f) && !xd(f) && !same(v, p.tenors[t][f])) cells.push([t, f]);
  return { keys, cells };
}
function setupDirty() {
  return !!app.draft && SETUP_KEYS.some((k) => JSON.stringify(setting(app.draft[k])) !== JSON.stringify(setting(app.published[k])));
}
// Save publishes the settings on the latest marks; the trader's other draft edits stay in the draft
async function saveSettings() {
  if (!setupDirty()) return;
  clearTimeout(previewTimer);
  $("#su-save").disabled = true;
  const oldDraft = app.draft, edits = otherEdits();
  try {
    await api(`/api/pairs/${app.current}/settings`, { state: oldDraft, expected_version: app.baseVersion });
  } catch (e) {
    if (e.status === 409) {
      const l = e.data.latest;
      showBanner(`<b>${esc(l.user)}</b> changed the settings of ${l.pair} (v${l.version}, ${localTime(l.ts)}) while you were editing. Nothing was saved.`, [
        ["Load theirs (discard mine)", () => reloadView()], ["Keep editing mine", () => hideBanner()]]);
    } else showBanner(`Save failed: ${esc(e.message)}`, [["OK", () => hideBanner()]], "error");
    updateButtons();
    return;
  }
  await reloadView();
  // put back the trader's other edits (marks, weights, locks) on the saved version
  let kept = 0;
  for (const k of edits.keys) if (JSON.stringify(oldDraft[k]) !== JSON.stringify(app.draft[k])) { app.draft[k] = clone(oldDraft[k]); kept++; }
  for (const [t, f] of edits.cells) if (!same(oldDraft.tenors[t][f], app.draft.tenors[t][f])) { app.draft.tenors[t][f] = oldDraft.tenors[t][f]; kept++; }
  if (kept) { app.tenors = tenorList(); buildGrid(); changed(); renderGrid(); }
  showTab("surface");             // back to the marks once the settings are saved
  await loadPairs();
  showBanner(`Settings saved${kept ? ". Your other edits are still in the draft; publish them when ready." : "."}`, [["OK", () => hideBanner()]]);
}
function renderSetup() {
  const d = app.draft;
  $("#su-mode").value = d.mode;
  $("#su-b1").value = d.bases?.[0] || ""; $("#su-b2").value = d.bases?.[1] || "";
  $("#su-key").checked = !!d.key;
  if (document.activeElement !== $("#su-group")) $("#su-group").value = d.group || "";
  $("#su-spref").innerHTML = `<option value="">None</option>` +
    app.pairs.filter((p) => p.pair !== app.current).map((p) => `<option>${p.pair}</option>`).join("");
  $("#su-spref").value = d.spread_ref || "";
  $("#su-follow-parent").checked = !!d.follow_parent;
  $("#su-follow-parent").disabled = !d.spread_ref || d.mode !== "marked" || !!d.follow_market || !!d.excel;
  $("#su-follow-parent").parentElement.title = $("#su-follow-parent").disabled ? "Needs a spread parent, on a marked pair that doesn't follow the market and isn't marked in Excel" : "";
  const cuts = app.me.cuts || {};
  $("#su-cut").innerHTML = Object.entries(cuts).map(([k, c]) => `<option value="${k}">${k} (${cutLabel(c)})</option>`).join("");
  $("#su-cut").value = d.cut || "NYC";
  if (document.activeElement !== $("#su-dc")) $("#su-dc").value = d.dc_factor == null ? "" : fmt(d.dc_factor, 2);
  $("#su-atm").value = d.atm_type || "DNS";
  $("#su-inverse").checked = !!d.inverse;
  $("#su-src").value = d.market_source || "";
  $$(".su-derived").forEach((el) => (el.hidden = d.mode !== "derived"));
  $("#su-follow-bases").checked = d.follow_bases !== false;
  $("#su-follow-bases").disabled = external(d);
  $("#su-follow-bases").parentElement.title = external(d) ? `The ATMs come from ${d.excel ? "Excel" : srcName(d)}, so the correlation always follows the bases` : "";
  $("#su-follow").checked = !!d.follow_market;
  $("#su-follow").disabled = !!d.excel;
  $("#su-excel").checked = !!d.excel;
  $("#su-excel").disabled = !!d.follow_market;
  const def = (app.alertCfg && app.alertCfg.tolerance) || {};
  const own = d.alert_tol || {};
  $("#su-tol").innerHTML = Object.entries(MARK_LABEL).map(([m, l]) =>
    `<label>${l}<input class="num" data-m="${m}" value="${own[m] != null ? fmt(own[m], 2) : ""}" placeholder="${fmt(def[m], 2)}"></label>`).join("");
  $("#su-alerts-off").checked = !!d.alerts_off;
  $("#su-alerts-smile").checked = !!d.alerts_smile_off;
  $("#su-alerts-smile").disabled = !!d.alerts_off;
  tenorOpts($("#su-al-from"), d.alert_tenors?.from); tenorOpts($("#su-al-to"), d.alert_tenors?.to);
  $("#su-al-from").disabled = $("#su-al-to").disabled = !!d.alerts_off;
  $(".su-tol").hidden = !!d.follow_market;
  renderMySetup();
  renderExtras();
}
function onSetupChange() {
  const d = app.draft, mode = $("#su-mode").value;
  const bases = [$("#su-b1").value, $("#su-b2").value];
  d.key = $("#su-key").checked;
  d.group = $("#su-group").value.trim().replace(/\s+/g, " ") || null;
  if ($("#su-cut").value && $("#su-cut").value !== (d.cut || "NYC")) { d.cut = $("#su-cut").value; app.defEvents = []; loadDefEvents(); }
  const dcTxt = $("#su-dc").value.trim(), dcv = Number(dcTxt);
  d.dc_factor = dcTxt === "" || !Number.isFinite(dcv) ? null : dcv;
  const parentChanged = ($("#su-spref").value || null) !== (d.spread_ref || null);
  d.spread_ref = $("#su-spref").value || null;
  const fp = !!d.spread_ref && mode === "marked" && !$("#su-follow").checked && !$("#su-excel").checked && $("#su-follow-parent").checked;
  if (fp !== !!d.follow_parent || parentChanged) for (const t of app.tenors) d.tenors[t].psprd = null;   // (re)calibrate to the current ATMs
  d.follow_parent = fp;
  d.atm_type = $("#su-atm").value;
  d.inverse = $("#su-inverse").checked;
  const srcChanged = ($("#su-src").value || null) !== (d.market_source || null);
  d.market_source = $("#su-src").value || null;
  if (srcChanged) loadMarket();         // the broker levels shown follow the draft's source
  if (mode === "derived") {
    if (!bases[0] || !bases[1]) { $$(".su-derived").forEach((el) => (el.hidden = false)); return; }
    if (d.mode !== "derived" || String(d.bases) !== String(bases)) {
      // calibrate correlations to the current ATMs
      for (const t of app.tenors) d.tenors[t].corr = null;
    }
    d.bases = bases;
  } else {
    d.bases = null;
    for (const t of app.tenors) d.tenors[t].corr = null;
  }
  d.follow_bases = mode !== "derived" || $("#su-follow-bases").checked;
  const rebuild = d.mode !== mode;
  d.mode = mode;
  const follow = $("#su-follow").checked;
  if (follow && !d.follow_market) {
    // start from the market so the publish that switches it on already shows FMD levels
    let n = 0;
    for (const t of app.tenors) for (const m of marksBaseFirst()) {
      const q = app.market?.view?.[t]?.[m];
      if (q && q.mid != null && !q.stale && !q.alt_atm) { setFromMarket(t, m, Math.round(q.mid * 1e4) / 1e4, true); n++; }
    }
    showBanner(`Follow market: ${n} marks set to ${srcName()} mids in the draft. Publish to hand the surface to the feed.`, [["OK", () => hideBanner()]]);
  }
  if (!follow && d.follow_market) {
    // FMD 10D quotes can give factors a locked factor can't hold (25D near zero, opposite signs)
    for (const w of ["rr", "bf"]) for (const x of wingDeltas(d)) {
      if (getLock(`lock_${w}${x}f`, d) && app.tenors.some((t) => !(d.tenors[t][`${w}${x}f`] > 0))) {
        setLock(`lock_${w}${x}f`, false, d);
        showBanner(`Follow market off: the ${w.toUpperCase()} ${x}D factor lock was unticked because some market factors are zero or negative. The ${x}D quotes stay as they are.`, [["OK", () => hideBanner()]]);
      }
    }
  }
  d.follow_market = follow;
  const wasExcel = !!d.excel;
  d.excel = !follow && $("#su-excel").checked;
  if (wasExcel && !d.excel) {
    // Excel's 10D quotes can give factors a locked factor can't hold
    for (const w of ["rr", "bf"]) for (const x of wingDeltas(d)) {
      if (getLock(`lock_${w}${x}f`, d) && app.tenors.some((t) => !(d.tenors[t][`${w}${x}f`] > 0))) setLock(`lock_${w}${x}f`, false, d);
    }
  }
  d.alerts_off = $("#su-alerts-off").checked;
  d.alerts_smile_off = $("#su-alerts-smile").checked;
  const alFrom = $("#su-al-from").value, alTo = $("#su-al-to").value;
  d.alert_tenors = alFrom || alTo ? { ...(alFrom ? { from: alFrom } : {}), ...(alTo ? { to: alTo } : {}) } : null;
  renderSetup();
  if (parentChanged) loadParent().then(() => { buildGrid(); renderAll(); });
  if (rebuild) buildGrid();
  changed();
}

// ---------------------------------------------------------------- history tab
async function renderHistory() {
  const h = await api(`/api/pairs/${app.current}/history?limit=100`);
  app.historyRows = h;
  $("#history").innerHTML = `<thead><tr><th>v</th><th class="tn">Time</th><th class="tn">User</th><th class="tn">Source</th><th class="tn">Comment</th><th>1M ATM</th><th>1Y ATM</th><th></th></tr></thead><tbody>` +
    h.map((r, i) => `<tr><td>${r.version}</td><td class="tn">${localTime(r.ts)}</td><td class="tn">${esc(r.user)}</td>
      <td class="tn">${esc(r.source)}</td><td class="tn">${esc(r.comment)}</td>
      <td>${fmt(r.tenors["1M"]?.atm, 3)}</td><td>${fmt(r.tenors["1Y"]?.atm, 3)}</td>
      <td>${i ? `<button class="ghost restore" data-i="${i}" title="Copy this version into the draft">Restore</button>` : ""}</td></tr>`).join("") + "</tbody>";
}

// ---------------------------------------------------------------- changes vs an earlier EOD
// the EOD of a day is the last version published before the next local midnight
const chFields = () => [
  { f: "corr", label: "Corr", dp: 3, row: true, derived: true },
  { f: "atm", label: "ATM", dp: 3 },
  { f: "spread", label: "Spread", dp: 2, row: true },
  ...allDeltas().map((d) => ({ f: `rr${d}`, label: `RR ${d}D`, dp: 3 })),
  ...allDeltas().map((d) => ({ f: `bf${d}`, label: `BF ${d}D`, dp: 3 })),
];
// the day to compare with: prev(ious business day), week (ago) or the date typed in dateEl (filled in for the others)
function eodRefDay(kind, dateEl) {
  const d = new Date(); d.setHours(0, 0, 0, 0);
  if (kind === "date") return dateEl.value ? new Date(dateEl.value + "T00:00") : null;
  d.setDate(d.getDate() - (kind === "week" ? 7 : 1));
  while (d.getDay() === 0 || d.getDay() === 6) d.setDate(d.getDate() - 1);    // Monday: Friday's EOD
  const p = (n) => String(n).padStart(2, "0");
  dateEl.value = `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  return d;
}
const chRefDay = () => eodRefDay($("#ch-ref").value, $("#ch-date"));
let chSeq = 0;
async function loadChanges() {
  const day = chRefDay(), seq = ++chSeq;
  if (!day) { app.changes = null; return renderChanges(); }
  const before = new Date(day.getFullYear(), day.getMonth(), day.getDate() + 1).toISOString();
  const key = `${app.current} ${before}`;
  if (app.changes?.key !== key) {
    const r = await api(`/api/pairs/${app.current}/as-of?before=${encodeURIComponent(before)}`);
    if (seq !== chSeq) return;                    // another pair or date chosen meanwhile
    app.changes = { key, day, ref: r };
  }
  renderChanges();
}
function renderChanges() {
  const c = app.changes, ref = c?.ref;
  const dayTxt = c?.day.toLocaleDateString(undefined, { weekday: "short", day: "numeric", month: "short", year: "numeric" });
  $("#ch-info").textContent = !c ? "" : !ref ? `${app.current} was not published before the end of ${dayTxt}` :
    `Now: ${app.dirty ? "your draft" : `v${app.baseVersion}`}. EOD ${dayTxt}: v${ref.record.version}, ${localTime(ref.record.ts)} by ${ref.record.user} (${ref.record.source})`;
  const fields = chFields().filter((x) => !x.derived || app.draft.mode === "derived");
  const val = (res, rec, t, x) => {
    const v = x.row ? rec.tenors[t]?.[x.f] : res[t]?.mid?.[x.f];
    return v == null ? null : rrSign(x.f) * v;
  };
  let h = `<thead><tr><th class="tn"></th>${fields.map((x) => `<th class="grp sep" colspan="3">${esc(x.label)}${isRR(x.f) && app.draft.rr_put ? " (put − call)" : ""}</th>`).join("")}</tr>
    <tr><th class="tn">Tenor</th>${fields.map(() => `<th class="sep">Now</th><th>EOD</th><th>Δ</th>`).join("")}</tr></thead><tbody>`;
  for (const t of app.tenors) {
    h += `<tr><td class="tn">${t}</td>`;
    for (const x of fields) {
      const now = val(app.preview.resolved, app.draft, t, x), was = ref ? val(ref.resolved, ref.record, t, x) : null;
      const d = now != null && was != null ? now - was : null;
      const dir = d == null || Math.abs(d) < 0.5 * 10 ** -x.dp ? "" : d > 0 ? "up" : "down";
      h += `<td class="sep">${fmt(now, x.dp)}</td><td class="was">${fmt(was, x.dp)}</td>` +
        `<td class="d ${dir}">${d == null ? "" : (d > 0 && dir ? "+" : "") + fmt(dir ? d : 0, x.dp)}</td>`;
    }
    h += `</tr>`;
  }
  $("#changes").innerHTML = h + "</tbody>";
}

// ---------------------------------------------------------------- live updates
function connect() {
  const es = new EventSource("/api/stream");
  let wasDown = false;
  es.onopen = () => {
    $("#conn").classList.remove("down");
    if (wasDown) { wasDown = false; resync(); }
  };
  es.onerror = () => { $("#conn").classList.add("down"); wasDown = true; };
  // back after a lost connection: catch up on what was published meanwhile (those events are gone)
  const resync = async () => {
    loadPairs(); loadAlerts();
    if (!app.current) return;
    try {
      const v = await api(`/api/pairs/${app.current}`), r = v.record;
      if (r.version > app.baseVersion)
        es.onmessage({ data: JSON.stringify({ type: "update", pair: r.pair, version: r.version, user: r.user, source: r.source }) });
      loadMarket();
    } catch { /* the next event or reconnect tries again */ }
  };
  let t = null, flash = null, mktBusy = false;
  es.onmessage = async (m) => {
    const ev = JSON.parse(m.data);
    if (ev.type === "alerts") {
      loadAlerts(ev.new);
      clearTimeout(t); t = setTimeout(() => loadPairs(), 300);
      return;
    }
    if (ev.type === "event_defaults") {
      if (ev.user !== app.me.user || !app.dfDirty) loadDefaults();
      if (app.current && app.tab === "weights") { await loadDefEvents(); loadCcyEvents(); weightsCalc(0); }
      return;
    }
    if (ev.type === "market") {
      clearTimeout(t); t = setTimeout(() => loadPairs(), 400);
      if (app.current && (ev.pairs.includes(app.current) || ev.follow) && !mktBusy) {
        mktBusy = true; setTimeout(async () => { await loadMarket(); loadDailies(); mktBusy = false; }, 300);
      }
      return;
    }
    flash = ev.pair;
    clearTimeout(t); t = setTimeout(() => loadPairs(flash), 150);
    if (!app.current) return;
    if (app.publishing && ev.pair === app.current && ev.user === app.me.user && ev.source === "manual") return;   // our own publish
    const auto = (ev.source === "market" && app.published.follow_market) || ev.source === "propagation" || ev.source === "event-move" ||
      (ev.source === "excel" && app.published.excel);
    if (ev.pair === app.current && ev.version > app.baseVersion && auto) {
      await quietUpdate(ev.source);   // no banner; keeps focus and the trader's edits (server rebases on publish)
    } else if (ev.pair === app.current && ev.version > app.baseVersion) {
      if (!app.dirty) {
        await reloadView();
        if (ev.user !== app.me.user || ev.source !== "manual")
          showBanner(`Updated to v${ev.version} by ${esc(ev.user)}${ev.source === "propagation" ? " (a base pair moved)" : ""}.`, [["OK", () => hideBanner()]]);
      } else {
        showBanner(`<b>${esc(ev.user)}</b> published ${ev.pair} v${ev.version} while you are editing.`, [
          ["Load theirs (discard mine)", () => reloadView()],
          ["Keep editing mine", () => hideBanner()],
        ]);
      }
    } else if (app.parent && ev.pair === app.parent.pair) {      // keep the marks, update the spreads
      await loadParent(); renderGrid(); renderTermChart();
    } else if (app.view && (app.draft.bases || []).includes(ev.pair)) {
      const v = await api(`/api/pairs/${app.current}`);
      app.view.bases = v.bases;
      if (app.dirty) runPreview(); else renderTermChart();
    }
  };
}

async function quietUpdate(source) {
  const v = await api(`/api/pairs/${app.current}`);
  if (!app.dirty) {
    const shape = gridShape();
    app.view = v; app.baseVersion = v.record.version; app.published = pick(v.record); app.draft = pick(v.record);
    app.tenors = tenorList();
    app.preview = { state: v.record, resolved: v.resolved, warnings: v.record.warnings || [] };
    if (gridShape() !== shape) buildGrid();       // an extra tenor or delta added or removed (e.g. its end date)
    renderAll();
    if (source === "event-move" && app.tab === "weights") renderWeights(true);
  } else if (source === "event-move") {   // the desk moved events: the draft's own weights on them go along
    try {
      const r = await api(`/api/pairs/${app.current}/rebase-events`, { events: app.draft.weights?.events || [], since: app.baseVersion });
      if (app.draft.weights) app.draft.weights.events = r.events;
      app.view = v; app.baseVersion = v.record.version; app.published = pick(v.record);
    } catch { /* not rebased here: the publish rebases them on the server (it knows the base version) */ }
    showBanner(`${esc(v.record.comment || "The desk moved events")}. Your edits are kept.`, [["OK", () => hideBanner()]]);
    if (app.tab === "weights") { await loadDefEvents(); loadCcyEvents(); }
    changed();
  } else if (source === "market" || source === "excel") {   // take the feed's / Excel's fields, keep the trader's other edits
    const pub = pick(v.record);
    for (const t of app.tenors) {
      if (!pub.tenors[t] || !app.draft.tenors[t]) continue;
      for (const f of Object.keys(pub.tenors[t])) if (isFollowField(f) || (source === "excel" && f === "spread")) app.draft.tenors[t][f] = pub.tenors[t][f];
    }
    app.view = v; app.baseVersion = v.record.version; app.published = pub;
    runPreview();
  } else {                              // propagation: re-derive the draft on the new bases
    app.view.bases = v.bases;
    runPreview();
  }
  if (app.tab === "history") renderHistory();
}

// ---------------------------------------------------------------- alerts
async function loadAlerts(fresh) {
  try { const r = await api("/api/alerts"); app.alerts = r.alerts; app.alertCfg = r.config; } catch { return; }
  renderAlerts();
  if (app.view) renderMarket();
  if (fresh && fresh.length) notifyAlerts(fresh);
}
function alertSort(a, b) {
  return a.pair.localeCompare(b.pair) || (a.kind === "follow" ? -1 : b.kind === "follow" ? 1 : 0) ||
    app.tenors.indexOf(a.tenor) - app.tenors.indexOf(b.tenor) || Object.keys(MARK_LABEL).indexOf(a.mark) - Object.keys(MARK_LABEL).indexOf(b.mark);
}
function alertText(a) {
  if (a.kind !== "market") return a.msg;
  const put = a.pair === app.current ? app.draft?.rr_put : app.pairs.find((p) => p.pair === a.pair)?.rr_put, sg = rrSign(a.mark, put);
  return `${a.tenor} ${MARK_LABEL[a.mark]}${sg < 0 ? " (P−C)" : ""}: ours ${fmt(sg * a.value, 2)}, FMD ${fmt(sg * a.mkt, 2)} (${sg * a.dev > 0 ? "+" : ""}${fmt(sg * a.dev, 2)}, tol ${fmt(a.tol, 2)})`;
}
function renderAlerts() {
  const list = [...app.alerts].sort(alertSort);
  const fresh = list.filter((a) => !a.acked).length;
  const btn = $("#alerts-btn");
  btn.textContent = `⚠ ${list.length}`;
  btn.classList.toggle("on", list.length > 0); btn.classList.toggle("new", fresh > 0);
  btn.title = list.length ? `${list.length} market alert(s), ${fresh} not acknowledged` : "No market alerts";
  document.title = fresh ? `(${fresh}) VolMarker` : "VolMarker";
  const basis = app.alertCfg?.basis === "range" ? "outside FMD bid/offer" : "vs FMD mid";
  $("#al-sub").textContent = list.length ? `${list.length} · ${basis}` : basis;
  renderMyAlerts();
  const pairs = [...new Set(list.map((a) => a.pair))];
  $("#al-list").innerHTML = pairs.length ? pairs.map((p) => {
    const rows = list.filter((a) => a.pair === p);
    return `<div class="al-pair" data-pair="${p}">${p}<span class="muted">${rows.length}</span><span class="spacer"></span>` +
      (rows.some((a) => !a.acked) ? `<button class="ghost" data-ackpair="${p}">Ack ${p}</button>` : "") + `</div>` +
      rows.map((a) => `<div class="al-row ${a.acked ? "acked" : ""} ${a.kind}"><span>${esc(alertText(a))}</span>` +
        `<span class="when" title="since ${esc(localTime(a.since))}">${age((Date.now() - new Date(a.since)) / 60000)}</span>` +
        (a.acked ? "" : `<button class="ghost" data-ack="${esc(a.key)}">Ack</button>`) + `</div>`).join("");
  }).join("") : `<div class="muted">${myAl().off ? "Your market alerts are off." : "No alerts. Published surfaces are within tolerance of FMD."}</div>`;
}
function notifyOn() { try { return localStorage.getItem("vm-notify") === "1"; } catch { return false; } }
function notifyAlerts(list) {
  if (!notifyOn() || !("Notification" in window) || Notification.permission !== "granted") return;
  const pairs = [...new Set(list.map((a) => a.pair))];
  for (const p of pairs.slice(0, 4)) {
    const rows = list.filter((a) => a.pair === p).sort(alertSort);
    const n = new Notification(`VolMarker · ${p}`, {
      body: rows.slice(0, 4).map(alertText).join("\n") + (rows.length > 4 ? `\n+${rows.length - 4} more` : ""), tag: `vm-${p}`,
    });
    n.onclick = () => { window.focus(); selectPair(p); n.close(); };
  }
}
async function ackAlerts(body) {
  try { await api("/api/alerts/ack", body); } catch {}
  loadAlerts(); loadPairs();
}
function wireAlerts() {
  const panel = $("#alerts-panel");
  $("#alerts-btn").onclick = () => { panel.hidden = !panel.hidden; if (!panel.hidden) renderAlerts(); };
  $("#al-close").onclick = () => (panel.hidden = true);
  $("#al-ackall").onclick = () => ackAlerts({ keys: app.alerts.map((a) => a.key) });
  $("#al-list").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (b && b.dataset.ack) return ackAlerts({ keys: [b.dataset.ack] });
    if (b && b.dataset.ackpair) return ackAlerts({ pair: b.dataset.ackpair });
    const h = e.target.closest(".al-pair"); if (h) selectPair(h.dataset.pair);
  });
  const cb = $("#al-notify");
  cb.checked = notifyOn() && "Notification" in window && Notification.permission === "granted";
  cb.onchange = async () => {
    let on = cb.checked;
    if (on && "Notification" in window && Notification.permission !== "granted")
      on = (await Notification.requestPermission()) === "granted";
    cb.checked = on;
    try { localStorage.setItem("vm-notify", on ? "1" : "0"); } catch {}
  };
  setInterval(() => { if (!panel.hidden) renderAlerts(); }, 30000);   // refresh the ages
  wireMyAlerts();
}

// ---------------------------------------------------------------- my alerts (this trader's, in their prefs)
// prefs.alerts = {off: true, muted: [pair]}; the server reads the same file (alerts.UserAlerts).
// The tenors watched are the pair's setting (alert_tenors), for everyone.
const myAl = () => (app.prefs.alerts ||= {});
const myMuted = () => myAl().muted || [];
function setMyAlerts(off, muted) {
  const a = myAl();
  if (off) a.off = true; else delete a.off;
  if (muted.length) a.muted = [...new Set(muted)].sort(); else delete a.muted;
  if (!Object.keys(a).length) delete app.prefs.alerts;
  savePrefs(); renderAlerts(); loadPairs();
  if (app.draft) renderMySetup();
}
function renderMyAlerts() {
  const off = !!myAl().off, muted = myMuted();
  $("#al-on").checked = !off;
  $("#al-muted").innerHTML = muted.length ? `Muted for me:` + muted.map((p) =>
    `<span><a href="#${p}" data-go="${p}">${p}</a> <button class="ghost" data-unmute="${p}" title="Unmute ${p} for me">✕</button></span>`).join("") : "";
  $("#al-muted").hidden = off || !muted.length;
}
function renderMySetup() {
  const d = app.draft; if (!d) return;
  const off = !!myAl().off;
  $("#su-my-mute").checked = myMuted().includes(d.pair);
  $("#su-my-mute").disabled = off || !!d.alerts_off;
  $(".su-mine").title = off ? "Your market alerts are off (alert panel)" :
    d.alerts_off ? "Market alerts are muted for this pair for the whole desk" : "";
}
function tenorOpts(sel, val) {
  sel.innerHTML = `<option value="">No limit</option>` + app.me.tenors.map((t) => `<option>${t}</option>`).join("");
  if (val && !app.me.tenors.includes(val)) sel.insertAdjacentHTML("beforeend", `<option>${esc(val)}</option>`);
  sel.value = val || "";
}
function wireMyAlerts() {
  $("#al-on").onchange = (e) => setMyAlerts(!e.target.checked, myMuted());
  $("#al-muted").addEventListener("click", (e) => {
    const t = e.target.closest("[data-unmute], [data-go]"); if (!t) return;
    e.preventDefault();
    if (t.dataset.unmute) setMyAlerts(!!myAl().off, myMuted().filter((p) => p !== t.dataset.unmute));
    else selectPair(t.dataset.go);
  });
  $("#su-my-mute").onchange = (e) => {
    const p = app.draft.pair, m = myMuted().filter((x) => x !== p);
    setMyAlerts(!!myAl().off, e.target.checked ? [...m, p] : m);
  };
}

// ---------------------------------------------------------------- wiring
function wire() {
  wireSidebar();
  $("#filter").addEventListener("input", () => renderPairs());
  $("#filter").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { const first = $(".prow", $("#pairlist")); if (first) selectPair(first.dataset.pair); }
  });

  const grid = $("#grid");
  grid.addEventListener("input", (e) => { if (e.target.matches("input.cell")) onCellInput(e.target); });
  grid.addEventListener("change", (e) => {
    if (e.target.matches("input.cell")) renderGrid();
  });
  grid.addEventListener("change", (e) => {
    if (!e.target.dataset.lock) return;
    setLock(e.target.dataset.lock, e.target.checked);
    if (e.target.dataset.lock === "skew_wings") {      // columns in or out; unticked, their own skews go
      if (!e.target.checked) for (const r of Object.values(app.draft.tenors)) for (const f of Object.keys(OWN_SKEW)) r[f] = null;
      buildGrid();
    }
    changed(); renderGrid(); renderMarket();
  });
  grid.addEventListener("focusin", (e) => {
    const el = e.target; if (!el.matches("input.cell")) return;
    el.select();
    const row = app.draft.tenors[el.dataset.t];      // the cell and its linked cells as they were on entry, for Esc
    focusSnap = Object.fromEntries(LINKED[el.dataset.f].map((f) => [f, clone(row[f])]));
  });
  grid.addEventListener("focusout", () => setTimeout(renderGrid, 0));
  grid.addEventListener("keydown", (e) => {
    const el = e.target; if (!el.matches("input.cell")) return;
    if (e.key === "ArrowDown" || e.key === "Enter") { e.preventDefault(); moveFocus(el, 1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); moveFocus(el, -1); }
    else if ((e.key === "m" || e.key === "M") && !e.ctrlKey && !e.metaKey && !e.altKey) {
      // M: the market mid into this cell (ATM, RR, BF), as clicking the quote under it
      e.preventDefault();
      const t = el.dataset.t, f = el.dataset.f;
      if (!isMark(f)) return;
      if (followBlock()) return;
      const q = mktQuote(t, f);
      if (!q || q.mid == null) { showBanner(`No market quote for ${t} ${f.toUpperCase()}.`, [["OK", () => hideBanner()]]); return; }
      setFromMarket(t, f, q.mid);
      const col = visibleCols().find((c) => c.f === f), v = app.draft.tenors[t][f];
      el.value = cellText(col, f, v);
      el.select(); changed(); renderGrid();
    }
    else if (e.key === "Escape") {
      // first Esc restores the value the cell had on entry, a second the published value
      const t = el.dataset.t, f = el.dataset.f, row = app.draft.tenors[t];
      if (focusSnap && Object.keys(focusSnap).some((k) => !same(row[k], focusSnap[k]))) Object.assign(row, clone(focusSnap));
      else revertDraftValue(t, f === "psprd" ? "atm" : f);
      const col = visibleCols().find((c) => c.f === f);
      el.value = f === "psprd" ? fmt(app.draft.follow_parent && row.psprd != null ? row.psprd : parentSpread(t, row.atm), 3)
        : cellText(col, f, row[f]);
      e.preventDefault(); el.select(); changed();     // all selected, ready to type over
    }
  });

  grid.addEventListener("click", (e) => {
    const el = e.target.closest(".mq"); if (!el || !el.textContent) return;
    const q = mktQuote(el.dataset.t, el.dataset.m); if (!q) return;
    setFromMarket(el.dataset.t, el.dataset.m, q.mid); changed(); renderGrid();
  });
  $("#ch-ref").onchange = () => loadChanges();
  $("#ch-date").onchange = () => { $("#ch-ref").value = "date"; loadChanges(); };
  $("#mkt-show").onchange = () => { renderMarket(); renderTermChart(); };
  $("#diff-show").checked = showDiff();
  $("#diff-show").onchange = (e) => {
    try { localStorage.setItem("vm-diff", e.target.checked ? "1" : "0"); } catch {}
    if (app.current) { buildGrid(); renderAll(); }
  };
  $("#mkt-brand").onchange = () => loadMarket();
  const followBlock = () => {
    if (!app.draft.follow_market && !app.draft.excel) return false;
    showBanner(app.draft.excel ? "This pair is marked in Excel: the marks come from its export file. Untick Marked in Excel in Setup to mark here."
      : `This pair follows ${srcName()}: ATM, RR and BF come from the feed. Untick Follow market in Setup to mark by hand.`, [["OK", () => hideBanner()]]);
    return true;
  };
  $("#sh-mkt").onclick = () => {
    if (followBlock()) return;
    const f = $("#sh-field").value, m = isMark(f) ? f : null;
    if (!m) { showBanner("Market levels exist for ATM, RR and BF only.", [["OK", () => hideBanner()]]); return; }
    const i0 = app.tenors.indexOf($("#sh-from").value), i1 = app.tenors.indexOf($("#sh-to").value);
    let n = 0;
    for (const t of app.tenors.slice(Math.min(i0, i1), Math.max(i0, i1) + 1)) {
      const q = mktQuote(t, m); if (q && q.mid != null && !q.stale) { setFromMarket(t, m, q.mid); n++; }
    }
    if (n) { changed(); renderGrid(); }
    else showBanner("No fresh market quotes for that field and range.", [["OK", () => hideBanner()]]);
  };
  $("#dl-calib").onclick = calibrateDailies;
  $("#sh-mktall").onclick = () => {
    if (followBlock()) return;
    const i0 = app.tenors.indexOf($("#sh-from").value), i1 = app.tenors.indexOf($("#sh-to").value);
    let n = 0;
    for (const t of app.tenors.slice(Math.min(i0, i1), Math.max(i0, i1) + 1))
      for (const m of marksBaseFirst()) {      // 25D before the wings (factor calibration)
        const q = mktQuote(t, m); if (q && q.mid != null && !q.stale) { setFromMarket(t, m, q.mid); n++; }
      }
    if (n) { changed(); renderGrid(); }
    else showBanner("No fresh market quotes in that range.", [["OK", () => hideBanner()]]);
  };
  setInterval(async () => { try { renderFeed(await api("/api/market/status")); } catch {} }, 10000);
  setInterval(loadBbg, 15000);       // who runs Bloomberg, and its daily stop
  $("#publish").onclick = publish;
  $("#discard").onclick = () => reloadView();
  $("#load-fa").onclick = loadExportFile;
  document.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key === "s") { e.preventDefault(); publish(); }
    if (e.key === "/" && !e.target.matches("input, select, textarea")) { e.preventDefault(); $("#filter").focus(); }
  });
  window.addEventListener("beforeunload", (e) => { if (app.dirty) { e.preventDefault(); e.returnValue = ""; } });

  // extra tenors and deltas
  const ex = $("#extras");
  ex.addEventListener("click", (e) => {
    const b = e.target.closest("button"); if (!b) return;
    if (b.id === "xt-add") addExtraTenor();
    else if (b.id === "xd-add") addExtraDelta();
    else if (b.dataset.xtDel) removeExtra("tenor", b.dataset.xtDel);
    else if (b.dataset.xdDel) removeExtra("delta", b.dataset.xdDel);
    else if (b.dataset.xtBack) addExtraTenor(b.dataset.xtBack);
  });
  ex.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    if (e.target.id === "xt-new") addExtraTenor();
    if (e.target.id === "xd-new") addExtraDelta();
  });
  ex.addEventListener("change", (e) => {
    if (e.target.id === "xt-rm") { if (e.target.value) removeExtra("std", e.target.value); return; }
    const t = e.target.dataset.xtUntil; if (!t) return;
    app.draft.extra_tenors = { ...app.draft.extra_tenors, [t]: e.target.value || null };
    changed(); renderGrid();
  });

  // shift toolbar (fields and tenors per pair: fillShiftControls)
  $("#sh-apply").onclick = () => {
    const f = $("#sh-field").value, amt = Number($("#sh-amt").value);
    const i0 = app.tenors.indexOf($("#sh-from").value), i1 = app.tenors.indexOf($("#sh-to").value);
    if (!Number.isFinite(amt)) return;
    if (isFollowField(f) && followBlock()) return;
    for (const t of app.tenors.slice(Math.min(i0, i1), Math.max(i0, i1) + 1)) {
      const row = app.draft.tenors[t];
      if (f === "corr") { if (row.corr !== null) row.corr = Math.max(-1, Math.min(1, row.corr + amt)); continue; }
      if (row[f] === null) continue;
      if (/^(rr|bf)\d+$/.test(f) && f.slice(2) !== "25" && getLock(`lock_${f}f`)) continue;
      row[f] = Math.round((row[f] + rrSign(f) * amt) * 1e6) / 1e6;      // amounts in the RR convention shown
      if (f === "atm" && movesWithBases()) row.corr = null;
      if (f === "atm" && app.draft.follow_parent) row.psprd = null;
    }
    changed(); renderGrid();
  };

  // skew expiry
  $("#skew-exp").addEventListener("change", (e) => {
    app.draft.skew_expiry = e.target.value ? new Date(e.target.value).toISOString().replace(/\.\d+Z$/, "+00:00") : null;
    app.skewNever = e.target.value ? null : app.draft;   // emptied by hand: the skew never expires
    changed();
  });
  $("#skew-eod").onclick = () => {
    app.draft.skew_expiry = skewEod(); renderSkewExpiry(); changed();
  };
  $("#skew-clear").onclick = () => {
    for (const t of app.tenors) Object.assign(app.draft.tenors[t], { skew_atm: 0, skew_rr: 0, skew_bf10: 0, skew_rr10: null, skew_bf25: null });
    app.draft.skew_expiry = null; renderSkewExpiry(); renderGrid(); changed();
  };

  // tabs
  $$(".tabs button").forEach((b) => (b.onclick = () => showTab(b.dataset.tab)));
  $("#su-save").onclick = saveSettings;

  // setup
  ["#su-mode", "#su-b1", "#su-b2", "#su-key", "#su-group", "#su-spref", "#su-cut", "#su-dc", "#su-atm", "#su-src", "#su-inverse", "#su-follow", "#su-excel", "#su-follow-parent", "#su-follow-bases", "#su-alerts-off", "#su-alerts-smile", "#su-al-from", "#su-al-to"].forEach((id) => $(id).addEventListener("change", onSetupChange));
  $("#su-tol").addEventListener("change", (e) => {
    const m = e.target.dataset.m; if (!m) return;
    const txt = e.target.value.trim(), v = Number(txt);
    const tol = { ...(app.draft.alert_tol || {}) };
    if (txt === "" || !(v > 0)) delete tol[m]; else tol[m] = v;
    app.draft.alert_tol = Object.keys(tol).length ? tol : null;
    renderSetup(); changed();
  });

  // history restore
  $("#history").addEventListener("click", (e) => {
    if (!e.target.matches(".restore")) return;
    const r = app.historyRows[+e.target.dataset.i];
    app.draft = pick(r); app.tenors = tenorList(); buildGrid(); changed();
    $("#comment").value = `restore v${r.version}`;
    $$(".tabs button")[0].click();
  });

  $("#fenics-btn").onclick = openFenics;
  $("#bbg-btn").onclick = clickBbg;
  $("#fx-int").addEventListener("change", setFenicsInterval);
  $("#fx-int").addEventListener("keydown", (e) => { if (e.key === "Enter") e.target.blur(); });
  let fxUnit = 60;
  $("#fx-unit").addEventListener("focus", () => (fxUnit = Number($("#fx-unit").value)));
  $("#fx-unit").addEventListener("change", () => {      // a new unit converts the shown value; the interval stays
    const u = Number($("#fx-unit").value), v = Number($("#fx-int").value) * fxUnit / u;
    $("#fx-int").value = Math.round(v * 100) / 100; fxUnit = u; $("#fx-int").focus(); $("#fx-int").select();
  });
  $("#fx-ok").onclick = submitFenics;
  $("#fx-logout").onclick = async (e) => {
    e.preventDefault();
    try { app.fenics = await api("/api/fenics/logout", {}); } catch (err) { $("#fx-err").textContent = err.message; return; }
    $("#dlg-fenics").close(); renderFenics();
  };

  // new pair
  const dlg = $("#dlg-new");
  $("#newpair").onclick = () => { $("#np-err").textContent = ""; $("#form-new").reset(); npMode(); dlg.showModal(); $("#np-pair").focus(); };
  const npMode = () => $$(".np-derived").forEach((el) => (el.hidden = $("#np-mode").value !== "derived"));
  $("#np-mode").onchange = npMode;
  $("#np-ok").onclick = async (e) => {
    e.preventDefault();
    const mode = $("#np-mode").value;
    try {
      const rec = await api("/api/pairs", {
        pair: $("#np-pair").value, mode, key: $("#np-key").checked, group: $("#np-group").value.trim() || null,
        bases: mode === "derived" ? [$("#np-b1").value, $("#np-b2").value] : null,
      });
      dlg.close(); await loadPairs(); selectPair(rec.pair);
    } catch (err) { $("#np-err").textContent = err.message; }
  };

  // display: text size, font and contrast, per PC (Roland's eyes, not the desk's)
  const dsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
  const dsApply = () => {
    const root = document.documentElement, z = dsGet("vm-zoom", "1"), f = dsGet("vm-font", ""), c = dsGet("vm-contrast", "");
    root.style.zoom = z === "1" ? "" : z;
    if (f) root.dataset.font = f; else delete root.dataset.font;
    if (c) root.dataset.contrast = c; else delete root.dataset.contrast;
    if (app.view) { renderTermChart(); if (app.tab === "weights") renderCurve(); if (app.tab === "s3d") render3D(); }
  };
  dsApply();
  $("#display-btn").onclick = () => {
    $("#ds-size").value = dsGet("vm-zoom", "1"); $("#ds-font").value = dsGet("vm-font", ""); $("#ds-contrast").checked = !!dsGet("vm-contrast", "");
    $("#dlg-display").showModal();
    // the bundled font may be missing on this PC (files not copied or blocked): say so, it falls back to Verdana / Consolas
    const atk = (ok) => { $("#ds-font option[value=atkinson]").textContent = "Atkinson Hyperlegible" + (ok ? "" : " (not on this PC: Verdana)"); };
    document.fonts.load('13px "Atkinson Hyperlegible Next"').then((f) => atk(f.length > 0), () => atk(false));
  };
  const dsSet = (k, v) => { try { v ? localStorage.setItem(k, v) : localStorage.removeItem(k); } catch {} dsApply(); };
  $("#ds-size").onchange = (e) => dsSet("vm-zoom", e.target.value === "1" ? "" : e.target.value);
  $("#ds-font").onchange = (e) => dsSet("vm-font", e.target.value);
  $("#ds-contrast").onchange = (e) => dsSet("vm-contrast", e.target.checked ? "high" : "");

  // theme
  const saved = (() => { try { return localStorage.getItem("vm-theme"); } catch { return null; } })();
  if (saved) document.documentElement.dataset.theme = saved;
  $("#theme").onclick = () => {
    const cur = document.documentElement.dataset.theme ||
      (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("vm-theme", next); } catch {}
    if (app.view) { renderTermChart(); if (app.tab === "weights") renderCurve(); if (app.tab === "s3d") render3D(); }
  };
  let rt = null;
  window.addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(() => { if (!app.view) return; renderTermChart(); if (app.tab === "s3d") render3D(); }, 100); });
  wire3d();
  wireAlerts();
  wireWeights();
}

async function init() {
  app.me = await api("/api/me");
  app.tenors = app.me.tenors;
  $("#me").textContent = app.me.user;
  $("#datadir").textContent = app.me.data;
  $("#datadir").title = "Exports: " + Object.entries(app.me.exports || {}).map(([k, v]) => `${k} ${v}`).join(" · ");
  if (app.me.config_error) {
    const w = document.createElement("span");
    w.className = "warn"; w.textContent = " · config.json problem (hover)"; w.title = app.me.config_error;
    $("#datadir").after(w);
  }
  const off = app.me.clock_offset;
  if (off != null && Math.abs(off) > app.me.clock_warn) {
    const w = document.createElement("span");
    w.className = "warn";
    w.textContent = ` · PC clock ${Math.round(Math.abs(off))} s ${off > 0 ? "behind" : "ahead of"} the file server (hover)`;
    w.title = "This PC's clock differs from the shared drive's. VolMarker copes with it, but the times it shows " +
      "(quote ages, version times) may be off by that much. Ask IT to sync the PC's time.";
    $("#datadir").after(w);
  }
  $("#sh-from").dataset.v = "1M"; $("#sh-to").dataset.v = "1Y";
  try { app.prefs = await api("/api/prefs"); } catch { app.prefs = {}; }
  wire();
  loadFenics();
  loadBbg();
  await loadPairs();
  loadAlerts();
  connect();
  const h = location.hash.slice(1);
  if (h && app.pairs.some((p) => p.pair === h)) selectPair(h);
}

// Scrolling table boxes (.gridwrap.tall): drag the bottom-right corner to resize,
// double-click the corner to go back to the default. Heights are kept per box in this browser.
function wireResizableBoxes() {
  const GRIP = 18;
  const key = (box) => "vm-h-" + (box.querySelector("table[id]")?.id || "");
  const onGrip = (box, e) => {
    const r = box.getBoundingClientRect();
    return e.clientX > r.right - GRIP && e.clientY > r.bottom - GRIP;
  };
  for (const box of document.querySelectorAll(".gridwrap.tall")) {
    if (key(box) === "vm-h-") continue;
    try {
      const h = localStorage.getItem(key(box));
      if (h) { box.style.height = h; box.classList.add("sized"); }
    } catch {}
    box.addEventListener("pointerdown", (e) => {
      if (!onGrip(box, e) || box.classList.contains("sized")) return;
      box.style.height = box.offsetHeight + "px";   // start from what is shown, then lift the 340px cap
      box.classList.add("sized");
    });
    // once sized the height is explicit, so it only changes when dragged; hidden boxes report 0
    new ResizeObserver(() => {
      if (!box.classList.contains("sized") || !box.offsetHeight || !box.style.height) return;
      try { localStorage.setItem(key(box), box.style.height); } catch {}
    }).observe(box);
    box.addEventListener("dblclick", (e) => {
      if (!onGrip(box, e)) return;
      box.style.height = ""; box.classList.remove("sized");
      try { localStorage.removeItem(key(box)); } catch {}
    });
  }
}
wireResizableBoxes();

// Cards fold down to their headline: click the headline (not its buttons or fields).
// The state is kept per card in this browser.
function wireCollapsibleCards() {
  for (const head of document.querySelectorAll("div.card > .cardhead")) {
    const card = head.parentElement;
    const name = card.id || head.querySelector("b")?.textContent.trim();
    if (!name) continue;
    const key = "vm-fold-" + name;
    const fold = document.createElement("span");
    fold.className = "fold";
    head.prepend(fold);
    head.title = head.title || "Click to fold or unfold";
    const set = (shut) => { card.classList.toggle("collapsed", shut); fold.textContent = shut ? "▸" : "▾"; };
    try { set(localStorage.getItem(key) === "1"); } catch { set(false); }
    head.addEventListener("click", (e) => {
      if (e.target.closest("button, input, select, textarea, label, a")) return;
      const shut = !card.classList.contains("collapsed");
      set(shut);
      try { shut ? localStorage.setItem(key, "1") : localStorage.removeItem(key); } catch {}
      // charts drawn while folded had no width: redraw them on unfold
      if (!shut && app.view) {
        if (card.querySelector("#chart")) renderTermChart();
        if (app.tab === "weights" && card.querySelector("#dl-chart")) renderDailies();
        if (app.tab === "weights" && card.querySelector("#curve")) renderCurve();
      }
    });
  }
}
wireCollapsibleCards();

// Typed dates (yyyy-mm-dd) and times (hh:mm) in text fields with data-mask: the separator comes by itself
// once the year (4 digits), month or hour is complete, and one typed where it already is is skipped,
// as a date picker does between month and day. Only while typing at the end; deleting is left alone.
document.addEventListener("input", (e) => {
  const el = e.target, m = el.dataset?.mask;
  if (!m || (e.inputType || "").startsWith("delete") || el.selectionEnd !== el.value.length) return;
  const rules = m === "date"
    ? [[/^(\d{4})$/, "$1-"], [/^(\d{4})-?-$/, "$1-"], [/^(\d{4})(\d)$/, "$1-$2"], [/^(\d{4}-\d{2})$/, "$1-"],
      [/^(\d{4}-\d{2})--$/, "$1-"], [/^(\d{4}-\d{2})(\d)$/, "$1-$2"]]
    : [[/^(\d{2})$/, "$1:"], [/^(\d{2})::$/, "$1:"], [/^(\d{2})(\d)$/, "$1:$2"]];
  for (const [re, to] of rules) if (re.test(el.value)) { el.value = el.value.replace(re, to); break; }
});
init();

# VolMarker

A shared vol-marking cockpit for the FX options desk. It replaces the Excel marking sheets.

- Each pair is either **marked** (ATM, 25D RR/BF and 10D factors per tenor) or **derived** from two base pairs through the correlation triangle.
- Derived pairs update automatically whenever a base pair is published. No export button. A publish returns as soon as the pair itself is saved; the pairs computed from it follow a moment later in the background, in dependency order (EURCHF after USDCHF). FMD-driven moves only republish them when an ATM moves at least `propagation.min_change` (0.005), or the implied correlation of a cross whose ATMs stay put at least `propagation.min_corr_change` (0.005), at most every `propagation.min_interval_s` (5 s); manual publishes always go through. If an app is closed with work still queued, the housekeeping app catches up.
- A **skew layer** is applied to the Fenics file only. Front Arena always gets the pure mids.
- Every change is stored with its time and user. Concurrent edits are detected, never silently overwritten.
- Uses only the Python standard library: no server, no database, nothing to install.

## Running it

Each trader runs the app on their own PC, pointed at the same shared folder:

```
python -m volmarker --data "S:\FXO\VolMarker\data"
```

Or double-click `VolMarker.bat` after setting the data path in it. The app opens a browser tab at `http://127.0.0.1:18765`. If that port is taken (e.g. a second VolMarker on the same PC), it takes the next free one up to 18784; the log line `VolMarker for <user> on http://…` shows which. Another port: `--port 9000`. The app only listens on the PC itself (127.0.0.1), so the other traders can't reach it; each trader runs their own, and they share everything through the data folder.

**config.json** in the data folder is written with every default on first start; change what you need (a setting left out takes its default). If the file can't be read, every setting falls back to its default and the header shows *config.json problem* (hover for why). The usual cause is a Windows path with single backslashes: write `"S:\\Matrix\\IXCR_IHD"` or `"S:/Matrix/IXCR_IHD"`. Misspelled setting names are reported the same way.

What one trader publishes appears in the other traders' browsers within about a second. Requires Python 3.9 or newer.

**User guide:** **Help** in the top bar opens it (served by the app from `volmarker/static/guide/`: `index.html` with the screenshots beside it in `shots/`). `docs/VolMarker-guide.html` is the same guide as one file with the screenshots embedded, and `docs/VolMarker-guide.pdf` its print; some web and mail filters block the one-file HTML, but the Help page works wherever the app does. `python scripts/build_guide.py` rebuilds the one-file copy from the app's guide (`--pdf` also prints it with Chrome or Edge).

To try it with made-up demo surfaces:

```
python scripts/seed_demo.py demo_data
python -m volmarker --data demo_data
```

Tests: `python -m unittest discover -s tests -t .`

## Using it

| | |
|---|---|
| Edit a cell | Type a value. Changed ATM, RR and BF cells turn green (above the published value) or red (below), other changed cells yellow. The **Δ** columns next to ATM, RR and BF 25D/10D show the change from the published value (as shown, so put − call on favour-puts pairs); untick **Δ** above the grid to hide them (remembered per browser). Hover over a tenor for its expiry date and days to expiry. Nothing is sent until you **Publish** (Ctrl/Cmd+S). Up/Down/Enter move between tenors. Linked cells (correlation, 10D quote/factor, spread) update as you type. Esc restores the value the cell had when you entered it, a second Esc the published value. |
| 10D factors | The **lock** box above each factor column (RR and BF separately, per pair). Ticked: type the factor, and 10D = 25D × factor (10D read-only). Unticked: type the 10D quote, and the factor is calibrated as 10D / 25D (factor read-only). While unticked, moving the 25D keeps the 10D quote and recalibrates the factor. |
| Extra tenors | A pair can carry a tenor for a while on top of the standard ones, e.g. **3W** when an event falls between 2W and 1M, or 4M or 5M. On the **Setup** tab, type it under **Tenors and deltas → Extra tenors** and press **+ Tenor** (weeks, months or years: 3W, 4M, 18M). The new row starts at the ATM the curve already gives its expiry with the event weights, so adding it changes nothing until you mark it; RR, BF, spread and factors are interpolated between its neighbours. It is marked, checked, exported (Fenics `3w`, Front Arena `3wk`) and used as a pillar of the event-weight interpolation like any tenor, and shown tinted in the grid. It stays until you remove it with ×, unless you give it an end date in the box: on that date the leader app removes it with a new version, as it does with an expired skew. Adding, removing and the end date take effect when you press **Save** on Setup, like the other pair settings; marks you are editing stay in the draft. Mark the new tenor on the Surface tab afterwards. On a derived pair or a pair moving with its parent, the extra tenor's ATM is typed unless the bases or the parent carry the same tenor. At most 6 per pair. |
| Removed tenors | Standard tenors a pair doesn't need, e.g. everything beyond 2Y: pick them in **− Tenor** on the **Setup** tab (**Tenors and deltas → Removed tenors**) and **Save**. They leave the grid, the checks, the Fenics and Front Arena files and the event-weight interpolation; their history stays. **↺** brings one back, starting on the curve like a new extra tenor. A derived pair (or a pair moving with a parent) that marks a tenor its base pair has removed keeps its own ATM there, with a warning in Checks. A pair keeps at least 2 tenors; pairs marked in Excel keep all of them. |
| Extra deltas | For steep wings a pair can mark more deltas than 25D and 10D, e.g. **5D** and **1D** (or 30D inside the 25D): **Setup** tab, **Tenors and deltas → Extra deltas**, **+ Delta**, then **Save**; the new columns start at 25D × the starting factor. Each gets RR and BF columns with a factor and a lock, exactly like the 10D: locked, RR5 = RR25 × factor; unlocked, you type the 5D and the factor is calibrated. Starting factors are generic (5D: RR 2.6, BF 6; 1D: RR 4, BF 12), so check them. Extra deltas go to Fenics (`s5`, `rr5`) and Front Arena (`vol5`) after the 25D and 10D lines, show in Changes and 3D, take FMD quotes (RR5, S5, …) in the grid, Market surface and Follow market, and alert with the 10D's tolerance (25D's for deltas inside 25D). At most 4 per pair. Pairs marked in Excel keep the standard tenors and 25D/10D only. |
| Changes | Today's marks next to an earlier day's EOD, per tenor: ATM, spread, RR and BF 25D/10D (and the correlation on derived pairs), each as *Now*, *EOD* and *Δ* (green up, red down). The EOD of a day is the last version published before midnight; by default the previous business day (on a Monday, Friday's). Pick *one week ago* or any date instead. *Now* is your draft, so the Δ follows your edits before you publish. |
| 3D | The surface over delta (10P…10C) × tenor, which you can rotate. Shows mid, the Fenics surface (with skew), or *draft − published* to see your unpublished changes. Updates live while you edit. |
| Parallel shifts | Toolbar: field, amount and tenor range, then **Apply to draft**. |
| Derived pairs | ATM (in blue) = triangle(base ATMs, correlation). Type an ATM to calibrate that tenor's correlation to it; the pair then keeps running off its bases. **Move with bases** (Setup, on by default) is what keeps it running off its bases; untick it to hold the ATMs where they are while the bases move, and the correlation (grey, read-only) then shows what they imply. A derived pair can also be **Marked in Excel** or **Follow market**: its ATMs (and RR/BF) then come from there, and the correlation is always implied from them and the bases, recalculated whenever either side is published. |
| Favour puts | Tick **favour puts** next to the Risk reversal heading for pairs whose skew favours puts (e.g. USDJPY): the grid, the FMD levels, alerts and the shift toolbar then show and take RRs as put − call, so you type `1.25` instead of `-1.25`. Ticking it flips the signs on screen; nothing else changes. It is a pair setting (publish to share it with the desk); stored marks and the Fenics/Front Arena files stay call − put. |
| Skew | The Skew columns shift ATM, RR and BF in the Fenics file only. Set an expiry (or press **EOD**); when it passes, one of the running apps publishes a clean version. |
| Event weights | Weekday weights, holiday factors and additive event weights for each pair; relevant events from the Bloomberg calendar get their default weight on the right expiry automatically (see below). **Test dates**: type expiry dates (or **+ Event dates** for each upcoming event's expiry and the weekday before and after it (holidays are not skipped), or **Add range** for every Monday to Friday between two dates) to see the interpolated ATM, weighted days and forward vol, for the draft against the published version, live while you edit weights or marks. The 6-month chart shows the draft curve against the published one. **Ext bid / Ext offer** on a test date take ATM quotes from an outside platform (e.g. a tier-1 bank's single-dealer tool, for events months ahead); *vs mid* shows our level against them and *Ext fwd* the external forward vol from the row above. **Calibrate to quotes** makes our ATM follow the external quotes at a shift: on quoted tenor expiries (tagged 1W, 1M, … in the table) the shift is your mark minus their mid, between them it is interpolated linearly, and without a quoted pillar it is the shift at the first quoted date. For each two consecutive quoted dates, the event weight in between (the biggest event there, else the later date) is set so that our ATM lands on their mid plus the shift. Quoting every day of the next weeks plus the pillar dates on either side fits every day, like doing it by hand; the level stays with your ATM marks. **No negative weights** (on by default, remembered per trader) makes it a best fit: no event weight below zero, and weights change only as far as the quotes really ask, so rounding in the quotes doesn't spread weight over plain days (least squares of the vol gaps plus a small cost per weight change: 0.1 of weight counts like a 0.005 vol gap). The banner shows how close the fit got. Untick it for an exact fit to every quote, negative weights included. Review the weights and publish. |
| Last export | **Last export** (toolbar) loads the marks of the pair's current Front Arena file into the draft, e.g. after someone marked it in Excel meanwhile. 10D factors are calibrated to the file; tenors missing from it keep their values. Nothing is saved until you check the draft and publish. A new pair likewise starts from its Front Arena file if one is already in the folder (e.g. copied from the Excel exports), so its first publish rewrites the file with the same marks instead of blanking it. |
| History | Every version with its user and comment. **Restore** copies an old version into the draft. |
| Groups | Each pair has a **Group** (Setup tab, e.g. "Scandies", "GBP", "Metals"); the sidebar lists pairs by group. The group is a pair setting, the same for the whole desk. Pairs without one are under *Ungrouped*. |
| Your sidebar | Drag groups, or pairs within a group, into your own order. Click a group header to fold it (a folded group still shows its stale and ⚠ counts). This layout is personal and saved in `users/<your user>.json`, so it follows you to any PC. **Reset** in the sidebar footer goes back to A–Z. |
| Setup tab | Pair settings (mode and bases, Move with bases, spread parent, cut, DC factor, tenors and deltas, group, key pair, ATM convention, market source, Follow market, Marked in Excel, alert tolerances and tenors watched) are applied with the tab's own **Save**. Save publishes a version with the new settings on the latest marks; marks you are editing stay in the draft, and the pair's staleness clock is not reset. If someone else changed the settings meanwhile, Save stops and says so. After a save the pair opens on its Surface tab. Selecting another pair keeps the tab you are on, except Setup and History, which switch to Surface. |
| Spread parent | Setup → **Spread parent** (e.g. EURUSD for USDCHF) adds a column next to ATM: this pair's ATM minus the parent's published ATM. Type either: a new ATM updates the spread, a spread sets ATM = parent + spread. When the parent is published the spreads update and your marks stay. No parent, no column. Tick **Move with parent** to keep the spreads instead: every publish of the parent then moves this pair's ATMs (an automatic version, like a derived cross), typing an ATM recalibrates that tenor's spread, and the ATMs show in blue. `P` in the sidebar. |
| Marked in Excel | For pairs still marked in the Excel workbook: tick **Marked in Excel** in Setup and save. From then on one running app reads the pair's Front Arena export file (`excel_dir`, by default `frontarena_dir`) whenever Excel writes a newer one, and publishes it as a new version (ATM and spread from bid/ask, RR, BF, 10D). Derived crosses, spread columns, staleness and alerts all follow. This works for derived pairs too (e.g. a cross the Excel tab still marks): the ATMs are Excel's and the grid shows the correlation they imply against the bases, which moves as the bases are published. VolMarker never writes that pair's files; its marks are read-only here. If a pair that is *not* marked in Excel gets its file changed by someone else, every app raises an alert (Excel and VolMarker would overwrite each other). A file newer than the pair's latest version but holding exactly what VolMarker writes for it (e.g. written late after being blocked) doesn't count. |
| Display | **Aa** in the top bar: text size (100–140%), font (Standard; Atkinson Hyperlegible, designed for low vision and bundled with the app; Verdana or Tahoma with Consolas, standard on Windows; if the Atkinson files are missing it falls back to Verdana) and stronger contrast for grey text and grid lines. Each PC keeps its own choice, so nobody else's screen changes. ◐ toggles light/dark. |
| Sidebar | `K` = key pair, `D` = derived, `XL` = marked in Excel (red: last file unreadable; `XL?` = its file was changed outside VolMarker), `FMD`/`BBG` = follows the market from that source (green ok, grey Bloomberg stopped for the day, amber a move is held, red not updating), `skew` = skew active, `stale` = not marked within the limit (2h for key pairs, 24h for others; set in `config.json`), `!n` = number of failed checks, `⚠n` = market alerts (grey once acknowledged). |

## Market data (Fenics Market Data)

FMD is not a set of raw quotes. It is a bootstrapped, SABR-calibrated, arbitrage-free surface built from several broker desks (BGC, GFI) and real requests on multi-dealer venues such as Fenics Direct. The **FMD composite** is therefore the default reference. The individual brands (BGC, GFI, RPM) are shown as context.

A single **feed process** holds the connection for the whole desk and writes the levels to the shared folder. Every trader's app reads them from there. There are three ways to connect, all feeding the same quote book:

| `fmd.transport` | Protocol | Credentials |
|---|---|---|
| `fix` | FIXT 1.1 / FIX 5.0 SP2 over TLS 1.2, port 8935 | `sender_comp_id` + password (`FMD_PASSWORD`) |
| `webapi` | Server-Sent Events (JSON) over HTTPS, OAuth2 client credentials; `_snapshot_age` returns the last price after a restart | `webapi.token_url`, `webapi.client_id` + secret (`FMD_CLIENT_SECRET`) |
| `xml` | FMD 1.0 as fed into Fenics: every pair's surface polled from the Fenics XML poster (`RATE_FETCH` / `get_vols`, scenario `fenicsVols`), as the Excel query `fetchFenicsVols` does. Quotes show as brand `FMD1` | `xml.url` (the pricing server, e.g. `http://<host>:8500/pricing`; empty = `weights_export.fenics_url`), `xml.username` + password (`FENICS_PASSWORD`) |

```
python -m volmarker.fmd feed --data "S:\FXO\VolMarker\data"                      # real FMD, transport from config
python -m volmarker.fmd simulate --data demo_data [--transport webapi]             # stand-in FMD server
python -m volmarker.fmd feed --data demo_data --sim 127.0.0.1:8935                 # FIX feed from the simulator
python -m volmarker.fmd feed --data demo_data --transport webapi --sim 127.0.0.1:8936
python -m volmarker.fmd simulate --data demo_data --transport xml                 # stand-in Fenics XML poster
python -m volmarker.fmd feed --data demo_data --transport xml --sim 127.0.0.1:8937
```

**FMD 1.0 (`xml`):** the usual way is the **Fenics login** button at the top of the app: type your Fenics user and password. How often to fetch is the **every … s / min** field next to it (default 5 min, at least 10 s); change it at any time, e.g. to 30 s around an event, and it applies at once (switching the unit converts the number shown). That VolMarker then runs the feed itself until you log out or close it; the login is kept in memory only, never saved, and is also used by **Send weights** when you leave its password empty. Click the button again to log out. Only one feed runs per data folder, so a login is refused while another feed is alive. There is no stream, so the whole surface (ATM, 25D/10D RR and strangles, ON to the longest tenor) is fetched again every interval (`xml.interval`, 300 s, for the command-line feed), one request per pair (`xml.pairs`, empty = every pair in VolMarker). Fenics answers in decimals (0.0605 for 6.05), so vols, RRs and strangles are multiplied by `xml.scale` (100), as the Excel workbook does. Fenics' ATM is taken as `xml.atm_type` (DNS). A pair Fenics has no vols for is not asked again every round but once an hour (`xml.retry_missing`, 3600 s); the Fenics button lists them. The feed shows as down only when no pair answers. Fenics' `get_vols` has a bid/offer for the ATM only: RRs and strangles come as mids, so the grid shows them as `mid` and never flags a mark as outside them (FMD 2.0 sends bid/offer for those too). To see exactly what Fenics answers, set `xml.raw_dir` (e.g. `"exports/fenics_vols"`): the last answer per pair is then kept as `<PAIR>.xml`.

The WebAPI uses the bank's HTTPS proxy from `HTTPS_PROXY`. A proxy that inspects TLS needs its CA certificate in `webapi.ca_file`.

- **Settings:** the `fmd` section of `config.json` holds the host (UAT by default), `sender_comp_id`, an optional `session_qualifier`, `product` (`fenicsMdFxo`) and extra `filters`, e.g. `[[16999, "EUR"]]`.
- **Password:** never stored in the shared folder. Set the `FMD_PASSWORD` environment variable, or point `fmd.password_file` at a file on the feed PC.
- **One feed per folder:** a second feed refuses to start while the first one is alive. The feed reconnects automatically with back-off.
- **In the grid:** broker bid/offer appears under ATM, 25D/10D RR and 25D/10D BF. A red bar on the left means the mark is outside the broker range. A red frame means an active market alert (see below).
- **Taking levels:** click a broker level to put its mid in the draft. **Market mid** does one field over a tenor range; **Market surface** takes ATM, 25D/10D RR and BF over the range. With a locked 10D factor, taking the 10D recalibrates the factor. Nothing is published automatically.
- **Brokers:** *Auto* uses the FMD aggregate first, then FMD1 (FMD 1.0 from Fenics), BGC, GFI and RPM. *Best of brands* uses the highest bid and lowest offer. A single brand can also be picked.
- **ATM:** broker ATM is matched to the pair's ATM convention (Setup tab, DNS or ATMF). A `*` means only the other convention was quoted.
- **Dailies (1D–14D):** shown in the *Event weights* tab against your weights. A market daily's forward variance divided by a normal day's is that day's weight. **Calibrate event weights to dailies** writes the implied event weights inside the 14D window into the draft, keeping weekend and holiday factors and naming events from your event list or calendar.
  - The normal-day reference is taken per segment between marked tenors (ON→1W, 1W→2W, …), because the interpolation only uses weights relative to each other within a segment. Differences in vol level between tenors therefore don't show up as fake events.
  - An event lands on the first daily expiry that contains it.
  - Dailies follow the FXO convention: "ND" = today + N calendar days, rolled off the weekend (`fmd_daily_basis`: "calendar"; holidays are expiries too). Dailies that share an expiry, e.g. over a weekend, collapse into one.
- **Audit:** every manual publish stores the broker mids at that moment (`market_at_publish`) in the history.
- **Market history:** the leader app records the FMD quotes every `market_record.interval_min` (5) into `market_history/YYYY-MM.jsonl.gz`, for analysis (see below). Only quotes that changed since the last round are written, and each day starts with a full set. `brands` picks which to keep (FMD, FMD1 and BBG by default); `interval_min: 0` switches it off. A round takes a few milliseconds; expect roughly 0.5–1.5 GB a year for 90 pairs, depending on how much the market moves.
- **Quote age:** quotes older than `market_stale_minutes` (default 30) are shown faded and skipped by **Market mid**.

## Bloomberg

Pairs whose **Market source** in Setup is Bloomberg get their market levels from Bloomberg. One VolMarker fetches them for the desk, like the Fenics login: click **Bloomberg** in the top bar on a PC with a Bloomberg Terminal and Bloomberg's `blpapi` package (`pip install --index-url=https://blpapi.bloomberg.com/repository/releases/python/simple/ blpapi`; it connects to the Terminal's Desktop API at localhost:8194). It writes `market/bbg/<PAIR>.json` and `market/_status_bbg.json`, which every app reads.

- Only Bloomberg pairs are fetched, as often as the interval field next to Fenics login (the same as FMD 1.0, e.g. every 5 min), every tenor and delta: `EURUSDV1M BGN Curncy`, `EURUSD25R1M BGN Curncy`, `EURUSD25B1M BGN Curncy` (`bbg.tickers`, `bbg.source`, `bbg.pair_source`). An inverse pair (NOKCHF) is fetched as the standard pair (CHFNOK) and its RRs flipped as FMD's are. FMD keeps fetching Bloomberg pairs too, and the leader records both (`market_record.brands`).
- The grid and alerts take Bloomberg first and FMD where Bloomberg has no quote. Follow market takes Bloomberg only.
- For the Terminal's download limits a run stops itself at the next of `bbg.stop_at` (18:00 and midnight, `calendar_tz`). Anyone can start it again at once (staying late: it then runs until midnight); the first one in next morning starts it for the day. Closing that VolMarker stops it too.
- **Command window** (on the PC running it), as for FMD: `Bloomberg: started by …, fetching every 300 s, stops at 18:00`, then `Bloomberg live: N pairs` and `Bloomberg poll: N pairs (M tickers)` every round. If the Terminal stops answering: `Bloomberg interrupted: <why> (N pairs not updated)`, once, and `Bloomberg live again: N pairs` when data comes back. A pair Bloomberg has nothing for (e.g. a wrong ticker) is named once. While no ticker gets data, every app shows Bloomberg as down, and Bloomberg pairs fall back to FMD as when it is stopped.

## Market mode (Follow market)

Tick **Follow market** in a pair's Setup tab and save. From then on, a feed process publishes the mids of the pair's **market source** (Setup: FMD or Bloomberg; only that source, never a mix) for ATM, 25D/10D RR and 25D/10D BF on its own. The FMD feed and the Bloomberg feed each run a follower; the first claims `market/_follow.json` and the other stands by until its heartbeat goes stale. The pair goes through the normal publish, so the Fenics and Front Arena files, derived crosses, history and journal all follow. This suits pairs you don't want to mark by hand, or quiet hours.

- **You keep:** spread, skew and event weights. The market fields are read-only (pink) in the grid. Editing the spread or skew while the feed publishes is not a conflict: your publish keeps your edits and takes the feed's levels. The same applies to a derived cross whose base just moved.
- **When it publishes:** when any mark has moved at least `follow.min_change` (0.05) since the last version, and at most every `follow.min_publish_interval_s` (15 s) per pair. The history comment names the biggest move, e.g. `FMD: 1W ATM -0.06 (+3 more)` (`Bloomberg: …` for a Bloomberg pair).
- **Jump guard:** a move bigger than `follow.max_jump` (ATM 1.0, 25D RR 0.75, …) is held back. It is taken only if it is still there after `follow.jump_confirm_s` (60 s). Meanwhile the pair is amber and an alert says what is held.
- **No fresh quote:** marks whose quote (from the pair's market source) is older than `market_stale_minutes`, or quoted only in the other ATM convention, keep their last value. The status bar above the grid counts them.
- **Feed down:** nothing is published, so Fenics keeps the last levels. The pair turns red, is flagged stale, and every app raises an alert. In `bbg.quiet_hours` (18:00 to 07:00) a Bloomberg pair keeps its levels without an alert while Bloomberg isn't running (its tag turns grey); outside them, Bloomberg not started or stopped by hand alerts as a feed down does.
- **10D:** FMD quotes the 10D directly, so on a following pair the 10D is the input and the factor is shown for information only. When you untick Follow market, a factor lock that can't hold the current values (factor ≤ 0) is unticked as well.
- **Taking it back:** untick Follow market and save. The current levels become your marks.
- **Derived pairs** can follow too. FMD then sets the cross's ATMs, and the correlation shown is the one they imply against the bases, recalculated on every publish of the cross or a base. Move with bases has no effect while it follows. A cross that doesn't follow runs off its bases, which may themselves follow FMD.
- The follower runs inside `python -m volmarker.fmd feed`. Use `--no-follow` to run the feed without it. Its state is in `market/_follow.json`.

## Market alerts

Every app compares the **published** mids (not the draft, and without skew) of every pair with FMD, and raises an alert when they drift apart:

- **Rule:** `|our mid − FMD mid| > tolerance` (`alerts.basis: "mid"`). With `"range"`, the distance outside the FMD bid/offer is used instead.
- **Tolerances:** `alerts.tolerance` sets the default per mark (ATM 0.25, 25D RR 0.20, 10D RR 0.40, 25D BF 0.10, 10D BF 0.25). It is scaled at the short end by `alerts.tenor_scale` (ON ×2, 1W ×1.5, 2W ×1.25). Each pair can override the tolerances or mute its alerts in the Setup tab, or mute only its RR and BF alerts and keep the ATM ones (e.g. where the market source has mids only for the smile).
- **No flapping:** a breach must last `alerts.confirm_s` (20 s) before it alerts, and it clears only once the gap is below 80 % of the tolerance (`clear_ratio`).
- **Where alerts show:** the ⚠ button in the top bar (red when some are not acknowledged), the tab title, `⚠n` in the sidebar, red frames in the grid, and optional desktop notifications (tick them in the alert panel; a click opens the pair).
- **Ack:** mutes an alert (per trader) until it clears, or until the gap grows by another full tolerance.
- **Derived crosses** are checked against the FMD cross quote as well, so a stale correlation shows up as an alert.
- **Following pairs** don't get deviation alerts. They get "not updating" and "move held" alerts instead.
- **Tenors watched (per pair, for everyone):** in Setup, **Tenors watched** from/to limits the pair's alerts to a range, e.g. 1W to 1Y (the auto-quoted range). Saved with Save (`alert_tenors`); *No limit* on either end by default.
- **Your own switches:** **My market alerts on** in the alert panel turns all your market alerts off or on, and **Mute this pair's market alerts for me only** in a pair's Setup mutes it for you (the panel lists them, ✕ unmutes). Both save at once in `users/<you>.json` under `alerts` and follow you to any PC. Follow market and file-changed alerts are not affected.
- **Log:** one app keeps a log of every raised and cleared alert in `alerts/<date>.jsonl`, on the desk settings whatever the traders' own ones.

## Shared folder layout

```
data/
  config.json                 export folders and staleness limits
  journal.jsonl               change feed that all running apps read
  pairs/<PAIR>/history.jsonl  every version of the pair, append-only (audit trail)
  pairs/<PAIR>/archive/YYYY-MM.jsonl.gz  older versions by month (see Archive)
  calendar/holidays.csv       ccy,date
  calendar/events.csv         ccy,date,description
  exports/fenics/<CCY1><CCY2>volsurface.txt      quoted surface (ATM bid/offer, RR/BF mids)
  exports/frontarena/<CCY1><CCY2>volsurface.txt  mids
  exports/dc_spread/<CCY1><CCY2>spreads.txt      DC spread file (pairs with a DC factor)
  exports/history/<CCY1><CCY2>_<date>_<time>.csv copy of the Fenics file per manual publish
  market/<PAIR>.json          broker quotes written by the FMD feed
  market/_status.json         feed connection state and heartbeat
  market/bbg/<PAIR>.json      Bloomberg quotes (pairs whose market source is Bloomberg)
  market/_status_bbg.json     Bloomberg feed state and heartbeat
  market/_follow.json         market-mode follower state per pair
  alerts/<date>.jsonl         alert log (raised / cleared)
  users/<user>.json           each trader's own sidebar order, folded groups, test dates, alert switches
  calendar/event_defaults.csv relevant events with default weights (+ .log.jsonl)
  calendar/bloomberg/<CCY>.json  last Bloomberg ECO import per currency
  exports/weights/            Fenics message copy, FA_FX and FA_WS event files; weights_sent.jsonl
  locks/                      short-lived lock files; leader.json (which app is the leader)
```

**Several PCs on one share.** Every app works on the same folder, so:

- **Locks.** A publish holds the pair's lock file while it writes. A lock is taken over as abandoned only after this PC has seen it unchanged for 30 s, or when it is over 5 minutes old, never by comparing the file server's time with the PC's. An app only ever removes its own lock.
- **Heartbeats.** The FMD feed, the Bloomberg feed, the follower and the leader app write a heartbeat into their status file. Whether one is running is judged by whether its heartbeat keeps moving, timed by the PC that is looking, so PCs whose clocks differ still agree. Before starting a feed (Fenics login, Bloomberg, the FMD feed), the app watches the other feed's heartbeat for up to 3 seconds if it can't tell yet.
- **Clocks.** Each app and the FMD feed compare the PC's clock with the file server's when they start. If they differ by more than 5 seconds, the header and the command window say so; times shown on that PC (quote ages, version times) can be off by that much.
- **Partial writes.** A version another PC is still appending is not read until it is complete, and a damaged journal line is skipped (with a warning) instead of stopping the change feed.

**Archive.** Every publish adds a full copy of the surface (4–6 KB) to the pair's `history.jsonl`. Once a day the leader app moves whole months older than `archive_keep_days` (default 90; 0 switches it off) into `pairs/<PAIR>/archive/YYYY-MM.jsonl.gz`, compressed to about a tenth. Nothing is deleted: the History tab, the Changes tab's EOD and conflict checks read the archive where the recent file ends, and `history.jsonl` always keeps the latest version. The month file is written and read back before `history.jsonl` is shortened, so an interrupted run leaves a version in both places (read once, merged on the next run), never in neither. To look at an old month by hand: `gzip -dc 2026-07.jsonl.gz` or 7-Zip. `journal.jsonl` and the CSV copies in `exports/history` are not archived: every running app reads the journal by position, and the CSVs keep the macro's folder layout.

Every publish writes the vol files in the layout of the Excel marking workbook (VOL_PUBLISHER). Point the folders in `config.json` at what the macro used:

| File | `config.json` | Macro folder | Content |
|---|---|---|---|
| `<CCY1><CCY2>volsurface.txt` | `frontarena_dir` | the export folder (also where pairs marked in Excel are read from, unless `excel_dir` is set) | `vol,EUR,USD,1mo,<ATM bid>,<ATM ask>`, then `vol25`/`vol10` `strangle`/`riskreversal` mids. Pure mids, never skewed. Tenors `1d 1wk 2wk 1mo … 1yr … 5yr`. |
| `<CCY1><CCY2>volsurface.txt` | `fenics_dir` | `…\FENICSVOLS\` | `vol,atm\|s25\|rr25\|s10\|rr10,EUR,USD,1m,<bid>,<ask>`, quoted surface (skew included). RR and BF go out with bid = ask = mid, since Fenics only uses the mid. Tenors `1d 1w 2w 1m … 1y … 5y`. |
| `<CCY1><CCY2>spreads.txt` | `dc_spread_dir` | `…\DC_SPRD\` | `1m,<ATM spread × 0.5 × DC factor>`, only for pairs with a **DC spread factor** of at least 0.01 (Setup). |
| `<CCY1><CCY2>_yyyymmdd_hhmmss.csv` | `history_dir` | `…\History\` | A copy of the Fenics file for every manual publish, as the macro made. Not for automatic versions (FMD feed, derived and parent follow-ups); the pair's history keeps every version anyway. Set `history_dir` to `""` to switch the copies off. |

Front Arena knows some currencies under another code: `frontarena_ccy` in `config.json` (default `{"CNH": "CNY"}`) renames them in everything that goes to Front Arena, i.e. the vol file's name and lines (USDCNH → `USDCNYvolsurface.txt`, `vol,USD,CNY,…`) and the FA_FX/FA_WS event files, and is used when reading those files back (pairs marked in Excel, Last export). Fenics keeps CNH.

Some surfaces go to Fenics under a second name too: `fenics_copies` in `config.json` (default `{}`) maps a pair to the extra names, e.g. gold in grams besides troy ounces:

```json
"fenics_copies": {"XAUCHF": ["XGOCHF"], "XAUEUR": ["XGOEUR"]}
```

Every write of XAUCHF's Fenics file then also writes `XGOCHFvolsurface.txt`, the same lines with XAU replaced by XGO (a change of units scales spot by a constant, so the vols are the same). There is no Front Arena, DC-spread or history copy. **Send weights** on XAUCHF also posts the weights to Fenics as XGO/CHF (XAU's events and holidays under the copy's codes) and keeps `XGOCHF_weights.xml`; the send only counts as OK when both are accepted. The copies are rewritten from the latest published version when VolMarker starts and whenever the setting changes, so a stale copy doesn't wait for the next publish. A copy whose name is a pair VolMarker marks itself, or that is not a pair, is left out (logged). Pairs marked in Excel get no copy from VolMarker: Excel writes its own.

Numbers are written like VBA (up to 15 significant digits), and lines end in CRLF. Files are written under a temporary name and then renamed, so the readers never see a half-written file. If a file is blocked (Windows: another program has it open), the version is still saved and announced, the command window says "saved, but its export files could not be written (retrying)", and the app writes the files again every few seconds, from the pair's latest version.

## Event calendar and event weights

The weights follow the desk's Excel weight workbook and Fenics:

    day weight = weekday weight x holiday factor(ccy1) x holiday factor(ccy2) + events

with seven weekday weights per pair (e.g. Mon 1.05, Tue-Fri 1, Sat/Sun 0) and a holiday factor per currency (e.g. 0.4) that applies on that currency's holidays. Older records with weekend factors are read as weekday weights.

**Bloomberg import.** In the *Event weights* tab → *Event calendar*, **Import Bloomberg calendar…** takes an ECO export saved as .xlsx (one file per currency or region; eurozone country codes all count as EUR). The preview lists every distinct event with its ticker, relevance, next release and release times. Tick the relevant ones and set their default weight, then **Import with this selection**. The file replaces the previous import of that currency (`calendar/bloomberg/<CCY>.json`). The whole file is kept, so ticking another event later on the list needs no new import. Releases with only a date range are left out until Bloomberg gives a day.

**Relevant events.** Only events on the list (`calendar/event_defaults.csv`: ccy, event, weight, ticker) get a weight. The list is the desk's, shared by every pair; the *Event calendar* card shows the events of the selected pair's two currencies (and those for any currency), and **All currencies** (remembered per trader) shows the whole list. An event matches on its ticker, or on its name; outside the home country the name carries the country code, as in the Excel workbook ("GE IFO Business Climate"). To start from the workbook's list: `python scripts/import_excel_weights.py "Events USD.xlsm" --data <folder>`.

**Migrating from the workbook in one go.** `python scripts/migrate_excel_weights.py "Events USD.xlsm" --data <folder>` does all of it: the *Event weights* sheet becomes the relevant events, *Holidays* (every currency) and the pair sheets' holidays go into `calendar/holidays.csv`, *Event dates* into `calendar/events.csv` (its dates are already expiry dates), and each pair sheet into that pair's weights (as below). On its own it only reports what each step would add, and compares each pair with the workbook as the calendar will be after the import; `--apply` writes and publishes. Nothing is removed: events already on the list keep their weight unless `--replace-events`, holidays and dated events are added only where missing, from today on, and a dated event that a Bloomberg import already has is left out so it doesn't count twice. `--pairs` and `--all-dates` work as below. Running it again changes nothing.

**From the workbook's pair sheets.** `python scripts/import_excel_pair_weights.py "Events USD.xlsm" --data <folder>` reads each pair sheet (EURUSD, USDCHF, …): weekday weights, holiday factors and the event weights per date. On its own it only reports what would change, and the dates where VolMarker's weights would still differ from the workbook's; `--apply` publishes. By default only the dates with an Override in Excel become the pair's own weights, and the rest keep coming from the desk defaults; `--all-dates` copies every date's Excel weight, an exact copy of the sheet. `--holidays` adds the workbook's holidays that the calendar lacks, `--pairs EURUSD,USDCHF` limits the import. The pairs must be set up first.

**Which expiry an event weighs on.** Bloomberg times are in the terminal's time zone (`calendar_tz`, Europe/Zurich). Each pair has an **Expiry cut** in Setup (NYC 10:00 New York, TOK 15:00 Tokyo; more in `config.json` → `cuts`, e.g. `"WAR": {"tz": "Europe/Warsaw", "time": "11:00"}`). A cut can have another time on some weekdays: `"TLV": {"tz": "Asia/Jerusalem", "time": "15:00", "times": {"Fri": "12:00"}}`, so a release on a Friday between 12:00 and 15:00 Tel Aviv weighs on Monday's expiry. An event weighs on the first weekday whose cut is after the release (options expire on holidays too; only Saturdays and Sundays are no expiry), so FOMC at 14:00 New York on Wednesday weighs on Thursday's expiry, while the ECB at 14:15 Frankfurt (08:15 New York) weighs on the same day. Daylight-saving gaps between Europe and the US are handled. Manual events without a time (`calendar/events.csv`, e.g. elections) weigh on their own date. A holiday doesn't move it: a EUR release at 08:00 on 11 Nov 2026 (Veterans Day, a USD holiday) weighs on the 11th for EURUSD too.

**Per pair.** The events table shows each expiry with its release time, currency, the default weight and the weight used. Events of the two currencies on one expiry are separate rows, and go to Fenics as separate events, each named after its currency's event with the biggest default weight that day. Front Arena takes one event per day: FA_FX and FA_WS get the day's weights added up, under the currency and name of the biggest event. Weight 0 switches an event off for the pair but it is still sent to Fenics and FA_FX, so Fenics shows what is coming each day (FA_WS gets one weight per day and skips zeros). **Calibrate to quotes** and **Calibrate event weights to dailies** find one weight per day: all of it on the currency with an event when only one has one, otherwise half to each, so the day keeps a row per currency (each named after its own currency's event that day, never the other's, or FMD daily / Dummy). Events saved before this, without a currency, are split the same way when the pair is opened. Several events of one currency on one expiry add up, and the biggest names the row (hover over the Σ for the breakdown). Typing a weight overrides the default for that pair (↺ goes back); 0 switches it off but keeps it in Fenics and FA_FX. **✕** deletes an event for that pair (a desk default for that pair only): it leaves the curve and is no longer sent to Fenics or Front Arena, but it is kept with its weight, including one you had typed. **Show deleted** lists the pair's deleted events, struck through, and **↺** brings one back as it was (both take effect when you publish). Past events leave the pair every morning (the leader app, after writing the day's events table); **Remove past** does it at once. **+ Event** adds a one-off: an empty row at the top, where you type the date, currency, description and weight yourself (no prefilled values to forget to change); Publish stops until they are filled in or the row is removed. Hover over a release time for how it maps to the expiry: the release in the cut's time zone (24-hour), before or after the cut, and any weekend it rolls over. **Calibrate to dailies** writes market-implied weights the same way.

**Send weights.** **Send to Fenics & Front Arena** sends the published version, as the workbook's macro does:
- Fenics: one `gfi_message` (`load_events` / `WEIGHT_FEED`) posted as `xml=…` to `weights_export.fenics_url` + `/xmlposter` (empty: the FMD feed's `fmd.xml.url`; a pasted `/xmlposter` is not doubled). It carries the weekday weights, the holiday base weights (FirstCcy = ccy2, SecondCcy = ccy1) and the events. An event on a holiday of its own currency is sent as a holiday weight `h + w / (weekday x other holiday)`. Fenics lists events in a calendar per currency, not per pair, so on a pair whose Expiry cut (Setup) is not NYC, e.g. USDCNH on TOK, an event the cut moves to another expiry than the NYC pairs give it is filed under the pair's other currency: NFP (Friday 08:30 New York, Monday's TOK expiry) goes to Fenics as `USD Change in Nonfarm Payrolls (TOK)` under CNH on Monday, merged with any CNH event that day. When only some of a day's releases moved, the weight is split in proportion to their default weights. The weights are the same; the USD calendar then lists each USD event once. Front Arena gets the events as they are. `weights_export.cut_events_other_ccy: false` in `config.json` switches this off, e.g. should Fenics apply cuts itself one day. User and password are asked each time; the password is passed on and never stored. A copy of the message without the password is kept in `exports/weights/fenics/`. A pair with `fenics_copies` (see Vol exports) is also sent under each copy's name.
- Front Arena: `FA_FX/<CCY1><CCY2>_events.txt` (ccy,date,event,weight: one line per expiry, both currencies' events added up and named after the biggest, as Front Arena takes one event per day) and `FA_WS/…` (moved to the business day before, weight (w + base) / base). Folders and date format in `config.json` → `weights_export` (default yyyy-mm-dd: the macro wrote the PC's regional format, which was yyyy-mm-dd on the desk PCs in Oct 2026 and dd.mm.yyyy on an earlier send).
- Every send is logged in `exports/weights_sent.jsonl`; the card says when weights, defaults or the calendar changed since the last send.

## Analysing the history

The desk's vol history is kept as flat tables for Excel, Python or R in `analysis_dir` (default `analysis` in the data folder; `""` switches it off). Days and months are local days in `calendar_tz`.

| File | Content |
|---|---|
| `marks/YYYY-MM.csv.gz` | Every snapshot of the month, one row per snapshot and tenor: UTC and local time, pair, tenor, the tenor's expiry on that day, ATM mid/bid/offer, spread, 25D/10D RR and BF, source, user and version, and `wings` with a pair's extra deltas (`rr5=-1.2;rr1=-2.4;bf5=0.9;bf1=2.1`). Extra tenors are rows like any other. A month file begun before the `wings` column existed keeps its columns until the month ends |
| `marks_eod/YYYY-MM.csv.gz` | Each pair's last snapshot of every day |
| `atm_eod_wide/YYYY-MM.csv.gz` | The end-of-day ATM mid with one column per pair and tenor, the starting point for correlations |
| `market/YYYY-MM/YYYY-MM-DD.csv.gz` | The day's recorded FMD quotes (tenor, mark, ATM type, brand, bid, offer, mid, quote time), changes only; `full_set` = 1 on the day's first set |
| `events/YYYY-MM/YYYY-MM-DD.csv.gz` | The event weights in force at the end of the day, for every pair and expiry from that day on: currency, event, release time, desk-default weight, weight used, `status` (`default`, `override`, `own`, or `deleted` with the weight it had) and the pair's version. Built from each pair's last version of the day, the relevant events list as it was then and the current Bloomberg calendar. Starts on the first morning the leader runs it; not back-filled, since the defaults of past days can't be told for sure |

- **Every morning** the leader app appends each finished day (normally yesterday; missed days are caught up) to its month's files, rebuilds the month's wide table and writes the day's market and events files. Then it removes each pair's own events on expiries before today (deleted ones too) with a version per pair (source `event-prune`), so the tables keep them and the pairs don't; a trader's later publish doesn't bring them back. It only adds to the month files; their sizes are kept in `_state.json`, so a run cut off halfway is cut back and redone the next morning.
- **Back-fill, once:** `python scripts/export_history.py --data <data folder>` writes everything up to yesterday in the same layout, including the dated Fenics copies `<PAIR>_yyyymmdd_hhmmss.csv` from the Excel years (`--legacy <folder>`, default `history_dir`). Those copies are read as mids since they had no skew, their time stamps as the PC's wall clock in `calendar_tz` (or `--tz`), and only from before the pair's first VolMarker version. Running it again rewrites the months it covers, e.g. after adding old files.
- RRs are call − put in the pair's own terms: an inverse pair's Fenics RRs are flipped back by its current Inverse setting.
- Only the history is read; nothing else in the data folder changes.
- **Percentiles of today's marks:** `python scripts/percentiles.py --data <data folder>` puts each pair's latest published ATM, 25D/10D RR and BF in the context of its own end-of-day history (`marks_eod`): the percentile rank (0 = lowest seen, 100 = highest, ties count half), flagged ▲/▼ beyond the 10th/90th (`--extremes`), then a list of the extremes. `--lookback` 3M, 1Y (default), 2Y or `all` (or `--from`); `--pairs EURUSD,USDJPY`; `--tenors 1W-1Y` or `1M,3M,1Y`; `--csv` writes every row with min, 10/25/50/75/90th and max for Excel. A pair has rows only on days it was republished, so its marks are carried forward over weekdays (`--no-fill` uses only the days it changed); fewer than `--min-obs` (20) days shows no percentile. Only reads.
- **Cross smiles from the legs (research):** `python scripts/cross_smile_backtest.py --data <data folder>` rebuilds every cross whose two legs are marked (EURCHF from EURUSD and USDCHF; `--via USD,EUR` adds e.g. NOKSEK from EURNOK and EURSEK) from the legs' smiles, every day and tenor in `marks_eod`, and compares the RRs and BFs with the desk's marks. Three variants: one flat correlation (the baseline), a shared-stress model fitted to the cross, and the shared-stress model with its parameters taken from the other crosses, which is what a cross with no market (CHFZAR) would get. It writes a CSV and prints the errors and how stable the fitted parameters are. The model is in `volmarker/crosssmile.py`; the app doesn't use it. Takes roughly 0.1 s per cross, tenor and day on each CPU core; `--step 5` or `--from` keep a first run short.

## Conventions and maths

- Vols are in percentage points. RR10 = RR25 × 10D factor, and BF10 likewise.
- Butterflies are broker strangles, both in the marks and in FMD (`S25`/`S10`), so they compare one to one. The 3D view's ATM + BF ± RR/2 smile is therefore an approximation, for display only.
- Fenics ATM bid/offer = quoted mid ± spread / 2, where quoted mid = mid + skew.
- Triangle: cross = base1^s1 × base2^s2 and σ² = σ1² + σ2² − 2·ρ·σ1·σ2, with ρ the **triangle correlation** as in the desk's Excel workbook, whichever way the bases are quoted; for example, EURCHF from EURUSD and USDCHF has a strongly positive ρ. The orientation signs s1 and s2 are worked out from the currencies. Versions saved before this convention held the correlation of the bases as quoted (−s1·s2·ρ) and are converted when read.
- Day weights: weekday weight × the holiday factor of each currency with a holiday that day (0.4 × 0.4 on a holiday of both), plus the event weights. Total variance is interpolated linearly in weighted time between the marked tenors, as the Excel weight workbook does.
- Expiry dates of the tenors, as the market (and the workbook's `fx_option_expiry`): spot is 2 spot days on (1 for USDCAD, USDTRY, USDRUB), skipping weekends and holidays of the pair's currencies other than USD and ILS; the value date must be a weekday and no holiday of either currency or of USD (crosses too), else it moves on. ON/1D is the next weekday and 1W/2W are 7/14 calendar days, holidays or not. For months and years the delivery is spot + the period as for FX forwards (modified following, end of month), and the expiry is the delivery stepped back by the spot days; it may fall on a holiday. Metals settle on the calendar of their loco: gold and silver (XAU, XAG) loco London on the GBP holidays, platinum and palladium (XPT, XPD) loco Zurich on the CHF holidays, in place of a calendar of their own. Missing holidays in `calendar/holidays.csv` therefore move expiries too.
- Checks: missing ATM, non-positive bid, calendar arbitrage (total ATM variance decreasing between tenors), and a correlation outside [-1, 1] when calibrating.

## Not done yet

- Testing against the real FMD UAT (needs a SenderCompID, a password and a firewall opening to port 8935). The WebAPI subscribe path and its JSON field names are still assumed
- Tuning the defaults with the desk: alert tolerances, the follower's thresholds and jump limits, `propagation.min_corr_change`, and the cost of a weight change in *No negative weights*
- ATM spread on Follow market pairs: from FMD's bid/offer, or the trader's own spread (today)
- Wing vols in the 3D view: a proper conversion of broker strangles to smile vols (needs forwards and per-pair delta conventions)
- Derived RR/BF for crosses (marked by hand for now, as in Excel; `scripts/cross_smile_backtest.py` tests a model for them on the history)
- Inventory-driven skew (needs positions from Front Arena)

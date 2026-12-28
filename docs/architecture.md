# Architecture

The module has two halves, as every MagicMirror module with a backend does:

- **Front end** — `MagicMirror-air-raid-monitor-ua.js`, runs in the browser of the mirror. Polls for data, works out which regions to paint and renders the SVG map with a legend.
- **node_helper** — `node_helper.js`, runs inside the MagicMirror server (Node.js). Adds two HTTP routes to MagicMirror's Express app and fetches the data upstream, so the browser never talks to the API or the server directly.

```
browser (front end)                     MagicMirror server (node_helper)              upstream
───────────────────                     ────────────────────────────────              ────────
fetch /regions  ── headers ──▶  GET /regions ─ disk cache (7 days) ─┐
fetch /alerts   ── headers ──▶  GET /alerts  ───────────────────────┼──▶ direct: https://api.ukrainealarm.com/api/v3/{alerts,regions}
     ▲                              │  X-Data-As-Of                  └──▶ relay:  {relayUrl}/{alerts,regions}  (ETag / 304)
     └────── JSON + X-Data-As-Of ◀──┘
```

## Two data sources

The front end decides the source and tells the node_helper with request headers on every call — there is no handshake over socket notifications, so several module instances with different sources can run side by side.

| | Direct (`apiKey`) | Relay (`relayUrl` + `relayToken`) |
|---|---|---|
| Headers from the front end | `Authorization: <apiKey>` | `X-Relay-Url: <relayUrl>`, `X-Relay-Token: <relayToken>` |
| Upstream | `https://api.ukrainealarm.com/api/v3/alerts`, `/regions` | `{relayUrl}/alerts`, `{relayUrl}/regions` |
| Minimum / default `updateInterval` | 90 s | 10 s |
| Conditional requests | no | `If-None-Match` with the last `ETag`; `304` reuses the cached body |
| Timeout | 30 s | 8 s |
| Freshness (`X-Data-As-Of`) | time of the fetch | `X-Relay-Synced-At` from the server, else time of the fetch |

A set `relayUrl` wins over `apiKey`; the API key is then never sent anywhere. With neither set, the module logs an error at start and every request fails with `403`.

`relayUrl` is validated by the node_helper: it must be an `http(s)` URL without `?` or `#` (else `400`, even if a cached regions tree exists, so a typo does not go unnoticed). Trailing slashes are dropped before the endpoint path is appended.

The routes are on MagicMirror's own server, so they inherit its `ipWhitelist`. `configuredSource()` accepts only the values of a module in `config.js` and answers `403` to anything else, so a page client cannot make the mirror send requests to other addresses. With MagicMirror's `hideConfigSecrets` the browser gets placeholders such as `**SECRET_KEY**` instead of the key; the node_helper recognises them and uses the real values.

### Why the intervals

The UkraineAlarm API allows roughly one request per minute per key and rejects faster polling (it answered `401` to a second request within seconds). Hence one API request per cycle (no `/alerts/status` pre-check) and 90 s with a safety margin. A relay serves any number of devices and answers unchanged data with a tiny `304`, so 10 s is fine.

## Update cycle (front end)

`start()` → `loadAirRaidData()` and a `setTimeout` loop every `updateInterval`:

1. `loadRegions()` — only if there is no regions tree yet or it is older than 7 days. Builds three lookups from `/regions` (see [Data model](data-model.md#lookups-built-from-regions)).
2. On the very first load only — show the loader over the map.
3. `fetchLocal('/alerts')` — one request. On success: store the alerts, `dataAsOf` = `X-Data-As-Of` (or now). On error: log it and keep showing the last data.
4. Re-render (`updateDom()`) only when something visible changed: first load, new alert data, the regions tree just arrived (the oblast map is grey without it), the out-of-date notice appeared, changed or went away, or `nightMode` began or ended.

## How the map is coloured

`mapDetail` picks one of two maps. Both turn alerts into CSS: a generated `<style>` block lists selectors per status, using the same classes as the legend.

### District map (`mapDetail: 'districts'`, default)

`getAlertedShapes()` looks up a shape for every entry with an alert and paints exactly that region in the colour of its level:

1. A community with a shape in `public/ua-communities.json` → its path is inserted into the `air-raid-communities` layer. Only alerted communities are in the page, since there are ~1500 of them.
2. An oblast → `[data-oblast="<id>"]`, which selects all shapes of the oblast in `public/ua-districts.svg`; a district → `[data-region="<id>"]`.
3. A region without a shape (e.g. added to the API after the map was built) → its nearest ancestor with a shape is painted `partial`. This is the only use of the regions tree here, so the map works before `/regions` has loaded.

The level (`getAlertLevel()`) is `red` if any alert of the entry has a `Red` level, else `yellow`. `INFO` alerts are ignored, and a missing or unknown level counts as `red`. Where alerts overlap, red wins: its CSS rule comes last, and a yellow community inside a red district or oblast is drawn red.

Details of the shapes:

- Zaporizhzhia (`564`) and Kharkiv (`1293`) are drawn on top of their districts, because the API reports a city separately from the district around it. A district alert alone leaves the city unpainted.
- Oblast borders are drawn over the districts, 1.5 screen pixels wide at any map size, with a black casing that separates them from the alert colours. They are light blue (`--air-raid-border-color`) because white blends with yellow. Kyiv lies above them with its border outside the shape, so its colour stays visible on a small map.
- Crimea (`9999`) and Kyiv (`31`) have no districts in the API and are painted whole. Sevastopol, which the API does not list, follows Crimea. The occupied districts of the Luhansk oblast that the API does not list are drawn without a `data-region` and follow the oblast.

`homeRegion` (`getHomeAlert()`, `getHomeStatus()`, `addHomeOutline()`): the alert of the home region is taken from its own entry and those of its district and oblast. The line below the map shows the highest level's earliest reason and its start; known reasons are translated, others are shown as the API sends them, escaped. While the regions tree is missing, or if it does not have `homeRegion`, the line says "No data" instead of "No alert", because alerts of the areas around the region cannot be found. The outline is a layer above the oblast borders; Kyiv is outlined on its own shape. The district map has no legend.

### Oblast map (`mapDetail: 'oblasts'`)

`getRegionStatuses()` turns `/alerts` into `{ svgRegionName: 'full' | 'partial' }`. Oblasts not in the result are drawn as "no data" (no alert).

1. Every entry with an alert other than `INFO` is mapped to its oblast through the regions tree (`regionToOblast`).
2. An entry that **is** the oblast → the oblast is `full`, whatever its children do.
3. Otherwise the entry's region and **all its descendants** count as covered (a district's own alert covers its communities: the API reports alerts at district granularity).
4. Covered parts / all parts of the oblast (`totalPartsByOblast`) `> fullAlertThreshold` (strictly greater, default `0.5`) → `full`, otherwise `partial`.
5. The oblast `regionId` is mapped to the `name` attribute of its shape in `public/ua.svg` (`OBLAST_ID_TO_SVG_NAME`). Unknown ids are skipped.

Two city communities (Zaporizhzhia `564`, Kharkiv `1293`) sit at the top level of `/regions` typed `State` although they are not oblasts; `TOP_LEVEL_COMMUNITY_TO_OBLAST` folds them into their oblasts.

The selectors are `[name="…"]`, so the static SVG is never modified. Legend colours use the same classes (`air-raid-status-no_data`, `-partial`, `-full`; the district map uses `-yellow`, `-red` and `-partial`).

## Night mode

`getBrightness()` returns `nightMode.brightness` between `from` and `to` (local time, may cross midnight) unless `getHomeAlert()` finds an alert, else 1. `getDom()` applies it as the wrapper's `opacity`. The update cycle re-renders when the value changes, so the switch happens within one `updateInterval`.

## Out-of-date notice (`staleAfter`)

- `dataAsOf` — when the shown data was last confirmed current: the relay's `X-Relay-Synced-At` (its last full sync with the API, also refreshed by `304` responses), or the fetch time in direct mode.
- Older than `staleAfter` minutes (default 10, `0` disables) → the map and legend are dimmed (`.is-stale`) and a line below says `Data is out of date: as of 21:00` (with the date if not today, local time).
- No data at all `staleAfter` minutes after the start → `No data received`.
- Webhooks on the server do not move `X-Relay-Synced-At`; only a full sync does. With a server syncing every 2 minutes the normal age is under ~3 minutes, so a few failed updates do not trigger the notice, but an hour of server trouble does.

## Caching

| Where | What | Lifetime |
|---|---|---|
| node_helper, disk `.regions-cache.json` (git-ignored) | `/regions` response, shared by both modes (same data) | 7 days by file mtime; survives restarts. If refreshing fails with a network or upstream error, the stale copy is served |
| node_helper, memory `relayResponses` | per relay URL: last `ETag`, body, `X-Relay-Synced-At` | until restart; dropped if a `200` has no `ETag` |
| front end, memory | regions lookups; last alerts; the SVG text | regions — 7 days; the rest — page lifetime |

## Translations

`translations/en.json` and `uk.json`: legend labels (`no_data`, `partial`, `full`) of the oblast map, the status line of `homeRegion` (`home_…`, `reason_…`) and the notices (`stale` with `{time}`, `stale_no_data`). MagicMirror picks the file by its `language` setting.

## Files

| File | What |
|---|---|
| `MagicMirror-air-raid-monitor-ua.js` | front end (`Module.register`) |
| `node_helper.js` | backend routes `/alerts`, `/regions` |
| `MagicMirror-air-raid-monitor-ua.css` | layout, legend, loader, dimmed state |
| `public/ua-districts.svg` | district map; shapes have `data-oblast` and, if the API knows the district, `data-region`; oblast borders have `data-border` |
| `public/ua-communities.json` | `{ communityId: SVG path data }` on the same grid as `ua-districts.svg` |
| `tools/build-map.js` | generates the two files above, see [Development](development.md#rebuilding-the-district-map) |
| `public/ua.svg` | oblast map; each oblast shape has a `name` attribute |
| `translations/*.json` | UI strings |
| `test/`, `test-support/` | tests without a MagicMirror runtime, see [Development](development.md) |

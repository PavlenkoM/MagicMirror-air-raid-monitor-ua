#  MagicMirror-air-raid-monitor-ua

This is an extension for the [MagicMirror](https://github.com/MichMich/MagicMirror). It shows the current air raid alerts on a map of Ukraine, down to districts (raions) and communities (hromadas), with their yellow and red levels.
Based on data from the [UkraineAlarm API](https://www.ukrainealarm.com/). The module gets the data in one of two ways:

- **Directly from the API** with your own API key. Simple, but the API allows about one request per minute per key, so the map updates every 90 seconds at best and every device needs its own key.
- **From your own server** that fetches the data from the API once and serves it to any number of devices (see [Using your own server](#using-your-own-server)). The map can update every 10 seconds.

|  | Directly from the API (`apiKey`) | From your own server (`relayUrl`) |
| --- | --- | --- |
| What you need | A UkraineAlarm API key ([request one](https://api.ukrainealarm.com/), it is sent by email) | A server that follows the [contract](#using-your-own-server), with its own API key |
| Devices per API key | One — every device polling the API uses up the key's limit | Any number, each with its own read token |
| Update interval | 90 seconds minimum | 10 seconds minimum |
| How fresh the map is | Up to ~1.5 minutes behind | Seconds behind, if the server receives UkraineAlarm webhooks |
| API key on the device | Yes | No |
| Out-of-date notice (`staleAfter`) | When updates keep failing | Also when the server itself has stopped syncing (needs `X-Relay-Synced-At`) |
| Setup | Nothing beyond the module | Running and maintaining the server |

## The map

<img width="500" alt="The district map: districts and communities under alert are yellow or red, the status of the home region is below" src="docs/district-map.png">

The map paints exactly the area an alert is declared for: a whole oblast, a district or a single community.

| On the map | Meaning |
| --- | --- |
| Red | At least one alert of the red level, or an alert without a level |
| Yellow | Only alerts of the yellow level |
| Black | No alert |
| Light blue lines | Borders of the oblasts and of Kyiv |
| Thin grey lines | Borders of the districts |

- Where alerts overlap, red wins. Messages of the type `INFO` are not shown as alerts.
- Kyiv, Kharkiv and Zaporizhzhia have their own shapes, because the API reports them separately from the areas around them.
- Grey is rare: the API reports a region that is not on the map yet, so the district or oblast it belongs to is marked.

### Your region
Set `homeRegion` to outline your oblast, district or community in white and to show its status below the map: "Kyiv: missile threat since 19:32", or "Kyiv: no alert". Alerts for the district and the oblast around it count too.

````javascript
homeRegion: '31',
homeRegionName: 'Kyiv',
````

The value is the region's `regionId` in the UkraineAlarm API. After the first start the module keeps the full list in its folder, in `.regions-cache.json`. To find an id by a part of the Ukrainian name, run this there:

````sh
node -e 'const f=(r,p)=>{const n=p+r.regionName;if(n.includes(process.argv[1]))console.log(r.regionId,n);(r.regionChildIds||[]).forEach(c=>f(c,n+" / "))};require("./.regions-cache.json").states.forEach(s=>f(s,""))' Бровар
````

### Night mode
`nightMode` dims the module between two times, by the clock of the mirror. An alert in `homeRegion` switches back to full brightness; without `homeRegion` the module stays dimmed all night.

````javascript
nightMode: { from: '23:00', to: '07:00', brightness: 0.4 },
````

`brightness` is a number from 0 (invisible) to 1 (no dimming).

### Oblast map
Set `mapDetail: 'oblasts'` for the simpler map of earlier versions. It has one status per oblast, "full" or "partial", in white and without levels:

<img width="328" alt="Знімок екрана 2022-05-31 о 22 59 29" src="https://user-images.githubusercontent.com/9430298/171278252-afbf185c-b40f-4214-8292-6fa9d43af002.png">

### Size and colours
The map fills the width of the module, and in a corner of the screen it is `12rem` wide. To change the width or the colours of the oblast borders and of your region's outline, add this to MagicMirror's `custom.css`:

````css
.MagicMirror-air-raid-monitor-ua {
  width: 400px;
  --air-raid-border-color: #fff;
  --air-raid-home-color: #f0f;
}
````

## Installation
1. Install and configure [MagicMirror](https://docs.magicmirror.builders).
2. Navigate into your MagicMirror's `modules` folder and execute `git clone https://github.com/PavlenkoM/MagicMirror-air-raid-monitor-ua.git`
3. To use this module, add it to the modules array in the `config/config.js` file.

With an API key:
````javascript
modules: [
	{
		module: 'MagicMirror-air-raid-monitor-ua',
		config: {
			apiKey: 'YOUR_API_KEY',
			updateInterval: 90,
			mapDetail: 'districts',
		}
	}
]
````

With your own server (no API key needed on the device):
````javascript
modules: [
	{
		module: 'MagicMirror-air-raid-monitor-ua',
		config: {
			relayUrl: 'https://your-server.example/v1',
			relayToken: 'YOUR_DEVICE_TOKEN',
			updateInterval: 10,
			mapDetail: 'districts',
			staleAfter: 10,
		}
	}
]
````

## Updating
Run `git pull` in the module's folder and restart MagicMirror. If you update from a version without the district map, the module switches to it by itself; add `mapDetail: 'oblasts'` to keep the previous map.

## Configuration options
The following properties can be configured:

| Option | Description |
| --- | --- |
| `apiKey` | Your API key for accessing the air raid data. Not needed when `relayUrl` is set. |
| `relayUrl` | Optional. Base URL of your own server that serves `/alerts` and `/regions` in the UkraineAlarm API format (e.g. `https://example.com/v1`). When set, the module reads data from it instead of the API. |
| `relayToken` | Read token for `relayUrl`, sent in the `X-Relay-Token` header. |
| `updateInterval` | Interval of updating information about air raids in Ukraine. Value in seconds. With `apiKey`, the default and minimum is 90 seconds (lower values are ignored) — the UkraineAlarm API rate-limits each key to about one request per minute and rejects faster polling, so the module keeps a safety margin above that limit. With `relayUrl`, the default and minimum is 10 seconds. |
| `mapDetail` | `'districts'` (default) paints exactly the oblasts, districts and communities that are under alert, yellow or red by alert level (an alert without a level is red). `'oblasts'` paints whole oblasts only, white, as "full" or "partial", without levels. |
| `homeRegion` | Only for `mapDetail: 'districts'`, but `nightMode` uses it with both maps. `regionId` of [your region](#your-region). Default `null`: no outline and no status line. |
| `homeRegionName` | How to call it in the status line. Default: the name from the API, in Ukrainian. |
| `nightMode` | `{ from, to, brightness }`, see [Night mode](#night-mode). Default `null`: off. |
| `fullAlertThreshold` | Only for `mapDetail: 'oblasts'`. Fraction (0–1) of an oblast's districts/communities that must be under alert before the whole oblast is painted "full" instead of "partial". Strict greater-than (exactly at the threshold stays "partial"). Default `0.5`. |
| `staleAfter` | Minutes. When the shown data is older than this — updates keep failing, or your server has not synced with the API — the map is dimmed and a notice below it says how old the data is ("Data is out of date: as of 21:00"). `0` turns this off. Default `10`. |

## Using your own server
Any server works as long as it follows this contract. The module appends the endpoint paths to `relayUrl` (trailing slashes are ignored; `relayUrl` must not contain `?` or `#`):

| Request | Response |
| --- | --- |
| `GET {relayUrl}/alerts` | The same JSON as UkraineAlarm `GET /api/v3/alerts`. |
| `GET {relayUrl}/regions` | The same JSON as UkraineAlarm `GET /api/v3/regions`. |

- **Authorization:** the module sends `relayToken` in the `X-Relay-Token` header. Answer `401` to a missing or wrong token.
- **Caching (optional, recommended):** if the response has an `ETag` header, the next request carries it in `If-None-Match`. Answer `304 Not Modified` with an empty body when the data has not changed, so frequent polling costs only a few hundred bytes.
- **Freshness (optional, recommended):** send `X-Relay-Synced-At` (ISO 8601, e.g. `2026-10-28T21:00:00Z`) with `/alerts` responses, including `304`, set to when the server last confirmed its data against the API. The module uses it for `staleAfter`. Without it, the data counts as current whenever the server answers.
- **Errors:** any other non-2xx status, an unreachable server, or no answer within 8 seconds counts as a failed update. The map keeps showing the last data and the module retries on the next cycle.
- **Regions:** the module caches the `/regions` response on disk for 7 days, so the server is asked for it rarely.

When `relayUrl` is set, the module uses the server even if `apiKey` is also present, and never sends the API key anywhere.

## Documentation
For people (and agents) who change the module: [docs/](docs/README.md) — [architecture](docs/architecture.md) (both data sources, caching, how the maps are coloured, the out-of-date notice), [data model](docs/data-model.md) (fields the module reads, node_helper routes and headers, configuration) and [development](docs/development.md) (tests, common changes, rebuilding the district map, releases). Earlier design documents are in [docs/history/](docs/history/).

## Map data
The shapes of the district map (`public/ua-districts.svg`, `public/ua-communities.json`) are derived from [OpenStreetMap](https://www.openstreetmap.org/copyright) data, © OpenStreetMap contributors, by way of [ua-geo](https://github.com/alexbabintsev/ua-geo). These two files are available under the [Open Database License (ODbL) 1.0](https://opendatacommons.org/licenses/odbl/1-0/).

## License
Except for the map data above, this module is licensed under the [MIT License](LICENSE.md).

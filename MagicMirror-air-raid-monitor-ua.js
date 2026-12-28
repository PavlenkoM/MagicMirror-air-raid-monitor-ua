const AIR_RAID_MODULE_NAME = 'MagicMirror-air-raid-monitor-ua';

// Ukraine Alert API oblast regionId -> `name` attribute of the region shape in public/ua.svg.
// regionIds are the API's stable identifiers; names/types are not reliable keys.
const OBLAST_ID_TO_SVG_NAME = {
	'3': "Khmel'nyts'kyy",
	'4': 'Vinnytsya',
	'5': 'Rivne',
	'8': 'Volyn',
	'9': "Dnipropetrovs'k",
	'10': 'Zhytomyr',
	'11': 'Transcarpathia',
	'12': 'Zaporizhzhya',
	'13': "Ivano-Frankivs'k",
	'14': 'Kyiv',
	'15': 'Kirovohrad',
	'16': "Luhans'k",
	'17': 'Mykolayiv',
	'18': 'Odessa',
	'19': 'Poltava',
	'20': 'Sumy',
	'21': "Ternopil'",
	'22': 'Kharkiv',
	'23': 'Kherson',
	'24': 'Cherkasy',
	'25': 'Chernihiv',
	'26': 'Chernivtsi',
	'27': "L'viv",
	'28': "Donets'k",
	'31': 'Kyiv City',
	'9999': 'Crimea',
};

// City communities that the API lists at the top level of /regions (typed "State"
// although they are not oblasts) -> the oblast they belong to.
const TOP_LEVEL_COMMUNITY_TO_OBLAST = {
	'564': '12', // м. Запоріжжя та Запорізька ТГ -> Запорізька область
	'1293': '22', // м. Харків та Харківська ТГ -> Харківська область
};

// Values of the mapDetail option.
const MAP_DETAIL = {
	districts: 'districts',
	oblasts: 'oblasts',
};

// Placeholder in public/ua-districts.svg for the shapes of alerted communities.
const COMMUNITIES_LAYER = '<g class="air-raid-communities"></g>';

// Start of the topmost layer of public/ua-districts.svg, the city of Kyiv.
const KYIV_ID = '31';
const KYIV_LAYER = '<g class="air-raid-kyiv">';

// Alert reasons the API sends (in Ukrainian only) -> translation keys. Other
// reasons are shown as they are.
const REASON_TRANSLATIONS = [
	[/ракетн/i, 'reason_missile'],
	[/дрон|бпла/i, 'reason_drone'],
];
// Used when the API gives no reason.
const TYPE_TRANSLATIONS = {
	ARTILLERY: 'reason_artillery',
	URBAN_FIGHTS: 'reason_urban_fights',
};

// How often to re-request the regions hierarchy; administrative changes are rare.
const REGIONS_REFRESH_INTERVAL = 7 * 24 * 60 * 60 * 1000;

// Minimum (and default) updateInterval per data source, in seconds. The API
// rate-limits each key to roughly 1 request/minute (exceeding it returns
// errors), so polling it faster than 60s locks the module out; the 90s keep a
// safety margin. A relay serves any number of clients and answers unchanged
// data with a tiny 304, so it can be polled far more often.
const DIRECT_MIN_UPDATE_INTERVAL = 90;
const RELAY_MIN_UPDATE_INTERVAL = 10;

// Set by the node_helper on /alerts: when the data was last confirmed current
// (the relay's last full sync, or the fetch time in direct mode).
const AS_OF_HEADER = 'X-Data-As-Of';

Module.register(AIR_RAID_MODULE_NAME, {
	requiresVersion: "2.19.0",
	styleSelectorPrefix: 'air-raid-status',
	status: {
		no_data: 'no_data',
		partial: 'partial',
		full: 'full'
	},
	// Alert levels on the district map, the milder first: later ones win.
	level: {
		yellow: 'yellow',
		red: 'red'
	},

	defaults: {
		// Direct mode: your UkraineAlarm API key.
		apiKey: null,
		// Relay mode: base URL of your own server (e.g. "https://example.com/v1")
		// and its read token. A set relayUrl takes precedence over apiKey.
		relayUrl: null,
		relayToken: null,
		// Seconds; null means the minimum of the active mode (see above).
		updateInterval: null,
		// "districts": every district and community under alert is painted on its
		// own. "oblasts": one status per oblast.
		mapDetail: MAP_DETAIL.districts,
		// regionId of your oblast, district or community (e.g. "31" for Kyiv). On
		// the district map it is outlined, and its status is written below.
		homeRegion: null,
		// Dims the module at night: { from: '23:00', to: '07:00', brightness: 0.4 }.
		// An alert in homeRegion switches back to full brightness.
		nightMode: null,
		// Only for mapDetail "oblasts": an oblast is painted "full" once more than this fraction of its
		// districts/communities have an active alert of their own.
		fullAlertThreshold: 0.5,
		// Minutes. When the data is older than this (failed updates, or a relay
		// that has not synced with the API), the map is dimmed and a notice
		// shows its age. 0 turns the notice off.
		staleAfter: 10,
	},

	isLoading: false,
	airRaidData: [],
	hasLoadedAlerts: false,
	requestTimer: null,
	mapSVG: null,
	// communityId -> SVG path data; loaded only for the district map
	communityPaths: null,
	regionToOblast: null,
	totalPartsByOblast: null,
	childrenByRegionId: null,
	parentByRegionId: null,
	regionsLoadedAt: 0,
	// ms timestamps: when the shown alerts were last confirmed current, and module start
	dataAsOf: null,
	startedAt: 0,
	lastResponseAsOf: null,
	renderedStaleNotice: '',
	renderedBrightness: 1,

	getStyles: function() {
		return [
			this.file(`${AIR_RAID_MODULE_NAME}.css`)
		];
	},

	start: function() {
		if (this.isRelayMode()) {
			if (!this.config.relayToken) {
				Log.error(`${AIR_RAID_MODULE_NAME}: relayUrl is set but relayToken is empty`);
			}
		} else if (!this.config.apiKey) {
			Log.error(`${AIR_RAID_MODULE_NAME}: set either apiKey or relayUrl + relayToken`);
		}

		if (this.config.nightMode && !this.getNightHours()) {
			Log.error(`${AIR_RAID_MODULE_NAME}: nightMode needs from and to as "HH:MM" and brightness between 0 and 1`);
		}

		this.startedAt = Date.now();
		this.loadAirRaidData();
		this.initLoaderTimer();
	},

	stop: function() {
		this.clearTimer();
	},

	getDom: async function() {
		const wrapper = document.createElement("div");
		wrapper.className = `${AIR_RAID_MODULE_NAME}-wrapper`;

		if (this.isDistrictMap()) {
			wrapper.classList.add('is-district-map');
		}

		const staleNotice = this.getStaleNotice();
		this.renderedStaleNotice = staleNotice;
		if (staleNotice) {
			wrapper.classList.add('is-stale');
		}

		this.renderedBrightness = this.getBrightness();
		if (this.renderedBrightness < 1) {
			wrapper.style.opacity = this.renderedBrightness;
		}

		let content = await this.mapTemplate();
		if (staleNotice) {
			content += `<div class="air-raid-stale">${staleNotice}</div>`;
		}
		if (this.isLoading) {
			content += this.getPreloaderLoader();
		}
		wrapper.innerHTML = content;

		return wrapper;
	},

	isRelayMode: function() {
		return Boolean(this.config.relayUrl);
	},

	isDistrictMap: function() {
		return this.config.mapDetail !== MAP_DETAIL.oblasts;
	},

	getUpdateTimerInterval: function() {
		const minimum = this.isRelayMode() ? RELAY_MIN_UPDATE_INTERVAL : DIRECT_MIN_UPDATE_INTERVAL;
		const requested = Number(this.config.updateInterval) || 0;
		return Math.max(requested, minimum) * 1000;
	},

	// The node_helper picks the data source from these headers.
	getRequestHeaders: function() {
		if (this.isRelayMode()) {
			return {
				'X-Relay-Url': this.config.relayUrl,
				'X-Relay-Token': this.config.relayToken || '',
			};
		}
		return {
			'Authorization': this.config.apiKey,
		};
	},

	// All node_helper routes share the auth headers and error contract.
	fetchLocal: async function(path) {
		const response = await fetch(path, {
			headers: this.getRequestHeaders(),
		});

		if (!response.ok) {
			throw new Error(`Response status: ${response.status}`);
		}

		this.lastResponseAsOf = response.headers.get(AS_OF_HEADER);
		return response.json();
	},

	isDataStale: function(now = Date.now()) {
		const staleAfter = Number(this.config.staleAfter) || 0;
		if (staleAfter <= 0) {
			return false;
		}
		// Before the first data arrives, count from the module start.
		return now - (this.dataAsOf ?? this.startedAt) > staleAfter * 60 * 1000;
	},

	// '' while the data is fresh; otherwise a line saying how old it is.
	getStaleNotice: function(now = Date.now()) {
		if (!this.isDataStale(now)) {
			return '';
		}
		if (this.dataAsOf === null) {
			return this.translate('stale_no_data');
		}
		return this.translate('stale', { time: this.formatAsOf(this.dataAsOf, now) });
	},

	// "14:05" for today, "28.10 14:05" for an earlier day (local time).
	formatAsOf: function(timestamp, now = Date.now()) {
		const date = new Date(timestamp);
		const pad = value => String(value).padStart(2, '0');
		const time = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
		if (date.toDateString() === new Date(now).toDateString()) {
			return time;
		}
		return `${pad(date.getDate())}.${pad(date.getMonth() + 1)} ${time}`;
	},

	// { from, to, brightness } with the times in minutes, or null if nightMode is
	// off or invalid.
	getNightHours: function() {
		const { from, to, brightness } = this.config.nightMode || {};
		const toMinutes = time => {
			const [, hours, minutes] = /^(\d{1,2}):(\d{2})$/.exec(time) || [];
			return hours < 24 && minutes < 60 ? Number(hours) * 60 + Number(minutes) : null;
		};
		const night = { from: toMinutes(from), to: toMinutes(to), brightness };
		const isValid = night.from !== null && night.to !== null
			&& typeof brightness === 'number' && brightness >= 0 && brightness <= 1;
		return isValid ? night : null;
	},

	// 1, or nightMode.brightness at night while there is no alert in homeRegion.
	getBrightness: function(now = Date.now()) {
		const night = this.getNightHours();
		if (!night || this.getHomeAlert()) {
			return 1;
		}
		const date = new Date(now);
		const minutes = date.getHours() * 60 + date.getMinutes();
		const isNight = night.from <= night.to
			? minutes >= night.from && minutes < night.to
			: minutes >= night.from || minutes < night.to;
		return isNight ? night.brightness : 1;
	},

	getMapSVG: async function() {
		if (this.mapSVG) {
			return this.mapSVG;
		}

		try {
			const file = this.isDistrictMap() ? 'ua-districts.svg' : 'ua.svg';
			const response = await fetch(`/${AIR_RAID_MODULE_NAME}/${file}`);
			if (!response.ok) {
				throw new Error(`Response status: ${response.status}`);
			}
			this.mapSVG = await response.text();
		} catch (e) {
			Log.error(e);
		}

		return this.mapSVG;
	},

	getCommunityPaths: async function() {
		if (this.communityPaths) {
			return this.communityPaths;
		}

		try {
			const response = await fetch(`/${AIR_RAID_MODULE_NAME}/ua-communities.json`);
			if (!response.ok) {
				throw new Error(`Response status: ${response.status}`);
			}
			this.communityPaths = await response.json();
		} catch (e) {
			Log.error(e);
		}

		return this.communityPaths || {};
	},

	// Builds regionId -> oblast regionId, oblastId -> descendant part count, and
	// regionId -> immediate child regionIds, from the /regions hierarchy. Cached by
	// the node_helper, so only the first request after a MagicMirror start goes upstream.
	loadRegions: async function() {
		if (this.regionToOblast && Date.now() - this.regionsLoadedAt < REGIONS_REFRESH_INTERVAL) {
			return;
		}

		try {
			const { states } = await this.fetchLocal('/regions');

			const regionToOblast = {};
			const totalPartsByOblast = {};
			const childrenByRegionId = {};
			const parentByRegionId = {};
			const walk = (region, oblastId) => {
				regionToOblast[region.regionId] = oblastId;
				if (region.regionId !== oblastId) {
					totalPartsByOblast[oblastId] = (totalPartsByOblast[oblastId] || 0) + 1;
				}
				const childIds = (region.regionChildIds || []).map(child => child.regionId);
				if (childIds.length) {
					childrenByRegionId[region.regionId] = childIds;
				}
				(region.regionChildIds || []).forEach(child => {
					parentByRegionId[child.regionId] = region.regionId;
					walk(child, oblastId);
				});
			};
			states.forEach(state => walk(state, TOP_LEVEL_COMMUNITY_TO_OBLAST[state.regionId] || state.regionId));

			this.regionToOblast = regionToOblast;
			this.totalPartsByOblast = totalPartsByOblast;
			this.childrenByRegionId = childrenByRegionId;
			this.parentByRegionId = parentByRegionId;
			const { homeRegion } = this.config;
			if (homeRegion && !regionToOblast[homeRegion]) {
				Log.error(`${AIR_RAID_MODULE_NAME}: unknown homeRegion "${homeRegion}"`);
			}
			this.regionsLoadedAt = Date.now();
		} catch (e) {
			Log.error(e);
		}
	},

	loadAirRaidData: async function() {
		const hadRegions = Boolean(this.regionToOblast);
		await this.loadRegions();
		const regionsJustLoaded = !hadRegions && Boolean(this.regionToOblast);

		// The loader covers the map, so show it only until the first alerts arrive:
		// with a fetch every cycle it would otherwise blink on every update.
		const isFirstLoad = !this.hasLoadedAlerts;
		if (isFirstLoad) {
			this.isLoading = true;
			this.updateDom();
		}

		// One API request per cycle. The API answers 401 to a second request sent
		// within seconds, so a /status pre-check before /alerts made /alerts fail
		// whenever anything had changed.
		let isChanged = false;
		try {
			this.lastResponseAsOf = null;
			const airRaidData = await this.fetchLocal('/alerts');
			isChanged = JSON.stringify(airRaidData) !== JSON.stringify(this.airRaidData);
			this.airRaidData = airRaidData;
			this.hasLoadedAlerts = true;
			const asOf = Date.parse(this.lastResponseAsOf);
			this.dataAsOf = Number.isNaN(asOf) ? Date.now() : asOf;

			if (isChanged) {
				const activeRegions = Array.isArray(airRaidData)
					? airRaidData.filter(region => region.activeAlerts?.length)
					: [];
				Log.info(`Air raid alerts: ${activeRegions.length} region(s) with active alerts`, airRaidData);
			}
		} catch(e) {
			// Keep showing the last alerts; the next cycle retries.
			Log.error(e);
		}

		this.isLoading = false;
		// The map renders gray while the regions hierarchy is missing, so a late
		// /regions arrival must trigger a re-render even without new alert data.
		// The stale notice appears, changes or goes away without any new data.
		const staleNoticeChanged = this.getStaleNotice() !== this.renderedStaleNotice;
		const brightnessChanged = this.getBrightness() !== this.renderedBrightness;
		if (isFirstLoad || isChanged || regionsJustLoaded || staleNoticeChanged || brightnessChanged) {
			this.updateDom();
		}
	},

	initLoaderTimer: function() {
		this.clearTimer();

		this.requestTimer = setTimeout(() => {
			this.loadAirRaidData();
			this.initLoaderTimer();
		}, this.getUpdateTimerInterval());
	},

	clearTimer: function() {
		if (this.requestTimer) {
			clearTimeout(this.requestTimer);
			this.requestTimer = null;
		}
	},

	// Turns the API's alert entries into { svgRegionName: status }: an oblast's
	// own alert always marks it "full"; a district's own alert covers all of
	// its communities too (the real API reports alerts at district
	// granularity, not per-community); otherwise it's "full" once more than
	// config.fullAlertThreshold of its districts/communities are covered,
	// else "partial" for any lesser fraction.
	getRegionStatuses: function () {
		const result = {};
		if (!Array.isArray(this.airRaidData) || !this.regionToOblast) {
			return result;
		}

		const selfAlertedOblasts = new Set();
		const coveredPartsByOblast = {};

		const addCovered = (oblastId, regionId) => {
			if (!coveredPartsByOblast[oblastId]) {
				coveredPartsByOblast[oblastId] = new Set();
			}
			const covered = coveredPartsByOblast[oblastId];
			if (covered.has(regionId)) {
				return;
			}
			covered.add(regionId);
			(this.childrenByRegionId?.[regionId] || []).forEach(childId => addCovered(oblastId, childId));
		};

		this.airRaidData.forEach(entry => {
			if (!this.getAlertLevel(entry)) {
				return;
			}

			const oblastId = this.regionToOblast[entry.regionId];
			if (!oblastId) {
				return;
			}

			if (entry.regionId === oblastId) {
				selfAlertedOblasts.add(oblastId);
			} else {
				addCovered(oblastId, entry.regionId);
			}
		});

		const alertedOblastIds = new Set([...selfAlertedOblasts, ...Object.keys(coveredPartsByOblast)]);
		alertedOblastIds.forEach(oblastId => {
			const svgName = OBLAST_ID_TO_SVG_NAME[oblastId];
			if (!svgName) {
				return;
			}

			if (selfAlertedOblasts.has(oblastId)) {
				result[svgName] = this.status.full;
				return;
			}

			const totalParts = this.totalPartsByOblast?.[oblastId] || 0;
			const alertedParts = coveredPartsByOblast[oblastId]?.size || 0;
			const ratio = totalParts > 0 ? alertedParts / totalParts : 0;
			result[svgName] = ratio > this.config.fullAlertThreshold ? this.status.full : this.status.partial;
		});

		return result;
	},

	// The alert level of an /alerts entry: "red" if any of its alerts has a Red
	// level, otherwise "yellow", or null without alerts. INFO messages are not
	// alerts. A missing or unknown level counts as red: better too loud than
	// too quiet.
	getAlertLevel: function (entry) {
		const alerts = (entry.activeAlerts || []).filter(({ type }) => type !== 'INFO');
		if (!alerts.length) {
			return null;
		}
		const isYellow = ({ activeAlertLevels }) => Boolean(activeAlertLevels?.length)
			&& activeAlertLevels.every(({ alertLevel }) => alertLevel?.toLowerCase() === this.level.yellow);
		return alerts.every(isYellow) ? this.level.yellow : this.level.red;
	},

	// The current alert in homeRegion, counting alerts of the areas around it:
	// { level, reason, since }, or null. If several reasons apply, it is the
	// earliest one of the highest level.
	getHomeAlert: function () {
		const home = String(this.config.homeRegion ?? '');
		if (!home || !Array.isArray(this.airRaidData)) {
			return null;
		}

		const covering = new Set([home, this.regionToOblast?.[home]]);
		for (let id = this.parentByRegionId?.[home]; id; id = this.parentByRegionId[id]) {
			covering.add(id);
		}
		const activeAlerts = this.airRaidData
			.filter(({ regionId }) => covering.has(regionId))
			.flatMap(entry => entry.activeAlerts || []);
		const level = this.getAlertLevel({ activeAlerts });
		if (!level) {
			return null;
		}

		const [first] = activeAlerts
			.filter(alert => this.getAlertLevel({ activeAlerts: [alert] }) === level)
			.flatMap(({ type, lastUpdate, activeAlertLevels }) => (activeAlertLevels?.length ? activeAlertLevels : [{}])
				.filter(({ alertLevel }) => level === this.level.yellow || alertLevel?.toLowerCase() !== this.level.yellow)
				.map(({ reason, createdAt }) => ({ type, reason: reason || '', since: Date.parse(createdAt || lastUpdate) })))
			.sort((a, b) => Boolean(b.reason) - Boolean(a.reason) || a.since - b.since);

		return { level, reason: this.getReasonText(first), since: first.since };
	},

	// Whether the areas around homeRegion are known. Without them an alert of its
	// district or oblast would go unnoticed.
	isHomeKnown: function () {
		const home = String(this.config.homeRegion);
		return Boolean(this.regionToOblast?.[home] || OBLAST_ID_TO_SVG_NAME[home]);
	},

	getReasonText: function ({ type, reason }) {
		const [, key] = REASON_TRANSLATIONS.find(([pattern]) => pattern.test(reason)) || [];
		if (key) {
			return this.translate(key);
		}
		// "… (червоний рівень)": the colour already says it.
		return reason.replace(/\s*\([^)]*рівень\)\s*$/i, '') || this.translate(TYPE_TRANSLATIONS[type] || 'reason_alert');
	},

	// District map: the line about homeRegion below the map.
	getHomeStatus: function (now = Date.now()) {
		if (!this.config.homeRegion || !this.hasLoadedAlerts) {
			return '';
		}

		const escape = text => text.replace(/[&<>"]/g, char => `&#${char.charCodeAt(0)};`);
		const alert = this.getHomeAlert();
		if (!alert) {
			return `<div class="air-raid-home-status">${this.translate(this.isHomeKnown() ? 'home_quiet' : 'no_data')}</div>`;
		}

		// An alert that began before midnight needs no date to be clear.
		const isRecent = now - alert.since < 24 * 60 * 60 * 1000;
		const text = Number.isNaN(alert.since)
			? alert.reason
			: this.translate('home_alert_since', { reason: alert.reason, time: this.formatAsOf(alert.since, isRecent ? alert.since : now) });
		return `<div class="air-raid-home-status is-${alert.level}">${escape(text)}</div>`;
	},

	// District map: outlines homeRegion.
	addHomeOutline: function (mapSVG, communityPaths) {
		const id = this.config.homeRegion && String(this.config.homeRegion);
		if (!mapSVG || !id) {
			return mapSVG;
		}
		if (id === KYIV_ID) {
			return mapSVG.replace(KYIV_LAYER, KYIV_LAYER.replace('">', ' air-raid-home">'));
		}

		const paths = communityPaths[id] ? [communityPaths[id]] : ['data-border', 'data-region']
			.flatMap(attribute => [...mapSVG.matchAll(new RegExp(`${attribute}="${id}" d="([^"]+)"`, 'g'))])
			.map(([, path]) => path);
		const layer = ['air-raid-oblast-casing', 'air-raid-home']
			.map(name => `<g class="${name}">${paths.map(path => `<path d="${path}"/>`).join('')}</g>`)
			.join('');
		return mapSVG.replace(KYIV_LAYER, layer + KYIV_LAYER);
	},

	// District map: finds the shapes to paint for the current alerts. An alert
	// paints exactly the region it is declared for (an oblast covers all of its
	// districts). A region without a shape of its own, e.g. one the API added
	// after the map was built, marks its nearest drawn ancestor as "partial".
	getAlertedShapes: function (mapSVG, communityPaths) {
		const selectors = { yellow: [], red: [], partial: [] };
		const communities = {};
		if (!Array.isArray(this.airRaidData)) {
			return { selectors, communities };
		}

		const levels = {};
		this.airRaidData.forEach(entry => {
			const level = this.getAlertLevel(entry);
			if (level) {
				levels[entry.regionId] = level;
			}
		});

		const selectorFor = regionId => ['data-oblast', 'data-region']
			.map(attribute => `[${attribute}="${regionId}"]`)
			.find(selector => mapSVG?.includes(selector.slice(1, -1)));
		const ancestorsOf = regionId => {
			const ancestors = [];
			let parentId = this.parentByRegionId?.[regionId];
			while (parentId) {
				ancestors.push(parentId);
				parentId = this.parentByRegionId[parentId];
			}
			return ancestors;
		};

		Object.entries(levels).forEach(([regionId, level]) => {
			if (communityPaths[regionId]) {
				// Communities are drawn on top, so a yellow one must not hide the red
				// alert of its district or oblast.
				const isInRed = ancestorsOf(regionId).some(id => levels[id] === this.level.red);
				communities[regionId] = isInRed ? this.level.red : level;
				return;
			}

			const selector = selectorFor(regionId);
			if (selector) {
				selectors[level].push(selector);
				return;
			}
			const ancestorSelector = ancestorsOf(regionId).map(selectorFor).find(Boolean);
			if (ancestorSelector && !selectors.partial.includes(ancestorSelector)) {
				selectors.partial.push(ancestorSelector);
			}
		});

		return { selectors, communities };
	},

	districtMapTemplate: async function () {
		const [mapSVG, communityPaths] = await Promise.all([this.getMapSVG(), this.getCommunityPaths()]);
		const { selectors, communities } = this.getAlertedShapes(mapSVG, communityPaths);

		// Only alerted communities are added to the page: there are ~1500 of them.
		const paths = Object.entries(communities)
			.map(([id, level]) => `<path class="${this.styleSelectorPrefix}-${level}" d="${communityPaths[id]}"/>`)
			.join('');
		const map = this.addHomeOutline(mapSVG, communityPaths)
			?.replace(COMMUNITIES_LAYER, COMMUNITIES_LAYER.replace('><', `>${paths}<`));

		return `
			${this.getMapStyles(selectors)}
			${map || ''}
			${this.getHomeStatus()}
		`;
	},

	mapTemplate: async function () {
		if (this.isDistrictMap()) {
			return this.districtMapTemplate();
		}
		return `
			${this.getMapStyles(this.getOblastSelectors())}
			${await this.getMapSVG() || ''}
			${this.getMapLegend()}
		`;
	},

	// Oblast map: { status: [selector, …] } for the shapes of public/ua.svg.
	getOblastSelectors: function () {
		const selectors = {};
		Object.entries(this.getRegionStatuses()).forEach(([region, status]) => {
			(selectors[status] = selectors[status] || []).push(`[name="${region}"]`);
		});
		return selectors;
	},

	// selectorsByStatus: { status: [selector, …] } of the shapes to paint.
	getMapStyles: function (selectorsByStatus) {
		const statuses = {
			[this.status.no_data]: {
				selectors: [`.${this.styleSelectorPrefix}-${this.status.no_data}`],
				styles: `{
					fill: rgba(255,255,255,0.25);
					background-color: rgba(255,255,255,0.25);
					border: 1px solid red;
					stroke: red;
				}`
			},
			[this.status.partial]: {
				selectors: [`.${this.styleSelectorPrefix}-${this.status.partial}`],
				styles: `{
					background-color: rgba(255,255,255,0.5);
					border: 1px solid #ffffff;
					fill: rgba(255,255,255,0.5);
					stroke: #000000;
				}`
			},
			[this.status.full]: {
				selectors: [`.${this.styleSelectorPrefix}-${this.status.full}`],
				styles: `{
					background-color: rgba(255,255,255,0.9);
					border: 1px solid #ffffff;
					fill: rgba(255,255,255,1);
					stroke: #000000;
				}`
			},
			[this.level.yellow]: {
				selectors: [`.${this.styleSelectorPrefix}-${this.level.yellow}`],
				styles: `{
					background-color: #ffc400;
					fill: #ffc400;
					stroke: #000000;
				}`
			},
			[this.level.red]: {
				selectors: [`.${this.styleSelectorPrefix}-${this.level.red}`],
				styles: `{
					background-color: #e8261c;
					fill: #e8261c;
					stroke: #000000;
				}`
			}
		};

		Object.keys(statuses).forEach(status => {
			statuses[status].selectors.push(...(selectorsByStatus[status] || []));
		});

		const stylesList = Object.keys(statuses).map(status => {
			const {selectors, styles} = statuses[status];
			if (!selectors?.length) {
				return '';
			}

			return `${selectors.join(',')} ${styles}`;
		});



		return `<style>${stylesList.join(' ')}</style>`;
	},

	getMapLegend: function () {
		const itemsList = Object.values(this.status).map(status => {
			return `
				<li class="graph-legend-item">
					<span class="${this.styleSelectorPrefix}-${status}"></span> ${this.translate(status)}
				</li>
			`;
		});
		return `<ul class="graph-legend">${itemsList.join('')}</ul>`;
	},

	getPreloaderLoader: function () {
		return `
			<div class="preloader">
				<div class="preloader__spinner"></div>
			</div>
		`;
	},

	getTranslations: function() {
		return {
			en: "translations/en.json",
			uk: "translations/uk.json"
		}
	}
});

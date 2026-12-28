'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const loadAirRaidModule = require('../test-support/load-air-raid-module');

const moduleDefinition = loadAirRaidModule();
const readPublic = file => fs.readFileSync(path.join(__dirname, '..', 'public', file), 'utf8');
const mapSVG = readPublic('ua-districts.svg');
const communityPaths = JSON.parse(readPublic('ua-communities.json'));

const at = (hours, minutes = 0) => new Date(2026, 11, 28, hours, minutes).getTime();
const entry = (regionId, alertLevel, reason = '', since = at(19, 32), type = 'AIR') => ({
	regionId,
	activeAlerts: [{ type, activeAlertLevels: [{ alertLevel, reason, createdAt: new Date(since).toISOString() }] }],
});

function makeInstance(config = {}, overrides = {}) {
	return Object.assign(Object.create(moduleDefinition), {
		config: { ...moduleDefinition.defaults, ...config },
		airRaidData: [],
		hasLoadedAlerts: true,
		regionToOblast: { 31: '31', 14: '14', 351: '9', 47: '9', 9: '9', 1293: '22', 22: '22' },
		parentByRegionId: { 351: '47', 47: '9' },
		translate: (key, values = {}) => [key, ...Object.values(values)].join('|'),
	}, overrides);
}

const homeAlert = (homeRegion, airRaidData) => makeInstance({ homeRegion }, { airRaidData }).getHomeAlert();

test('no homeRegion: no status line, no outline, no alert', () => {
	const instance = makeInstance({}, { airRaidData: [entry('31', 'Red')] });
	assert.equal(instance.getHomeAlert(), null);
	assert.equal(instance.getHomeStatus(), '');
	assert.equal(instance.addHomeOutline(mapSVG, communityPaths), mapSVG);
});

test('the home alert has its level, reason and start', () => {
	assert.deepEqual(homeAlert('31', [entry('31', 'Red', 'Ракетна загроза (червоний рівень)'), entry('14', 'Yellow')]),
		{ level: 'red', reason: 'reason_missile', since: at(19, 32) });
	assert.equal(homeAlert('31', [entry('14', 'Red')]), null);
	// A number works too.
	assert.equal(homeAlert(31, [entry('31', 'Yellow')]).level, 'yellow');
});

test('alerts of the district and the oblast cover a home community', () => {
	assert.equal(homeAlert('351', [entry('47', 'Yellow')]).level, 'yellow');
	assert.equal(homeAlert('351', [entry('47', 'Yellow'), entry('9', 'Red')]).level, 'red');
	assert.equal(homeAlert('1293', [entry('22', 'Red')]).level, 'red');
	assert.equal(homeAlert('47', [entry('351', 'Red')]), null);
});

test('the earliest reason of the highest level is shown', () => {
	const airRaidData = [{ regionId: '31', activeAlerts: [{ type: 'AIR', activeAlertLevels: [
		{ alertLevel: 'Yellow', reason: 'Дронова загроза (жовтий рівень)', createdAt: new Date(at(17)).toISOString() },
		{ alertLevel: 'Red', reason: 'Загроза балістики', createdAt: new Date(at(19)).toISOString() },
		{ alertLevel: 'Red', reason: 'Ракетна загроза (червоний рівень)', createdAt: new Date(at(18)).toISOString() },
		{ alertLevel: 'Red', reason: '', createdAt: new Date(at(16)).toISOString() },
	] }] }];
	assert.deepEqual(homeAlert('31', airRaidData), { level: 'red', reason: 'reason_missile', since: at(18) });
});

test('reasons: known ones are translated, others shown without the level', () => {
	const reason = (text, type = 'AIR') => makeInstance().getReasonText({ type, reason: text });
	assert.equal(reason('Дронова загроза (жовтий рівень)'), 'reason_drone');
	assert.equal(reason('Загроза застосування БпЛА'), 'reason_drone');
	assert.equal(reason('Загроза балістики (червоний рівень)'), 'Загроза балістики');
	assert.equal(reason(''), 'reason_alert');
	assert.equal(reason('', 'ARTILLERY'), 'reason_artillery');
});

test('an alert without levels is red since its last update', () => {
	const airRaidData = [{ regionId: '31', activeAlerts: [{ type: 'AIR', lastUpdate: new Date(at(12)).toISOString(), activeAlertLevels: null }] }];
	assert.deepEqual(homeAlert('31', airRaidData), { level: 'red', reason: 'reason_alert', since: at(12) });
});

test('the status line: quiet, alert, escaping', () => {
	const status = (config, airRaidData = []) => makeInstance({ homeRegion: '31', ...config }, { airRaidData }).getHomeStatus(at(20));
	assert.match(status(), />home_quiet</);
	assert.match(status({}, [entry('31', 'Red')]), /is-red">home_alert_since\|reason_alert\|19:32</);
	assert.match(status({}, [entry('31', 'Red', '', at(-1))]), /\|23:00</);
	assert.match(status({}, [entry('31', 'Red', '', at(-10))]), /\|27\.12 14:00</);
	assert.doesNotMatch(status({}, [entry('31', 'Red', '<img src=x>')]), /<img/);
	assert.equal(makeInstance({ homeRegion: '31' }, { hasLoadedAlerts: false }).getHomeStatus(), '');
});

test('the home region is outlined: Kyiv, an oblast, a district, a community', () => {
	const outline = homeRegion => makeInstance({ homeRegion }).addHomeOutline(mapSVG, communityPaths);
	const pathsIn = svg => (/<g class="air-raid-home">(.*?)<\/g>/.exec(svg)?.[1].match(/<path/g) || []).length;
	assert.match(outline('31'), /class="air-raid-kyiv air-raid-home"/);
	assert.equal(pathsIn(outline('14')), 1);
	assert.equal(pathsIn(outline('81')), 1);
	assert.equal(pathsIn(outline('1293')), 1);
	assert.ok(outline('351').includes(`<g class="air-raid-home"><path d="${communityPaths['351']}"/></g>`));
});

test('nightMode dims between from and to, also across midnight', () => {
	const brightness = (nightMode, now) => makeInstance({ nightMode }).getBrightness(now);
	const night = { from: '23:00', to: '07:00', brightness: 0.4 };
	assert.equal(brightness(night, at(22, 59)), 1);
	assert.equal(brightness(night, at(23)), 0.4);
	assert.equal(brightness(night, at(6, 59)), 0.4);
	assert.equal(brightness(night, at(7)), 1);
	assert.equal(brightness({ from: '1:00', to: '05:30', brightness: 0 }, at(3)), 0);
	assert.equal(brightness({ from: '1:00', to: '05:30', brightness: 0 }, at(12)), 1);
	assert.equal(brightness(null, at(3)), 1);
});

test('an alert in homeRegion restores full brightness, an alert elsewhere does not', () => {
	const config = { homeRegion: '31', nightMode: { from: '23:00', to: '07:00', brightness: 0.4 } };
	assert.equal(makeInstance(config, { airRaidData: [entry('31', 'Yellow')] }).getBrightness(at(2)), 1);
	assert.equal(makeInstance(config, { airRaidData: [entry('14', 'Red')] }).getBrightness(at(2)), 0.4);
});

test('an invalid nightMode is ignored', () => {
	const hours = nightMode => makeInstance({ nightMode }).getNightHours();
	assert.equal(hours({ from: '25:00', to: '07:00', brightness: 0.4 }), null);
	assert.equal(hours({ from: '23:00', brightness: 0.4 }), null);
	assert.equal(hours({ from: '23:00', to: '07:00', brightness: 40 }), null);
	assert.equal(hours({ from: '23:00', to: '07:00' }), null);
});

test('the module re-renders when the night begins, without new alerts', async (t) => {
	const airRaidData = [];
	const instance = makeInstance({ nightMode: { from: '23:00', to: '07:00', brightness: 0.4 } }, { airRaidData, dataAsOf: at(23), startedAt: at(20) });
	let renders = 0;
	instance.loadRegions = async () => {};
	instance.fetchLocal = async () => airRaidData;
	instance.updateDom = () => { renders++; };
	instance.renderedBrightness = 1;
	t.mock.method(Date, 'now', () => at(23));
	await instance.loadAirRaidData();
	assert.equal(renders, 1);
	instance.renderedBrightness = 0.4;
	await instance.loadAirRaidData();
	assert.equal(renders, 1);
});

test('without the areas around homeRegion there is no "no alert"', () => {
	const status = (homeRegion, regionToOblast) => makeInstance({ homeRegion }, { regionToOblast, parentByRegionId: null }).getHomeStatus();
	assert.match(status('351', null), />no_data</);
	assert.match(status('12345', { 31: '31' }), />no_data</);
	// Nothing is around an oblast or Kyiv.
	assert.match(status('31', null), />home_quiet</);
});

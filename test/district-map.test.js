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

const alert = (regionId, ...levels) => ({
	regionId,
	activeAlerts: [{ type: 'AIR', activeAlertLevels: levels.map(alertLevel => ({ alertLevel })) }],
});

function makeInstance(overrides = {}) {
	return Object.assign(Object.create(moduleDefinition), {
		config: { ...moduleDefinition.defaults },
		airRaidData: [],
		parentByRegionId: null,
		mapSVG,
		communityPaths,
		translate: key => key,
	}, overrides);
}

const shapesFor = (airRaidData, overrides) =>
	makeInstance({ airRaidData, ...overrides }).getAlertedShapes(mapSVG, communityPaths);

test('the district map is the default', () => {
	assert.equal(moduleDefinition.defaults.mapDetail, 'districts');
	assert.equal(makeInstance().isDistrictMap(), true);
	assert.equal(makeInstance({ config: { mapDetail: 'oblasts' } }).isDistrictMap(), false);
});

test('an oblast alert paints every shape of the oblast', () => {
	assert.deepEqual(shapesFor([alert('15')]).selectors.red, ['[data-oblast="15"]']);
});

test('oblasts without districts have a shape: Kyiv and Crimea', () => {
	assert.deepEqual(shapesFor([alert('31'), alert('9999')]).selectors.red,
		['[data-oblast="31"]', '[data-oblast="9999"]']);
});

test('a district alert paints only that district', () => {
	const shapes = shapesFor([alert('81')]);
	assert.deepEqual(shapes, { selectors: { yellow: [], red: ['[data-region="81"]'], partial: [] }, communities: {} });
});

test('a community alert paints only that community', () => {
	const shapes = shapesFor([alert('351')]);
	assert.deepEqual(shapes, { selectors: { yellow: [], red: [], partial: [] }, communities: { 351: 'red' } });
});

test('the top-level communities Zaporizhzhia and Kharkiv are separate from their districts', () => {
	assert.deepEqual(shapesFor([alert('564'), alert('1293')]).selectors.red,
		['[data-region="564"]', '[data-region="1293"]']);
	// They also belong to their oblasts, whose alerts cover them.
	assert.match(mapSVG, /data-oblast="12" data-region="564"/);
	assert.match(mapSVG, /data-oblast="22" data-region="1293"/);
});

test('a region without a shape marks its nearest drawn ancestor as partial', () => {
	const parentByRegionId = { new1: 'new2', new2: '81', 81: '15' };
	const shapes = shapesFor([alert('new1')], { parentByRegionId });
	assert.deepEqual(shapes.selectors, { yellow: [], red: [], partial: ['[data-region="81"]'] });
});

test('unknown regions and regions without active alerts are skipped', () => {
	const shapes = shapesFor([alert('nope'), { regionId: '81', activeAlerts: [] }, { regionId: '82', activeAlerts: null }]);
	assert.deepEqual(shapes, { selectors: { yellow: [], red: [], partial: [] }, communities: {} });
});

test('the template contains alerted communities only and a legend without unused statuses', async () => {
	const html = await makeInstance({ airRaidData: [alert('351'), alert('81')] }).mapTemplate();
	assert.ok(html.includes(communityPaths['351']));
	assert.ok(!html.includes(communityPaths['349']));
	assert.match(html, /\[data-region="81"\] \{/);
	assert.match(html, /district_yellow/);
	assert.match(html, /district_red/);
	assert.doesNotMatch(html, /district_partial/);
});

test('the map still renders when the communities file cannot be loaded', async () => {
	const instance = makeInstance({ communityPaths: null, airRaidData: [alert('351')], parentByRegionId: { 351: '47' } });
	global.fetch = async () => ({ ok: false, status: 404 });
	global.Log = { error() {} };
	try {
		const html = await instance.mapTemplate();
		assert.match(html, /\[data-region="47"\]/);
		assert.match(html, /district_partial/);
	} finally {
		delete global.fetch;
		delete global.Log;
	}
});

test('the level is yellow only when every level is Yellow', () => {
	const instance = makeInstance();
	assert.equal(instance.getAlertLevel(alert('81', 'Yellow')), 'yellow');
	assert.equal(instance.getAlertLevel(alert('81', 'Yellow', 'Red')), 'red');
	assert.equal(instance.getAlertLevel({ activeAlerts: [
		...alert('81', 'Yellow').activeAlerts,
		{ type: 'ARTILLERY', activeAlertLevels: [{ alertLevel: 'Red' }] },
	] }), 'red');
});

test('a missing or unknown level counts as red, INFO is not an alert', () => {
	const instance = makeInstance();
	assert.equal(instance.getAlertLevel(alert('81')), 'red');
	assert.equal(instance.getAlertLevel({ activeAlerts: [{ type: 'AIR', activeAlertLevels: null }] }), 'red');
	assert.equal(instance.getAlertLevel(alert('81', 'Purple')), 'red');
	assert.equal(instance.getAlertLevel({ activeAlerts: [{ type: 'INFO' }] }), null);
	assert.equal(instance.getAlertLevel({ activeAlerts: null }), null);
});

test('districts and communities are painted by their own level', () => {
	const shapes = shapesFor([alert('81', 'Yellow'), alert('82', 'Red'), alert('351', 'Yellow')]);
	assert.deepEqual(shapes, {
		selectors: { yellow: ['[data-region="81"]'], red: ['[data-region="82"]'], partial: [] },
		communities: { 351: 'yellow' },
	});
});

test('a yellow community does not hide the red alert of its district', () => {
	const parentByRegionId = { 351: '47', 47: '9' };
	assert.deepEqual(shapesFor([alert('351', 'Yellow'), alert('47', 'Red')], { parentByRegionId }).communities, { 351: 'red' });
	assert.deepEqual(shapesFor([alert('351', 'Red'), alert('47', 'Yellow')], { parentByRegionId }).communities, { 351: 'red' });
});

test('red wins when a shape matches both levels: its rule comes last', async () => {
	const html = await makeInstance({ airRaidData: [alert('9', 'Red'), alert('47', 'Yellow')] }).mapTemplate();
	assert.ok(html.indexOf('[data-region="47"]') < html.indexOf('[data-oblast="9"] {'));
});

test('showPartialOblasts marks oblasts that are only partly under alert', () => {
	const overrides = {
		config: { ...moduleDefinition.defaults, showPartialOblasts: true },
		regionToOblast: { 81: '15', 82: '15', 351: '9', 564: '12', 47: '9', 9: '9' },
	};
	const { selectors } = shapesFor([alert('81', 'Yellow'), alert('82', 'Red'), alert('351'), alert('564')], overrides);
	assert.deepEqual(selectors.partial.sort(), ['[data-oblast="12"]', '[data-oblast="15"]', '[data-oblast="9"]']);
	assert.deepEqual(selectors.yellow, ['[data-region="81"]']);

	// An alert for the whole oblast is not partial.
	assert.deepEqual(shapesFor([alert('9'), alert('47')], overrides).selectors.partial, []);
});

test('oblasts are not marked as partial by default', () => {
	assert.deepEqual(shapesFor([alert('81')], { regionToOblast: { 81: '15' } }).selectors.partial, []);
});

test('the colour of an alert covers the grey of its oblast', async () => {
	const html = await makeInstance({
		config: { ...moduleDefinition.defaults, showPartialOblasts: true },
		regionToOblast: { 81: '15' },
		airRaidData: [alert('81', 'Yellow')],
	}).mapTemplate();
	assert.ok(html.indexOf('[data-oblast="15"] {') < html.indexOf('[data-region="81"] {'));
	assert.ok(html.indexOf('[data-oblast="15"] {') > -1);
	assert.match(html, /district_partial/);
});

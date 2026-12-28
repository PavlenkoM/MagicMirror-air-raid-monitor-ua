'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const loadNodeHelper = require('../test-support/load-node-helper');

const helperDefinition = loadNodeHelper();

const ALERTS = [{ regionId: '12', activeAlerts: [{ type: 'AIR' }] }];
const REGIONS = { states: [{ regionId: '12', regionChildIds: [] }] };
const RELAY_URL = 'https://relay.example/v1';
const MALFORMED_URLS = ['not a url', 'ftp://relay.example/v1', 'https://relay.example/v1?token=x', 'https://relay.example/v1#x'];

// Helper instance with a private regions cache file and a fake global fetch
// that answers from `responses` (one per call, Response or Error) and records
// every request.
function setup(t, responses) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'air-raid-helper-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

	const requests = [];
	const originalFetch = global.fetch;
	global.fetch = async (url, options = {}) => {
		requests.push({ url, headers: { ...options.headers } });
		const response = responses.shift();
		if (response instanceof Error) {
			throw response;
		}
		return response;
	};
	t.after(() => { global.fetch = originalFetch; });

	global.config = { modules: [
		{ module: 'clock' },
		...[{ apiKey: 'api-key' }, ...[RELAY_URL, `${RELAY_URL}//`, ...MALFORMED_URLS].map(relayUrl => ({ relayUrl, relayToken: 'tok' }))]
			.map(config => ({ module: 'MagicMirror-air-raid-monitor-ua', config })),
	] };
	t.after(() => { delete global.config; delete global.configRedacted; });

	const helper = Object.assign(Object.create(helperDefinition), {
		regionsCacheFile: path.join(dir, 'regions-cache.json'),
		regionsCache: null,
		regionsCacheTime: 0,
		relayResponses: new Map(),
	});
	return { helper, requests };
}

function json(data, { status = 200, etag, syncedAt } = {}) {
	const headers = { 'Content-Type': 'application/json' };
	if (etag) {
		headers.ETag = etag;
	}
	if (syncedAt) {
		headers['X-Relay-Synced-At'] = syncedAt;
	}
	return new Response(JSON.stringify(data), { status, headers });
}

function notModified({ syncedAt } = {}) {
	return new Response(null, { status: 304, headers: syncedAt ? { 'X-Relay-Synced-At': syncedAt } : {} });
}

function fakeRes() {
	return {
		statusCode: 200,
		body: undefined,
		headers: {},
		status(code) { this.statusCode = code; return this; },
		set(name, value) { this.headers[name] = value; return this; },
		send(body) { this.body = body; return this; },
	};
}

// The X-Data-As-Of value is "now" (a fresh ISO timestamp) rather than a relay's.
function assertAsOfNow(res) {
	const asOf = Date.parse(res.headers['X-Data-As-Of']);
	assert.ok(Math.abs(Date.now() - asOf) < 5000, `expected about now, got ${res.headers['X-Data-As-Of']}`);
}

const directReq = { headers: { authorization: 'api-key' } };
const relayReq = (url = RELAY_URL) => ({ headers: { 'x-relay-url': url, 'x-relay-token': 'tok' } });

test('direct mode: /alerts goes to the UkraineAlarm API with the API key', async (t) => {
	const { helper, requests } = setup(t, [json(ALERTS)]);
	const res = fakeRes();

	await helper.fetchAlerts(directReq, res);

	assert.deepEqual(res.body, ALERTS);
	assert.equal(requests[0].url, 'https://api.ukrainealarm.com/api/v3/alerts');
	assert.equal(requests[0].headers.Authorization, 'api-key');
	assert.equal(requests[0].headers['X-Relay-Token'], undefined);
});

test('direct mode does not send conditional requests', async (t) => {
	const { helper, requests } = setup(t, [json(ALERTS, { etag: '"a"' }), json(ALERTS, { etag: '"a"' })]);

	await helper.fetchAlerts(directReq, fakeRes());
	await helper.fetchAlerts(directReq, fakeRes());

	assert.equal(requests[1].headers['If-None-Match'], undefined);
});

test('relay mode: /alerts goes to relayUrl with X-Relay-Token and no Authorization', async (t) => {
	const { helper, requests } = setup(t, [json(ALERTS)]);
	const res = fakeRes();

	await helper.fetchAlerts(relayReq(), res);

	assert.deepEqual(res.body, ALERTS);
	assert.equal(requests[0].url, 'https://relay.example/v1/alerts');
	assert.equal(requests[0].headers['X-Relay-Token'], 'tok');
	assert.equal(requests[0].headers.Authorization, undefined);
});

test('relay mode: trailing slashes in relayUrl are ignored', async (t) => {
	const { helper, requests } = setup(t, [json(ALERTS)]);

	await helper.fetchAlerts(relayReq('https://relay.example/v1//'), fakeRes());

	assert.equal(requests[0].url, 'https://relay.example/v1/alerts');
});

test('relay mode: an ETag is revalidated and a 304 returns the last data', async (t) => {
	const { helper, requests } = setup(t, [json(ALERTS, { etag: '"v1"' }), notModified()]);

	const first = fakeRes();
	await helper.fetchAlerts(relayReq(), first);
	const second = fakeRes();
	await helper.fetchAlerts(relayReq(), second);

	assert.equal(requests[0].headers['If-None-Match'], undefined);
	assert.equal(requests[1].headers['If-None-Match'], '"v1"');
	assert.equal(second.statusCode, 200);
	assert.deepEqual(second.body, ALERTS);
});

test('relay mode: new data with a new ETag replaces the cached one', async (t) => {
	const changed = [{ regionId: '12', activeAlerts: [] }];
	const { helper, requests } = setup(t, [
		json(ALERTS, { etag: '"v1"' }),
		json(changed, { etag: '"v2"' }),
		notModified(),
	]);

	await helper.fetchAlerts(relayReq(), fakeRes());
	await helper.fetchAlerts(relayReq(), fakeRes());
	const third = fakeRes();
	await helper.fetchAlerts(relayReq(), third);

	assert.equal(requests[2].headers['If-None-Match'], '"v2"');
	assert.deepEqual(third.body, changed);
});

test('relay mode: an error status is passed on as 500 and keeps the cached ETag', async (t) => {
	const { helper, requests } = setup(t, [
		json(ALERTS, { etag: '"v1"' }),
		json({ error: 'unauthorized' }, { status: 401 }),
		notModified(),
	]);

	await helper.fetchAlerts(relayReq(), fakeRes());
	const failed = fakeRes();
	await helper.fetchAlerts(relayReq(), failed);
	const recovered = fakeRes();
	await helper.fetchAlerts(relayReq(), recovered);

	assert.equal(failed.statusCode, 500);
	assert.match(failed.body.error, /401/);
	assert.equal(requests[2].headers['If-None-Match'], '"v1"');
	assert.deepEqual(recovered.body, ALERTS);
});

test('relay mode: a network failure answers 500', async (t) => {
	const { helper } = setup(t, [new TypeError('fetch failed')]);
	const res = fakeRes();

	await helper.fetchAlerts(relayReq(), res);

	assert.equal(res.statusCode, 500);
});

test('relay mode: a malformed relayUrl answers 400 without any request', async (t) => {
	for (const url of MALFORMED_URLS) {
		const { helper, requests } = setup(t, []);
		const res = fakeRes();

		await helper.fetchAlerts(relayReq(url), res);

		assert.equal(res.statusCode, 400, url);
		assert.match(res.body.error, /Invalid relayUrl/, url);
		assert.equal(requests.length, 0, url);
	}
});

test('relay mode: /regions comes from the relay and is cached on disk', async (t) => {
	const { helper, requests } = setup(t, [json(REGIONS, { etag: '"r"' })]);

	const first = fakeRes();
	await helper.fetchRegions(relayReq(), first);
	const second = fakeRes();
	await helper.fetchRegions(relayReq(), second);

	assert.deepEqual(first.body, REGIONS);
	assert.deepEqual(second.body, REGIONS);
	assert.equal(requests.length, 1, 'a fresh cache must not hit the relay again');
	assert.equal(requests[0].url, 'https://relay.example/v1/regions');
	assert.deepEqual(JSON.parse(fs.readFileSync(helper.regionsCacheFile, 'utf8')), REGIONS);
});

test('both modes: a stale regions cache is served when the refetch fails', async (t) => {
	for (const req of [directReq, relayReq()]) {
		const { helper } = setup(t, [json({}, { status: 503 })]);
		helper.regionsCache = REGIONS;
		helper.regionsCacheTime = 1; // long expired
		const res = fakeRes();

		await helper.fetchRegions(req, res);

		assert.equal(res.statusCode, 200);
		assert.deepEqual(res.body, REGIONS);
	}
});

test('relay mode: a malformed relayUrl is reported even with a stale regions cache', async (t) => {
	const { helper } = setup(t, []);
	helper.regionsCache = REGIONS;
	helper.regionsCacheTime = 1;
	const res = fakeRes();

	await helper.fetchRegions(relayReq('ftp://relay.example/v1'), res);

	assert.equal(res.statusCode, 400);
});

test('direct mode: /alerts carries X-Data-As-Of = fetch time', async (t) => {
	const { helper } = setup(t, [json(ALERTS, { syncedAt: '2020-01-01T00:00:00Z' })]);
	const res = fakeRes();

	await helper.fetchAlerts(directReq, res);

	assertAsOfNow(res);
});

test('relay mode: X-Relay-Synced-At is passed on as X-Data-As-Of, body unchanged', async (t) => {
	const { helper } = setup(t, [json(ALERTS, { etag: '"v1"', syncedAt: '2026-10-28T21:00:00Z' })]);
	const res = fakeRes();

	await helper.fetchAlerts(relayReq(), res);

	assert.equal(res.headers['X-Data-As-Of'], '2026-10-28T21:00:00Z');
	assert.deepEqual(res.body, ALERTS);
});

test('relay mode: a 304 refreshes X-Data-As-Of from the relay, or keeps the last one', async (t) => {
	const { helper } = setup(t, [
		json(ALERTS, { etag: '"v1"', syncedAt: '2026-10-28T21:00:00Z' }),
		notModified({ syncedAt: '2026-10-28T21:02:00Z' }),
		notModified(),
	]);

	await helper.fetchAlerts(relayReq(), fakeRes());
	const confirmed = fakeRes();
	await helper.fetchAlerts(relayReq(), confirmed);
	const silent = fakeRes();
	await helper.fetchAlerts(relayReq(), silent);

	assert.equal(confirmed.headers['X-Data-As-Of'], '2026-10-28T21:02:00Z');
	assert.deepEqual(confirmed.body, ALERTS);
	assert.equal(silent.headers['X-Data-As-Of'], '2026-10-28T21:02:00Z');
});

test('relay mode: no or malformed X-Relay-Synced-At falls back to the fetch time', async (t) => {
	for (const syncedAt of [undefined, 'yesterday-ish']) {
		const { helper } = setup(t, [json(ALERTS, { syncedAt })]);
		const res = fakeRes();

		await helper.fetchAlerts(relayReq(), res);

		assertAsOfNow(res);
	}
});

test('a failed /alerts request sets no X-Data-As-Of', async (t) => {
	const { helper } = setup(t, [json({}, { status: 503 })]);
	const res = fakeRes();

	await helper.fetchAlerts(relayReq(), res);

	assert.equal(res.statusCode, 500);
	assert.equal(res.headers['X-Data-As-Of'], undefined);
});

test('only data sources from config.js are used', async (t) => {
	const { helper, requests } = setup(t, []);
	for (const headers of [
		{},
		{ authorization: 'other-key' },
		{ 'x-relay-url': 'http://192.168.1.1', 'x-relay-token': 'tok' },
		{ 'x-relay-url': RELAY_URL, 'x-relay-token': 'other' },
		{ 'x-relay-url': 'http://192.168.1.1', authorization: 'api-key' },
	]) {
		const res = fakeRes();
		await helper.fetchAlerts({ headers }, res);
		assert.equal(res.statusCode, 403, JSON.stringify(headers));
	}
	assert.equal(requests.length, 0);
});

test('hidden secrets are recognised and replaced by the real values', async (t) => {
	const { helper, requests } = setup(t, [json(ALERTS), json(ALERTS)]);
	const configured = config => ({ modules: [{ module: 'MagicMirror-air-raid-monitor-ua', config }] });

	global.config = configured({ apiKey: 'api-key' });
	global.configRedacted = configured({ apiKey: '**SECRET_KEY**' });
	await helper.fetchAlerts({ headers: { authorization: '**SECRET_KEY**' } }, fakeRes());
	assert.equal(requests[0].headers.Authorization, 'api-key');

	global.config = configured({ relayUrl: RELAY_URL, relayToken: 'tok' });
	global.configRedacted = configured({ relayUrl: RELAY_URL, relayToken: '**SECRET_TOKEN**' });
	await helper.fetchAlerts({ headers: { 'x-relay-url': RELAY_URL, 'x-relay-token': '**SECRET_TOKEN**' } }, fakeRes());
	assert.equal(requests[1].headers['X-Relay-Token'], 'tok');
});

test('a 200 without the expected data is an error and is not cached', async (t) => {
	const { helper } = setup(t, [json({ error: 'maintenance' }), json({ error: 'maintenance' })]);
	const alerts = fakeRes();
	await helper.fetchAlerts(relayReq(), alerts);
	const regions = fakeRes();
	await helper.fetchRegions(relayReq(), regions);

	assert.equal(alerts.statusCode, 500);
	assert.equal(regions.statusCode, 500);
	assert.equal(helper.regionsCache, null);
	assert.equal(fs.existsSync(helper.regionsCacheFile), false);
});

test('a broken regions cache file is ignored', async (t) => {
	const { helper } = setup(t, [json(REGIONS)]);
	fs.writeFileSync(helper.regionsCacheFile, '{"error":"maintenance"}');
	const res = fakeRes();
	await helper.fetchRegions(relayReq(), res);
	assert.deepEqual(res.body, REGIONS);
});

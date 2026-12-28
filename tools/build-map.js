'use strict';

// Generates public/ua-districts.svg and public/ua-communities.json, the shapes of
// the district map. Only needed when the administrative division changes; the
// module itself has no build step. See "Rebuilding the district map" in
// docs/development.md for where the inputs come from.
//
//   node tools/build-map.js <boundaries.geojson> <regions.json> <land-10m.json>

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const MAPSHAPER = 'mapshaper@0.8.37';
const WIDTH = 1000;
const PADDING = 2; // room for the outer stroke
const OUTPUT_DIR = path.join(__dirname, '..', 'public');

// Oblasts the API lists without districts, drawn as one shape each. The districts
// of Crimea are drawn over its shape, which fills the gaps between them.
// The API has no separate region for Sevastopol: it is covered by Crimea (9999).
const UNDIVIDED_OBLASTS = { UA01: '9999', UA85: '9999', UA80: '31' };

// Communities the API lists at the top level, beside the oblasts.
const TOP_LEVEL_COMMUNITIES = { '564': 'UA23060070000082704', '1293': 'UA63120270000028556' };

// API regionId -> KATOTTH code prefixes, where the API still uses a name from
// before a renaming, or where the name alone is ambiguous.
const DISTRICT_CODES = {
	'38': 'UA0702', // Володимир-Волинський -> Володимирський
	'84': 'UA4412', // Сєвєродонецький -> Сіверськодонецький
	'127': 'UA6306', // Красноградський -> Берестинський
};
const COMMUNITY_NAMES = {
	'209': 'Війтівецька',
	'255': 'Володимирська',
	'292': 'Юріївська',
	'305': 'Богинівська',
	'310': 'Яворницька',
	'315': 'Шахтарська',
	'327': 'Самарівська',
	'352': 'Мозолевська',
	'399': 'Мангуська',
	'401': 'Микільська',
	'407': 'Харцизька',
	'417': 'Єнакіївська',
	'428': 'Райгородоцька',
	'471': 'Звягельська',
	'492': 'Дубриницька',
	'557': 'Софіївська',
	'578': 'Кам’янська',
	'614': 'Райхенфельдська',
	'618': 'Гаврилівська',
	'693': 'Глеваська',
	'704': 'Гостомельська',
	'762': 'Кам’янецька',
	'792': 'Великовисківська',
	'803': 'Мілівська',
	'804': 'Айдарська',
	'820': 'Сіверськодонецька',
	'832': 'Шептицька',
	'895': 'Новояворівська',
	'906': 'Синюшинобрідська',
	'932': 'Заводська',
	'933': 'Радісносадівська',
	'950': 'Південноукраїнська',
	'965': 'Таїрівська',
	'971': 'Південнівська',
	'985': 'Чернівська',
	'991': 'Курісівська',
	'993': 'Новокальчівська',
	'1003': 'Буджацька',
	'1006': 'Криничненська',
	'1009': 'Бессарабська',
	'1041': 'Катлабузька',
	'1044': 'Диканська',
	'1192': 'Хутір-Михайлівська',
	'1289': 'Південна',
	'1299': 'Златопільська',
	'1320': 'Пролісненська',
	'1324': 'Берестинська',
	'1328': 'Асканіє-Нова',
	'1433': 'Слобідсько-Кульчієвецька',
	'1445': 'Монастирищенська',
	'1466': 'Руськополянська',
	'1472': 'Слобідська',
	'1476': 'Багачевська',
	'1482': 'Калинопільська',
	'1515': 'Веренчанська',
	'1525': 'Карапчівська',
};
const COMMUNITY_CODES = {
	'353': ['UA12080110000055958'], // Покровська сільська
	'354': ['UA12080090000039979'], // м. Покров
	'969': ['UA51100370000040590'], // м. Чорноморськ
	'970': ['UA51100390000087217'], // Чорноморська селищна
	// Two communities of the Sumy district share this name and the API lists one:
	// draw both rather than miss an alert.
	'1180': ['UA59080130000022249', 'UA59080150000013842'],
};

const normalize = name => name.toLowerCase().replace(/['’ʼ`]/g, "'").trim();

// "м. Буча та Бучанська територіальна громада" -> "бучанська"
const communityName = name => normalize(name)
	.replace(/^м\. ?.* та /, '')
	.replace(/( міська| селищна| сільська)?( територіальна)? громада$/, '');

// The boundaries file holds one feature per line.
function readBoundaries(file) {
	return fs.readFileSync(file, 'utf8').split('\n')
		.map(line => line.replace(/^,|,$/g, ''))
		.filter(line => /^\{"type": ?"Feature"/.test(line))
		.map(line => JSON.parse(line))
		.filter(feature => feature.properties.level <= 3);
}

// KATOTTH code -> { region, oblast } for districts, code -> regionId for communities.
function matchRegions(states, features) {
	const codes = features.map(({ properties }) => properties);
	const districts = {};
	const communities = {};
	const problems = [];

	const oblastPrefixes = {};
	codes.filter(p => p.level === 1).forEach(p => {
		oblastPrefixes[normalize(p.name)] = p.code.slice(0, 4);
	});

	states.forEach(state => {
		const prefix = oblastPrefixes[normalize(state.regionName)];
		(state.regionChildIds || []).forEach(district => {
			const matches = codes.filter(p => p.level === 2 && (DISTRICT_CODES[district.regionId]
				? p.code.startsWith(DISTRICT_CODES[district.regionId])
				: p.code.startsWith(prefix) && normalize(p.name) === normalize(district.regionName)));
			if (matches.length !== 1) {
				problems.push(`district ${district.regionId} ${district.regionName}: ${matches.length} matches`);
				return;
			}
			districts[matches[0].code] = { region: district.regionId, oblast: state.regionId };

			(district.regionChildIds || []).forEach(community => {
				const id = community.regionId;
				const name = communityName(COMMUNITY_NAMES[id] || community.regionName);
				const found = COMMUNITY_CODES[id] || codes
					.filter(p => p.level === 3
						&& p.code.startsWith(matches[0].code.slice(0, 6))
						&& communityName(p.name) === name)
					.map(p => p.code);
				if (found.length !== 1 && !COMMUNITY_CODES[id]) {
					problems.push(`community ${id} ${community.regionName}: ${found.length} matches`);
				}
				found.forEach(code => {
					if (communities[code]) {
						problems.push(`${code} matches both ${communities[code]} and ${id}`);
					}
					communities[code] = id;
				});
			});
		});

		// Districts the API does not list (occupied parts of the Luhansk oblast)
		// still belong to the oblast and take its status.
		codes.filter(p => prefix && p.level === 2 && p.code.startsWith(prefix) && !districts[p.code])
			.forEach(p => { districts[p.code] = { region: null, oblast: state.regionId }; });
	});

	Object.entries(TOP_LEVEL_COMMUNITIES).forEach(([id, code]) => { communities[code] = id; });
	codes.filter(p => p.level === 1 && UNDIVIDED_OBLASTS[p.code.slice(0, 4)]).forEach(p => {
		const id = UNDIVIDED_OBLASTS[p.code.slice(0, 4)];
		districts[p.code] = { region: null, oblast: id };
	});

	return { districts, communities, problems };
}

// Cuts off territorial waters, projects and simplifies. All layers go through
// together, so borders shared between them stay identical.
function simplify(layers, landFile) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ua-map-'));
	try {
		const files = Object.entries(layers).map(([name, features]) => {
			const file = path.join(dir, `${name}.json`);
			fs.writeFileSync(file, JSON.stringify({ type: 'FeatureCollection', features }));
			return file;
		});
		fs.mkdirSync(path.join(dir, 'out'));
		const land = path.join(dir, 'land.json');
		const run = args => execFileSync('npx', ['-y', MAPSHAPER, ...args], { stdio: 'inherit' });
		run([path.resolve(landFile), '-clip', 'bbox=21,43,42,54', '-o', land, 'format=geojson']);
		run(['-i', ...files, 'combine-files', 'snap',
			'-clip', land, 'remove-slivers', 'target=*',
			'-proj', 'webmercator', 'target=*',
			'-simplify', 'weighted', '2.5%', 'keep-shapes',
			'-o', path.join(dir, 'out'), 'format=geojson', 'target=*']);
		return Object.fromEntries(Object.keys(layers).map(name => [
			name,
			JSON.parse(fs.readFileSync(path.join(dir, 'out', `${name}.json`), 'utf8')).features,
		]));
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

const ringsOf = ({ geometry }) => geometry.type === 'Polygon'
	? geometry.coordinates
	: geometry.coordinates.flat();

// Returns a function turning a feature into SVG path data. Coordinates are kept
// as integers of 0.1 px, written relative to the previous point.
function createPathWriter(features) {
	let [minX, minY, maxX, maxY] = [Infinity, Infinity, -Infinity, -Infinity];
	features.flatMap(ringsOf).flat().forEach(([x, y]) => {
		minX = Math.min(minX, x);
		maxX = Math.max(maxX, x);
		minY = Math.min(minY, y);
		maxY = Math.max(maxY, y);
	});
	const scale = (WIDTH - 2 * PADDING) / (maxX - minX);
	const project = ([x, y]) => [
		Math.round(((x - minX) * scale + PADDING) * 10),
		Math.round(((maxY - y) * scale + PADDING) * 10),
	];
	const pair = (x, y) => `${x / 10}${y < 0 ? '' : ' '}${y / 10}`;

	const toPath = feature => ringsOf(feature).map(ring => {
		const points = ring.slice(0, -1).map(project)
			.filter(([x, y], i, all) => i === 0 || x !== all[i - 1][0] || y !== all[i - 1][1]);
		if (points.length < 3) {
			return '';
		}
		const steps = points.slice(1).map(([x, y], i) => pair(x - points[i][0], y - points[i][1]));
		return `M${pair(...points[0])}l${steps.join(' ')}z`;
	}).join('');

	return { toPath, height: Math.ceil((maxY - minY) * scale + 2 * PADDING) };
}

function main([boundariesFile, regionsFile, landFile]) {
	if (!landFile) {
		throw new Error('Usage: node tools/build-map.js <boundaries.geojson> <regions.json> <land-10m.json>');
	}
	const features = readBoundaries(boundariesFile);
	const { states } = JSON.parse(fs.readFileSync(regionsFile, 'utf8'));
	const { districts, communities, problems } = matchRegions(states, features);
	if (problems.length) {
		throw new Error(`Fix the tables at the top of this file:\n${problems.join('\n')}`);
	}

	const layers = simplify({
		districts: features.filter(f => districts[f.properties.code]),
		communities: features.filter(f => communities[f.properties.code]),
		oblasts: features.filter(f => f.properties.level === 1),
	}, landFile);
	const { toPath, height } = createPathWriter(layers.districts);

	const isKyiv = feature => districts[feature.properties.code]?.oblast === '31';
	const districtPath = feature => {
		const { region, oblast } = districts[feature.properties.code];
		const regionAttribute = region ? ` data-region="${region}"` : '';
		return `<path data-oblast="${oblast}"${regionAttribute} d="${toPath(feature)}"/>`;
	};
	const districtPaths = layers.districts.filter(feature => !isKyiv(feature)).map(districtPath);

	const oblastIds = {};
	Object.entries(districts).forEach(([code, { oblast }]) => { oblastIds[code.slice(0, 4)] = oblast; });

	const communityPaths = {};
	layers.communities.forEach(feature => {
		const id = communities[feature.properties.code];
		communityPaths[id] = (communityPaths[id] || '') + toPath(feature);
	});

	// These two are never covered by their district's alert (the API reports them
	// separately), so they are always drawn on top of it.
	const oblastOfTopLevel = { '564': '12', '1293': '22' };
	Object.keys(TOP_LEVEL_COMMUNITIES).forEach(id => {
		districtPaths.push(`<path data-oblast="${oblastOfTopLevel[id]}" data-region="${id}" d="${communityPaths[id]}"/>`);
		delete communityPaths[id];
	});

	const svg = [
		'<!-- Generated by tools/build-map.js. Boundaries © OpenStreetMap contributors, ODbL 1.0 -->',
		`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}" stroke-linecap="round" stroke-linejoin="round">`,
		'<g class="air-raid-districts">',
		...districtPaths,
		'</g>',
		'<g class="air-raid-communities"></g>',
		// Drawn twice: a wider black line under the coloured one.
		'<defs><g id="air-raid-oblast-lines">',
		...layers.oblasts.map(feature => {
			const prefix = feature.properties.code.slice(0, 4);
			const id = UNDIVIDED_OBLASTS[prefix] || oblastIds[prefix];
			return `<path data-border="${id}" d="${toPath(feature)}"/>`;
		}),
		'</g></defs>',
		'<use class="air-raid-oblast-casing" href="#air-raid-oblast-lines"/>',
		'<use class="air-raid-oblast-borders" href="#air-raid-oblast-lines"/>',
		// Kyiv is so small that a border drawn over it would hide its colour. It
		// goes on top, and the CSS puts its border outside the shape.
		'<g class="air-raid-kyiv">',
		...layers.districts.filter(isKyiv).map(districtPath),
		'</g>',
		'</svg>',
		'',
	].join('\n');

	fs.writeFileSync(path.join(OUTPUT_DIR, 'ua-districts.svg'), svg);
	fs.writeFileSync(path.join(OUTPUT_DIR, 'ua-communities.json'), `${JSON.stringify(communityPaths, null, '\t')}\n`);
	const unused = features.filter(({ properties: p }) => p.level === 3 && !communities[p.code]);
	if (unused.length) {
		console.log(`Communities the API does not list: ${unused.map(f => f.properties.name).join(', ')}`);
	}
	console.log(`${districtPaths.length + 1} district shapes, ${Object.keys(communityPaths).length} communities`);
}

main(process.argv.slice(2));

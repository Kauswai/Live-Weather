// Checks which MeteoAlarm warnings reach a place (LiveWeather/hazards.js → meteoalarmWarnings):
// polygon areas by point-in-polygon, named areas by the place's admin names. Run with: node tests/meteoalarm.test.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const sandbox = { window: {}, document: { querySelector: () => null }, console };
vm.runInNewContext(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'LiveWeather', 'hazards.js'), 'utf8'), sandbox);
const { meteoalarmWarnings, areaNameMatch } = sandbox.window.Hazards.lib;

let failed = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  failed += ok ? 0 : 1;
  console.log(`${ok ? '✓' : '✗'} ${name}${ok ? '' : `: got ${JSON.stringify(got)}, expected ${JSON.stringify(want)}`}`);
}

// the shape pipeline/fetch_meteoalarm.py writes
const de = { country: 'DE', ok: true, warnings: [
  { id: 'd1', event: 'frost', level: 'yellow', type: 'low-temperature', onset: '2026-12-06T12:00:00+01:00', expires: '2026-12-07T12:00:00+01:00',
    headline: 'Official WARNING of FROST', sender: 'Deutscher Wetterdienst', web: 'https://dwd.de/warnungen',
    areas: [{ name: 'Kreis Greiz', code: 'DE352' }, { name: 'Kreis Eichstätt', code: 'DE303' }] },
  { id: 'd2', event: 'storm gusts', level: 'orange', type: 'wind', onset: '2026-12-06T12:00:00+01:00', expires: '2026-12-07T12:00:00+01:00',
    headline: 'Official WARNING of STORM GUSTS', sender: 'Deutscher Wetterdienst', areas: [{ name: 'Stadt München', code: 'DE200' }] },
] };
const no = { country: 'NO', ok: true, warnings: [
  { id: 'n1', event: 'Gale', level: 'orange', type: 'wind', onset: '2026-12-02T17:00:00Z', expires: '2026-12-08T12:00:00Z', headline: 'Gale', sender: 'MET Norway',
    areas: [{ name: 'Froeya - Roervik', polys: [[[63.6, 8.2], [63.6, 9.2], [64.2, 9.2], [64.2, 8.2], [63.6, 8.2]]] }] },
  { id: 'n2', event: 'Snow', level: 'yellow', type: 'snow-ice', onset: '2026-12-02T17:00:00Z', expires: '2026-12-08T12:00:00Z', headline: 'Snow', sender: 'MET Norway',
    areas: [{ name: 'Trøndelag', polys: [[[60, 5], [60, 6], [61, 6], [61, 5], [60, 5]]] }] },  // polygon elsewhere: name must not rescue it
] };
const ids = (l) => l.map((w) => w.id);

check('Eichstätt (Landkreis) gets the frost warning',
  ids(meteoalarmWarnings(de, { cc: 'DE', countryName: 'Germany', loc: { lat: 48.89, lon: 11.18 }, admins: ['Eichstätt', 'Landkreis Eichstätt', 'Bavaria'] })), ['ma-d1']);
check('Munich gets only the storm warning',
  ids(meteoalarmWarnings(de, { cc: 'DE', countryName: 'Germany', loc: { lat: 48.14, lon: 11.58 }, admins: ['Munich', 'München', 'Upper Bavaria', 'Bavaria'] })), ['ma-d2']);
check('Berlin gets nothing',
  ids(meteoalarmWarnings(de, { cc: 'DE', countryName: 'Germany', loc: { lat: 52.52, lon: 13.4 }, admins: ['Berlin'] })), []);
check('a German file is never applied in Austria',
  ids(meteoalarmWarnings(de, { cc: 'AT', countryName: 'Austria', loc: { lat: 48.89, lon: 11.18 }, admins: ['Eichstätt'] })), []);
check('inside a Norwegian polygon',
  ids(meteoalarmWarnings(no, { cc: 'NO', countryName: 'Norway', loc: { lat: 63.9, lon: 8.7 }, admins: ['Frøya', 'Trøndelag'] })), ['ma-n1']);
check('outside every Norwegian polygon',
  ids(meteoalarmWarnings(no, { cc: 'NO', countryName: 'Norway', loc: { lat: 59.9, lon: 10.75 }, admins: ['Oslo'] })), []);
check('no data', ids(meteoalarmWarnings(null, { cc: 'DE', loc: { lat: 0, lon: 0 } })), []);

const w = meteoalarmWarnings(de, { cc: 'DE', countryName: 'Germany', loc: { lat: 50.65, lon: 12.2 }, admins: ['Greiz', 'Thuringia'] })[0];
check('warning fields', [w.level, w.icon, w.title, w.agency, w.area, w.source, w.link], ['yellow', '🥶', 'Frost', 'Deutscher Wetterdienst', 'Kreis Greiz', 'official', 'https://dwd.de/warnungen']);

check('name: "Kreis Greiz" ~ "Greiz"', areaNameMatch('Kreis Greiz', ['Greiz'], 'Germany'), true);
check('name: whole words only ("Wiener Neustadt" ≠ "Wien")', areaNameMatch('Wiener Neustadt', ['Wien'], 'Austria'), false);
check('name: accents ignored ("Deux-Sèvres")', areaNameMatch('Deux-Sèvres', ['Deux-Sevres', 'Nouvelle-Aquitaine'], 'France'), true);
check('name: a whole-country area covers everyone', areaNameMatch('Malta', ['Valletta'], 'Malta'), true);
check('name: the country name in admins does not match its regions', areaNameMatch('Malta North', ['Malta'], 'Malta'), false);
check('name: island coast reaches the island', areaNameMatch('Costa - Lanzarote', ['Arrecife', 'Lanzarote', 'Canarias'], 'Spain'), true);
check('name: short names ignored', areaNameMatch('Ost', ['Ost'], 'Austria'), false);

console.log(failed ? `\n${failed} failure(s)` : '\nall MeteoAlarm checks passed');
process.exit(failed ? 1 : 0);

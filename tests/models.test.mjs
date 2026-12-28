// Checks the forecast-model helpers (LiveWeather/models.js): request URLs, per-model ranges, alignment and error scores.
// Run with: node tests/models.test.mjs
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const sandbox = { window: {}, URLSearchParams };
vm.runInNewContext(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'LiveWeather', 'models.js'), 'utf8'), sandbox);
const { Models: M } = sandbox.window;
const HOUR = 3600e3;
let failed = 0;
const eq = (name, got, want) => { const a = JSON.stringify(got), b = JSON.stringify(want); if (a !== b) failed++; console.log(`${a === b ? '✓' : '✗'} ${name}${a === b ? '' : `\n    got  ${a}\n    want ${b}`}`); };

eq('GFS reaches 16 days', M.aheadOptions('gfs'), [0, 1, 3, 5, 7, 10, 16]);
eq('ECMWF reaches 15 days', M.aheadOptions('ecmwf').at(-1), 15);
eq('ICON stops at 7 days', M.aheadOptions('icon'), [0, 1, 3, 5, 7]);
eq('all three: the longest range', M.aheadOptions('all').at(-1), 16);
eq('unknown choice falls back to Auto', M.picked('nope'), ['auto']);

const q = (u) => new URL(u).searchParams;
eq('Auto sends no model id', q(M.forecastURL('1.000', '2.000', 'auto', null)).has('models'), false);
eq('a model id is passed on', q(M.forecastURL('1.000', '2.000', 'icon', 'dwd_icon_seamless')).get('models'), 'dwd_icon_seamless');
const lead = M.leadURL('1.000', '2.000', 3, 'ecmwf_ifs');
eq('past forecasts come from the Previous Runs API', new URL(lead).host, 'previous-runs-api.open-meteo.com');
eq('every past variable names its lead time', q(lead).get('hourly').split(',').every((v) => v.endsWith('_previous_day3')), true);

const r = M.read({ hourly: { time: [0, 3600], temperature_2m_previous_day3: [5, 6] } }, 3);
eq('lead-time keys are read back', [r.time, r.vals.t, r.vals.rh], [[0, HOUR], [5, 6], []]);
eq('all-null response counts as empty', M.isEmpty(M.read({ hourly: { time: [0], temperature_2m: [null] } })), true);

eq('align: gaps stay empty, outside hours are dropped', M.align(HOUR, 4, [0, HOUR, 3 * HOUR, 9 * HOUR], [9, 1, 3, 9]), [1, null, 3, null]);
eq('align: half-hour time zones', M.align(HOUR / 2, 2, [HOUR / 2, 1.5 * HOUR], [1, 2]), [1, 2]);

eq('score: error and bias', M.score([[2, 4, 3]], [1, 5, 3]), [{ n: 3, mae: 2 / 3, bias: 0, sumF: 9, sumO: 9 }]);
eq('score: only hours every model has', M.score([[1, 9, 1], [2, null, 2]], [1, 1, 1]).map((s) => [s.n, s.mae]), [[2, 0], [2, 1]]);
eq('score: a model with no data gives null and does not block the others', M.score([[null, null], [2, 2]], [1, 1]).map((s) => s && s.mae), [null, 1]);
eq('score: nothing observed yet', M.score([[1, 2]], [null, null]), [null]);

console.log(failed ? `\n${failed} check(s) failed` : '\nall model checks passed');
process.exit(failed ? 1 : 0);

/* SkyPulse — forecast models for the timeline chart: which models can be picked, the requests for them, and the
 * arithmetic behind "how good was the forecast". No DOM access; unit-tested in ../tests/models.test.mjs.
 *
 * Two different "past forecasts" exist and must not be mixed up:
 *  - the forecast API's past_days are stitched from the first hours of every run, so they are nearly an analysis;
 *  - the Previous Runs API's `<variable>_previous_dayN` is what the model said N×24 h before each hour.
 * Only the second one says anything about forecast skill, so the observed overlay uses it.
 */
window.Models = (() => {
  'use strict';
  const HOUR = 3600e3;
  /* ids: Open-Meteo has renamed model ids (gfs_seamless → ncep_gfs_seamless …); the next one is tried when an id is
   * refused or comes back empty. days: forecast_days to request; ahead: the longest range offered in the chart. */
  const LIST = {
    auto: { name: 'Auto', long: 'Best model for this place', ids: [null], days: 14, ahead: 14 },
    gfs: { name: 'GFS', long: 'NOAA GFS', ids: ['ncep_gfs_seamless', 'gfs_seamless'], days: 16, ahead: 16, color: '#6db8ff' },
    ecmwf: { name: 'ECMWF', long: 'ECMWF IFS', ids: ['ecmwf_ifs', 'ecmwf_ifs025'], days: 15, ahead: 15, color: '#ffa04d' },
    icon: { name: 'ICON', long: 'DWD ICON', ids: ['dwd_icon_seamless', 'icon_seamless'], days: 8, ahead: 7, color: '#45d99c' },
  };
  const ALL = ['gfs', 'ecmwf', 'icon'];
  const LEADS = [1, 2, 3, 5, 7], BACK = [1, 2, 3, 5, 7];
  /** the models drawn for a choice ('all' = the three side by side) */
  const picked = (choice) => (choice === 'all' ? ALL : [LIST[choice] ? choice : 'auto']);
  const maxAhead = (choice) => Math.max(...picked(choice).map((m) => LIST[m].ahead));
  /** "days ahead" options for a choice: the usual steps, then the model's own limit */
  const aheadOptions = (choice) => { const max = maxAhead(choice); return [0, 1, 3, 5, 7, 10].filter((d) => d < max).concat(max); };

  // chart key → API variable
  const VARS = { t: 'temperature_2m', at: 'apparent_temperature', dp: 'dew_point_2m', rh: 'relative_humidity_2m', cc: 'cloud_cover', cl: 'cloud_cover_low', cm: 'cloud_cover_mid', ch: 'cloud_cover_high',
    pp: 'precipitation_probability', pr: 'precipitation', ws: 'wind_speed_10m', wg: 'wind_gusts_10m', ps: 'pressure_msl' };
  // the one variable per chart tab that is compared between models and with observations (all are archived per lead time)
  const MAIN = { temp: 't', hum: 'rh', cloud: 'cc', rain: 'pr', wind: 'ws', press: 'ps' };

  const base = (lat, lon) => ({ latitude: lat, longitude: lon, timezone: 'auto', timeformat: 'unixtime', wind_speed_unit: 'kmh', past_days: 7 });
  const withId = (q, id) => new URLSearchParams(id ? { ...q, models: id } : q);
  /** a model's latest forecast */
  const forecastURL = (lat, lon, model, id) => 'https://api.open-meteo.com/v1/forecast?' + withId({ ...base(lat, lon), forecast_days: LIST[model].days, hourly: Object.values(VARS).join(',') }, id);
  /** what a model said `lead` days before each hour of the past week */
  const leadURL = (lat, lon, lead, id) => 'https://previous-runs-api.open-meteo.com/v1/forecast?' + withId({ ...base(lat, lon), forecast_days: 1, hourly: Object.values(MAIN).map((k) => `${VARS[k]}_previous_day${lead}`).join(',') }, id);

  const num = (v) => typeof v === 'number' && !Number.isNaN(v);
  /** {t: […], …} by chart key from an API response; missing variables become [] */
  function read(d, lead) {
    const h = d.hourly || {}, vals = {};
    for (const [k, v] of Object.entries(VARS)) vals[k] = h[lead ? `${v}_previous_day${lead}` : v] || [];
    return { time: (h.time || []).map((s) => s * 1000), vals };
  }
  const isEmpty = (r) => !Object.values(r.vals).some((a) => a.some(num));
  /** a series on an hourly grid of n steps starting at t0; null where there is no value */
  function align(t0, n, time, values) {
    const out = new Array(n).fill(null);
    (time || []).forEach((t, j) => { const i = Math.round((t - t0) / HOUR); if (i >= 0 && i < n && num(values?.[j])) out[i] = values[j]; });
    return out;
  }
  /** forecast errors against observations. Every series is scored on the same hours (those they all have), so a model
   * with a gap isn't flattered. Returns one {n, mae, bias, sumF, sumO} per series, or null when it has no data. */
  function score(series, obs) {
    const have = series.map((s) => s.some((v, i) => num(v) && num(obs[i])));
    const hours = obs.map((o, i) => i).filter((i) => num(obs[i]) && series.every((s, j) => !have[j] || num(s[i])));
    return series.map((s, j) => {
      if (!have[j] || !hours.length) return null;
      let abs = 0, dif = 0, sumF = 0, sumO = 0;
      for (const i of hours) { const e = s[i] - obs[i]; abs += Math.abs(e); dif += e; sumF += s[i]; sumO += obs[i]; }
      return { n: hours.length, mae: abs / hours.length, bias: dif / hours.length, sumF, sumO };
    });
  }
  return { LIST, ALL, LEADS, BACK, VARS, MAIN, picked, maxAhead, aheadOptions, forecastURL, leadURL, read, isEmpty, align, score };
})();

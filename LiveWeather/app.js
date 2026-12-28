/* SkyPulse — live weather for your location.
 * Data: Open-Meteo forecast (incl. 15-minute data for the US & Europe) + air-quality APIs (no key), BigDataCloud
 * reverse geocoding. Uses Prefs/Layout (settings.js), WxCache (cache.js), Pulse (pulse.js), Hazards (hazards.js),
 * Storms (storms.js), Models (models.js), Sky (sky.js), FX (fx.js), Solar (sun.js) and WX (icons.js).
 */
(() => {
  'use strict';

  // Right after a deploy the browser can still hold the previous release's page, which then loads this newer
  // script without the elements and modules it needs: fetch the page fresh and reload, once per tab session.
  if (typeof Prefs === 'undefined' || typeof Models === 'undefined' || !document.getElementById('modelTabs')) {
    try {
      if (!sessionStorage.getItem('skypulse.reloaded')) {
        sessionStorage.setItem('skypulse.reloaded', '1');
        fetch(location.href, { cache: 'reload', credentials: 'omit' }).catch(() => null).finally(() => location.reload());
      }
    } catch { /* storage blocked: leave the page as it is */ }
    return;
  }
  try { sessionStorage.removeItem('skypulse.reloaded'); } catch { /* storage blocked */ }

  const $ = (s) => document.querySelector(s);
  const HOUR = 3600e3;
  const QH = 15 * 60e3;           // Open-Meteo refreshes its current conditions every 15 min
  const HZ_MS = 5 * 60e3;         // warnings / cyclone feed polling, independent of the weather refresh
  const MOVE_KM = 1.5;            // re-fetch when the user moves this far
  const FEED_MAX = 60;

  /* ---------------- persistence (per-viewer conveniences only) ---------------- */
  const store = {
    get(k, d) { try { const v = localStorage.getItem('skypulse.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
    set(k, v) { try { localStorage.setItem('skypulse.' + k, JSON.stringify(v)); } catch { /* storage unavailable */ } },
  };
  const P = (k) => Prefs.get(k);

  const S = {
    param: 'temp', src: 'fc', obs: null,
    // timeline chart: model (auto/gfs/ecmwf/icon/all), days back/ahead, forecast-vs-observed overlay and its lead time
    cv: { model: 'auto', back: 2, ahead: 3, verify: false, lead: 1, ...store.get('chart', {}) }, mx: new Map(),
    loc: null, mode: 'gps', watchId: null,
    t: null, aq: null, source: null,
    lastFetch: 0, nextFetch: Infinity, fetching: false, fetchToken: 0, hzAt: 0,
    feed: [], announced: new Map(), prevSnap: null, prevPulse: null,
    chart: null, q15Chart: null, chartAnimate: true,
  };

  /* ---------------- units & formatting (all driven by the settings) ---------------- */
  const num = (v) => typeof v === 'number' && !Number.isNaN(v);
  const isF = () => P('temp') === 'F';
  const isK = () => P('temp') === 'K';
  const cT = (c) => (isF() ? c * 9 / 5 + 32 : isK() ? c + 273.15 : c);
  const tU = () => (isK() ? 'K' : '°' + P('temp'));
  const fT = (c) => (num(c) ? Math.round(cT(c)) + (isK() ? ' K' : '°') : '–');
  const dT = (d) => (isF() ? d * 9 / 5 : d);
  const WIND = { kmh: [1, 'km/h'], mph: [0.621371, 'mph'], ms: [1 / 3.6, 'm/s'], kn: [1 / 1.852, 'kn'] };
  const cW = (k) => k * WIND[P('wind')][0];
  const wU = () => WIND[P('wind')][1];
  const fW = (k) => { if (!num(k)) return '–'; const v = cW(k); return P('wind') === 'ms' && v < 10 ? v.toFixed(1) : String(Math.round(v)); };
  const isIn = () => P('precip') === 'in', isCm = () => P('precip') === 'cm';
  const cP = (mm) => (isIn() ? mm / 25.4 : isCm() ? mm / 10 : mm);
  const pU = () => (isIn() ? 'in' : isCm() ? 'cm' : 'mm');
  const fP = (mm) => { const v = cP(mm || 0); return isIn() || isCm() ? v.toFixed(2) : v < 10 ? v.toFixed(1) : String(Math.round(v)); };
  const isMi = () => P('dist') === 'mi';
  const cV = (m) => (isMi() ? m / 1609.34 : m / 1000);
  const vU = () => (isMi() ? 'mi' : 'km');
  const fV = (m) => (num(m) ? `${cV(m) >= 10 ? Math.round(cV(m)) : cV(m).toFixed(1)} ${vU()}` : '–');
  const fD = (km) => (num(km) ? `${Math.round(isMi() ? km / 1.609344 : km).toLocaleString()} ${vU()}` : '–');
  const PRESS = { hPa: [1, 'hPa', 0], inHg: [0.0295300, 'inHg', 2], mmHg: [0.750062, 'mmHg', 0] };
  const cPr = (h) => h * PRESS[P('pressure')][0];
  const prU = () => PRESS[P('pressure')][1];
  const prD = () => PRESS[P('pressure')][2];
  const fPr = (h) => (num(h) ? cPr(h).toFixed(prD()) : '–');
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  /** only http(s) links from feeds may become href/src */
  const safeUrl = (u) => { try { const x = new URL(String(u), location.href); return x.protocol === 'https:' || x.protocol === 'http:' ? x.href : null; } catch { return null; } };
  const signed = (v, digits = 0) => (v > 0 ? '+' : v < 0 ? '−' : '±') + Math.abs(v).toFixed(digits);

  // Times are displayed in the *location's* time zone, in the chosen 12/24-hour style.
  let TZ;
  const fmtCache = new Map();
  const cycle = () => ({ '12': 'h12', '24': 'h23' }[P('clock')]);
  function fmt(ms, opts) {
    const hc = opts.hour ? cycle() : undefined;
    const key = TZ + (hc || '') + JSON.stringify(opts);
    let f = fmtCache.get(key);
    if (!f) {
      const o = hc ? { ...opts, hourCycle: hc } : opts;
      try { f = new Intl.DateTimeFormat(undefined, { timeZone: TZ, ...o }); } catch { f = new Intl.DateTimeFormat(undefined, o); }
      fmtCache.set(key, f);
    }
    return f.format(ms);
  }
  const fmtHM = (ms) => fmt(ms, { hour: 'numeric', minute: '2-digit' });
  const fmtH = (ms) => (cycle() === 'h23' ? fmt(ms, { hour: '2-digit', minute: '2-digit' }) : fmt(ms, { hour: 'numeric' }));
  const fmtDay = (ms) => fmt(ms, { weekday: 'short' });
  const fmtDate = (ms) => fmt(ms, { month: 'short', day: 'numeric' });
  const hourOf = (ms) => {
    const key = 'h23' + TZ;
    let f = fmtCache.get(key);
    if (!f) { try { f = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hourCycle: 'h23' }); } catch { f = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', hourCycle: 'h23' }); } fmtCache.set(key, f); }
    return parseInt(f.format(ms), 10) % 24;
  };
  const dur = (ms) => { const m = Math.round(Math.abs(ms) / 60e3); const h = Math.floor(m / 60); return h ? `${h}h ${m % 60}m` : `${m} min`; };
  const deviceTime = (ms) => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit', ...(cycle() ? { hourCycle: cycle() } : {}) });
  const ago = (ms) => { const s = Math.round((Date.now() - ms) / 1000); if (s < 10) return 'just now'; if (s < 60) return `${s}s ago`; const m = Math.round(s / 60); if (m < 60) return `${m} min ago`; const h = Math.round(m / 60); return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`; };

  /* ---------------- descriptors ---------------- */
  const DIRS = ['N', 'NNE', 'NE', 'ENE', 'E', 'ESE', 'SE', 'SSE', 'S', 'SSW', 'SW', 'WSW', 'W', 'WNW', 'NW', 'NNW'];
  const dirName = (d) => DIRS[Math.round(((d % 360) + 360) % 360 / 22.5) % 16];
  const beaufort = (k) => k < 1 ? 'Calm' : k < 6 ? 'Light air' : k < 12 ? 'Light breeze' : k < 20 ? 'Gentle breeze' : k < 29 ? 'Moderate breeze' : k < 39 ? 'Fresh breeze' : k < 50 ? 'Strong breeze' : k < 62 ? 'Near gale' : k < 75 ? 'Gale' : k < 89 ? 'Strong gale' : 'Storm';
  const uvCat = (u) => u < 3 ? 'Low' : u < 6 ? 'Moderate' : u < 8 ? 'High' : u < 11 ? 'Very high' : 'Extreme';
  const dewCat = (d) => d < 10 ? 'Dry' : d < 13 ? 'Comfortable' : d < 16 ? 'Pleasant' : d < 18 ? 'Slightly humid' : d < 21 ? 'Humid' : d < 24 ? 'Very humid' : 'Oppressive';
  const aqiCat = (a) => a <= 50 ? ['Good', '#4fd18b'] : a <= 100 ? ['Moderate', '#ffd23f'] : a <= 150 ? ['Unhealthy for sensitive groups', '#ff9a3d'] : a <= 200 ? ['Unhealthy', '#ff5a5a'] : a <= 300 ? ['Very unhealthy', '#b06bff'] : ['Hazardous', '#a3324a'];
  const visCat = (m) => m >= 10000 ? 'Excellent' : m >= 4000 ? 'Good' : m >= 1000 ? 'Moderate — haze or mist' : 'Poor — fog';
  const isWet = (c) => (c >= 51 && c <= 67) || (c >= 80 && c <= 82) || c >= 95;
  const isSnow = (c) => (c >= 71 && c <= 77) || c === 85 || c === 86;
  const cond = (c) => WX.WMO[c] ?? 'Unknown';

  /* ---------------- network ---------------- */
  /** fetch JSON with a timeout; transient failures (5xx, 429, network) are retried twice with backoff */
  async function getJSON(url, ms = 15000, retries = 2) {
    for (let attempt = 0; ; attempt++) {
      const ctl = new AbortController();
      const timer = setTimeout(() => ctl.abort(), ms);
      let transient = false;
      try {
        const r = await fetch(url, { signal: ctl.signal, credentials: 'omit' });
        if (!r.ok) { transient = r.status >= 500 || r.status === 429; throw new Error(`HTTP ${r.status}`); }
        return await r.json();
      } catch (e) {
        if (e.name === 'TypeError') transient = true; // network error
        if (!transient || attempt >= retries) throw new Error(e.name === 'AbortError' ? 'request timed out' : e.message);
      } finally { clearTimeout(timer); }
      await new Promise((res) => setTimeout(res, 1200 * (attempt + 1) ** 2));
    }
  }

  const HOURLY = ['temperature_2m', 'relative_humidity_2m', 'dew_point_2m', 'apparent_temperature', 'precipitation_probability', 'precipitation', 'weather_code', 'pressure_msl', 'cloud_cover', 'cloud_cover_low', 'cloud_cover_mid', 'cloud_cover_high', 'visibility', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'uv_index', 'is_day'];
  const CURRENT = ['temperature_2m', 'relative_humidity_2m', 'apparent_temperature', 'is_day', 'precipitation', 'weather_code', 'cloud_cover', 'pressure_msl', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m'];
  // humidity at ~1.5 / 3 / 5.5 / 9 km for the sky-colour comment (dropped again by the 'legacy' fallback request)
  const HOURLY_SKY = ['relative_humidity_850hPa', 'relative_humidity_700hPa', 'relative_humidity_500hPa', 'relative_humidity_300hPa'];
  const DAILY = ['weather_code', 'temperature_2m_max', 'temperature_2m_min', 'sunrise', 'sunset', 'precipitation_sum', 'precipitation_probability_max', 'wind_gusts_10m_max', 'uv_index_max'];
  // 15-minute variables for the US & Europe (Open-Meteo serves these free; native 15-min models there)
  const MIN15 = ['precipitation', 'rain', 'snowfall', 'temperature_2m', 'apparent_temperature', 'relative_humidity_2m', 'weather_code', 'wind_speed_10m', 'wind_direction_10m', 'wind_gusts_10m', 'visibility', 'is_day'];
  const EUROPE = new Set('AD AL AT AX BA BE BG BY CH CY CZ DE DK EE ES FI FO FR GB GG GI GR HR HU IE IM IS IT JE LI LT LU LV MC MD ME MK MT NL NO PL PT RO RS SE SI SK SM UA VA XK'.split(' '));
  /** 15-minute data wanted for this place? (country when known, else a rough US/Europe box) */
  function wants15(loc) {
    if (P('min15') === 'off') return false;
    if (loc.cc) return loc.cc === 'US' || EUROPE.has(loc.cc);
    const { lat, lon } = loc;
    return (lat > 24 && lat < 50 && lon > -125 && lon < -66) || (lat > 51 && lat < 72 && lon > -170 && lon < -129) || (lat > 34 && lat < 72 && lon > -25 && lon < 45);
  }
  // 7 days back and 14 ahead: the timeline chart's longest range and the daily list
  const PAST_DAYS = 7, FC_DAYS = 14;
  // coordinates sent to third parties are rounded to 3 decimals (~110 m): plenty for weather, kinder to privacy
  const r3 = (v) => v.toFixed(3);
  /** mode: 'm15' (rich 15-min), 'std' (15-min precipitation only), 'legacy' (fallback with no step limits) */
  const forecastURL = ({ lat, lon }, mode) => 'https://api.open-meteo.com/v1/forecast?' + new URLSearchParams({
    latitude: r3(lat), longitude: r3(lon), timezone: 'auto', timeformat: 'unixtime',
    past_days: PAST_DAYS, forecast_days: FC_DAYS, wind_speed_unit: 'kmh',
    current: CURRENT.join(','), hourly: (mode === 'legacy' ? HOURLY : HOURLY.concat(HOURLY_SKY)).join(','), daily: DAILY.join(','),
    minutely_15: mode === 'm15' ? MIN15.join(',') : 'precipitation',
    ...(mode === 'legacy' ? {} : { forecast_minutely_15: 96, past_minutely_15: 4 }),
  });
  /* Observed history (chart's Observed tab): Open-Meteo's historical-weather API. Its default "best match" blends the
   * ECMWF IFS analysis (9 km, updated every 6 h, no delay) with ERA5/ERA5-Land reanalysis (5-day delay): gridded
   * values that assimilate station, satellite, aircraft and balloon observations, so it is the closest global,
   * keyless stand-in for "what actually happened". Not every hour up to now is out yet; the chart says where it ends. */
  const OBS_VARS = { t: 'temperature_2m', rh: 'relative_humidity_2m', dp: 'dew_point_2m', at: 'apparent_temperature', pr: 'precipitation',
    cc: 'cloud_cover', cl: 'cloud_cover_low', cm: 'cloud_cover_mid', ch: 'cloud_cover_high', ws: 'wind_speed_10m', wg: 'wind_gusts_10m', ps: 'pressure_msl' };
  const archiveURL = ({ lat, lon }, from, to) => 'https://archive-api.open-meteo.com/v1/archive?' + new URLSearchParams({
    latitude: r3(lat), longitude: r3(lon), timezone: 'auto', timeformat: 'unixtime', wind_speed_unit: 'kmh',
    start_date: from, end_date: to, hourly: Object.values(OBS_VARS).join(','),
  });
  const aqURL = ({ lat, lon }, sky = true) => 'https://air-quality-api.open-meteo.com/v1/air-quality?' + new URLSearchParams({
    latitude: r3(lat), longitude: r3(lon), current: 'us_aqi,pm2_5,pm10' + (sky ? ',aerosol_optical_depth,dust,carbon_monoxide,carbon_dioxide,nitrogen_dioxide,sulphur_dioxide,ozone,ammonia,methane,us_aqi_pm2_5,us_aqi_pm10,us_aqi_nitrogen_dioxide,us_aqi_ozone,us_aqi_sulphur_dioxide,us_aqi_carbon_monoxide' : ''), timezone: 'auto',
  });
  /** air quality incl. aerosols for the sky comment; if the extra fields are refused, the plain request */
  const fetchAQ = (loc) => getJSON(aqURL(loc), 10000).catch((e) => (/HTTP 400/.test(e.message) ? getJSON(aqURL(loc, false), 10000) : null)).catch(() => null);
  const reverseURL = ({ lat, lon }) => 'https://api.bigdatacloud.net/data/reverse-geocode-client?' + new URLSearchParams({
    latitude: r3(lat), longitude: r3(lon), localityLanguage: 'en',
  });
  const searchURL = (q) => 'https://geocoding-api.open-meteo.com/v1/search?' + new URLSearchParams({ name: q, count: 7, language: 'en', format: 'json' });

  /** a search result's region; Antarctic places (south of 60° S) often come without a country */
  const countryOf = (r) => r.country || (r.country_code === 'AQ' || r.latitude <= -60 ? 'Antarctica' : '');
  const stationNear = (lat, lon) => (typeof Stations !== 'undefined' ? Stations.nearest(lat, lon, 30) : null);

  async function reverseGeocode(loc) {
    // at a research station, name it after the station (no request needed)
    const st = stationNear(loc.lat, loc.lon);
    if (st) return { name: st.name, sub: [st.admin1, st.country].filter(Boolean).join(', '), cc: st.country_code, country: st.country, admins: [st.name] };
    const r = await getJSON(reverseURL(loc), 8000);
    const country = r.countryName || (loc.lat <= -60 ? 'Antarctica' : '');
    const name = r.city || r.locality || r.principalSubdivision || country;
    if (!name) return null;
    const sub = [r.city && r.locality && r.locality !== r.city ? r.locality : null, r.principalSubdivision, country].filter((x) => x && x !== name).join(', ');
    // finest → coarsest, state last: used to match local (district/state) warnings
    const adm = (r.localityInfo?.administrative || []).filter((a) => a.adminLevel > 4 && a.name).sort((a, b) => b.adminLevel - a.adminLevel).map((a) => a.name);
    const admins = [...new Set([r.city, r.locality, ...adm, r.principalSubdivision].filter(Boolean))];
    return { name, sub, cc: r.countryCode || (loc.lat <= -60 ? 'AQ' : undefined), country, admins };
  }

  /* ---------------- data processing ---------------- */
  function processData(d) {
    TZ = d.timezone;
    fmtCache.clear();
    const ms = (a) => a.map((s) => s * 1000);
    const h = d.hourly, dl = d.daily;
    const H = {
      time: ms(h.time), t: h.temperature_2m, rh: h.relative_humidity_2m, dp: h.dew_point_2m, at: h.apparent_temperature,
      pp: h.precipitation_probability, pr: h.precipitation, wc: h.weather_code, ps: h.pressure_msl,
      cc: h.cloud_cover, cl: h.cloud_cover_low, cm: h.cloud_cover_mid, ch: h.cloud_cover_high, vis: h.visibility,
      ws: h.wind_speed_10m, wd: h.wind_direction_10m, wg: h.wind_gusts_10m, uv: h.uv_index, day: h.is_day,
      rh850: h.relative_humidity_850hPa || [], rh700: h.relative_humidity_700hPa || [], rh500: h.relative_humidity_500hPa || [], rh300: h.relative_humidity_300hPa || [],
    };
    const D = {
      time: ms(dl.time), wc: dl.weather_code, tmax: dl.temperature_2m_max, tmin: dl.temperature_2m_min,
      sr: ms(dl.sunrise), ss: ms(dl.sunset), prs: dl.precipitation_sum, ppm: dl.precipitation_probability_max,
      gmax: dl.wind_gusts_10m_max, uvm: dl.uv_index_max,
    };
    const m = d.minutely_15;
    const M = m && Array.isArray(m.time) ? {
      time: ms(m.time), pr: m.precipitation || [], t: m.temperature_2m, at: m.apparent_temperature, rh: m.relative_humidity_2m, wc: m.weather_code,
      ws: m.wind_speed_10m, wd: m.wind_direction_10m, wg: m.wind_gusts_10m, vis: m.visibility, rain: m.rain, snow: m.snowfall, day: m.is_day,
    } : null;
    const c = d.current;
    const cur = {
      time: c.time * 1000, t: c.temperature_2m, rh: c.relative_humidity_2m, at: c.apparent_temperature, day: !!c.is_day,
      pr: c.precipitation, wc: c.weather_code, cc: c.cloud_cover, ps: c.pressure_msl, ws: c.wind_speed_10m, wd: c.wind_direction_10m, wg: c.wind_gusts_10m,
    };
    const rich = !!(M && Array.isArray(M.t) && M.t.some(num));
    return { H, D, M, cur, rich, elev: d.elevation, tzAbbr: d.timezone_abbreviation };
  }

  /** index of the hour containing `ms` (hourly data is evenly spaced in UTC). */
  const hIdx = (ms) => clamp(Math.floor((ms - S.t.H.time[0]) / HOUR), 0, S.t.H.time.length - 1);
  const nowIdx = () => hIdx(Date.now());
  /** linear interpolation of an hourly series at time ms */
  function at(k, ms) {
    const { H } = S.t; const i = hIdx(ms); const a = H[k][i], b = H[k][i + 1];
    if (!num(a)) return b; if (!num(b)) return a;
    return a + (b - a) * clamp((ms - H.time[i]) / HOUR, 0, 1);
  }
  const dIdx = (ms) => { const { D } = S.t; let i = 0; while (i + 1 < D.time.length && D.time[i + 1] <= ms) i++; return i; };

  /* ---------------- Pulse Advisor ---------------- */
  const computePulse = () => Pulse.compute({ t: S.t, now: Date.now(), win: P('pulseWin'), thr: P('pulseThr'), profile: P('profile'), hz: S.hz, aq: S.aq?.current, condNow: condNow() });

  /* ---------------- rendering ---------------- */
  const ICON = {
    thermo: '<path d="M14 14.8V4a2 2 0 1 0-4 0v10.8a4 4 0 1 0 4 0z"/>',
    drop: '<path d="M12 3s-6 6.5-6 11a6 6 0 0 0 12 0c0-4.5-6-11-6-11z"/>',
    cloud: '<path d="M17.5 19H8a5 5 0 1 1 .9-9.9A6 6 0 0 1 20 11a4 4 0 0 1-2.5 8z"/>',
    wind: '<path d="M3 8h11a3 3 0 1 0-3-3M3 12h16a3 3 0 1 1-3 3M3 16h8"/>',
    gauge: '<path d="M12 14l4-4"/><path d="M3.3 17a10 10 0 1 1 17.4 0"/>',
    rain: '<path d="M16 14v6M8 14v6M12 16v6"/><path d="M20 16.6A5 5 0 0 0 18 7h-1.3A8 8 0 1 0 4 15.3"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    moon: '<path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5z"/>',
    leaf: '<path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.5 19 2c1 2 2 4.2 2 8 0 5.5-4.8 10-10 10z"/><path d="M2 21c0-3 1.9-5.4 5.2-6"/>',
  };
  const ico = (k) => `<svg viewBox="0 0 24 24" aria-hidden="true">${ICON[k]}</svg>`;
  const trendHTML = (diff, unitTxt, digits = 0, eps = 0.05) => {
    if (!num(diff)) return '';
    const cls = diff > eps ? 'up' : diff < -eps ? 'down' : 'flat';
    const arrow = cls === 'up' ? '▲' : cls === 'down' ? '▼' : '■';
    return `<span class="t-trend ${cls}">${arrow} ${signed(diff, digits)}${unitTxt}</span>`;
  };

  // one section failing to draw must not take the page down with it: log it, keep going
  const failed = new Set();
  function safely(name, fn) {
    try { return fn(); } catch (e) {
      console.error(`SkyPulse: ${name} failed`, e);
      if (!failed.has(name + e.message)) { failed.add(name + e.message); feed('err', '⚠️', `Couldn't draw the ${name} (${e.message}). The rest of the page still works.`); }
      return undefined;
    }
  }
  const NO_PULSE = { level: 0, tone: 'clear', levelName: '–', verdict: 'Advisor unavailable', detail: '', icon: 'closed', topKey: 'none', notes: [], gear: [], factors: [], advisories: [], moreWarnings: 0, threat: null,
    rain: { level: 0, maxP: 0, sum: 0, idx: [], firstRain: null, rainingNow: false, clearsAt: null } };
  const updatePulse = () => { S.pulse = safely('Pulse Advisor', computePulse) || S.pulse || NO_PULSE; };

  function renderAll() {
    if (!S.t) return;
    safely('weather effects', applyFx);
    updatePulse();
    [['current conditions', renderHero], ['sun times', renderSun], ['Pulse Advisor', renderPulse], ['detail tiles', renderTiles], ['sun tracker', updateSunTracker], ['moon tracker', updateMoonTracker],
      ['15-minute outlook', renderQ15], ['chart', renderChart], ['hourly forecast', renderHourly], ['14-day forecast', renderDaily], ['look-back', renderPast], ['status line', renderStatus]]
      .forEach(([name, fn]) => safely(name, fn));
  }

  /* ---------------- stormy conditions (WX.stormy) ---------------- */
  // short-fused watches (tornado, severe thunderstorm) count; hurricane/tropical-storm watches are about later
  const STORM_WARN = /tornado|hurricane|typhoon|tropical storm|cyclon|severe thunderstorm|high wind|extreme wind|storm warning|gale|blizzard|squall|derecho|strong wind/i;
  const stormWarnIn = (t0, t1) => (S.hz?.warnings || []).find((w) => w.source === 'official' && w.level !== 'info' && w.local !== false && w.scope !== 'storm'
    && STORM_WARN.test(w.title || '') && !/statement|outlook/i.test(w.title) && !(/watch/i.test(w.title) && !/tornado|severe thunderstorm/i.test(w.title))
    && (!num(w.start) || w.start <= t1) && (!num(w.end) || w.end >= t0)) || null;
  /** "Stormy" (or null) for weather x = { wc, ws, wg, pr, ps } between t0 and t1, adding the nearest cyclone's modelled
   *  winds here (hourly series from hazards.js) and storm-type warnings in force */
  function stormyIn(x, t0, t1 = t0) {
    const pts = (S.hz?.threat?.series || []).filter((p) => p.t >= t0 - 45 * 60e3 && p.t <= t1 + 45 * 60e3);
    const tcKt = pts.reduce((m, p) => Math.max(m, p.sust || 0), 0), tcKm = pts.reduce((m, p) => Math.min(m, p.dKm), Infinity);
    const warn = stormWarnIn(t0, t1);
    const r = WX.stormy({ ...x, tcKt, tcNear: tcKm <= 250, warn: !!warn });
    return r && { ...r, tcKt, tcKm, warn };
  }
  const stormyNow = () => (S.t ? stormyIn(S.t.cur, Date.now()) : null);
  const condNow = () => stormyNow()?.label || cond(S.t.cur.wc);
  const isStormIcon = (r) => !!r && (r.label === 'Stormy' || r.label === 'Snowstorm');
  function stormyText(r, x) {
    const th = S.hz?.threat, nm = th ? `${th.s.classText || 'Tropical cyclone'} ${th.s.name}` : 'A tropical cyclone';
    if (r.why === 'tc') return `${nm}: winds near ${fW(r.tcKt * 1.852)} ${wU()} here.`;
    if (r.why === 'tc-bands') return `In the rain bands of ${nm}, ${fD(r.tcKm)} away.`;
    if (r.why === 'warning') return `${r.warn.agency || 'Official'}: ${r.warn.title} in force.`;
    const wind = `Winds ${fW(x.ws)} ${wU()}, gusts ${fW(x.wg)} ${wU()}`;
    return r.why === 'low' ? `${wind} around a deep low (${fPr(x.ps)} ${prU()}).` : `${wind}.`;
  }

  function renderHero() {
    const { cur, H, D } = S.t; const now = Date.now(); const di = dIdx(now);
    const storm = stormyNow();
    $('#placeName').textContent = S.loc.name || `${Math.abs(S.loc.lat).toFixed(2)}°${S.loc.lat >= 0 ? 'N' : 'S'}, ${Math.abs(S.loc.lon).toFixed(2)}°${S.loc.lon >= 0 ? 'E' : 'W'}`;
    $('#placeSub').textContent = S.loc.sub || (S.loc.source === 'gps' ? 'Your current location' : S.loc.source === 'saved' ? 'Your saved location' : '');
    $('#heroIcon').innerHTML = WX.iconSVG(cur.wc, cur.day, 110, isStormIcon(storm));
    $('#heroTemp').textContent = fT(cur.t);
    $('#heroCond').textContent = storm?.label || cond(cur.wc);
    $('#heroFeels').textContent = `Feels like ${fT(cur.at)}`;
    $('#heroHiLo').textContent = `H ${fT(D.tmax[di])}  ·  L ${fT(D.tmin[di])}`;

    const parts = storm ? [stormyText(storm, cur)] : [];
    const y = at('t', now - 24 * HOUR);
    if (num(y)) {
      const diff = dT(cur.t - y);
      parts.push(Math.abs(diff) < 1 ? 'About the same temperature as this time yesterday.' : `${Math.round(Math.abs(diff))}° ${diff > 0 ? 'warmer' : 'cooler'} than this time yesterday.`);
    }
    // trend over next 6 h
    let hi = -Infinity, hiI = null, lo = Infinity, loI = null;
    for (let i = nowIdx() + 1; i <= nowIdx() + 6 && i < H.time.length; i++) {
      if (H.t[i] > hi) { hi = H.t[i]; hiI = i; }
      if (H.t[i] < lo) { lo = H.t[i]; loI = i; }
    }
    if (hiI != null && hi - cur.t >= 1.5) parts.push(`Warming to ${fT(hi)} by ${fmtH(H.time[hiI])}.`);
    else if (loI != null && cur.t - lo >= 1.5) parts.push(`Cooling to ${fT(lo)} by ${fmtH(H.time[loI])}.`);
    const u = S.pulse.rain;
    if (u.level === 0) parts.push(`Rain unlikely in the next ${P('pulseWin')} h.`);
    else if (u.rainingNow) parts.push(u.clearsAt ? `Rain should ease around ${fmtHM(u.clearsAt)}.` : 'Wet weather continues.');
    else if (u.firstRain) parts.push(`Rain possible from ${fmtHM(u.firstRain)}.`);
    $('#heroSummary').textContent = parts.join(' ');
  }

  // first and last day of the polar day or polar night that contains the local date `mid` (searched up to ~6 months each way)
  const SUNSPAN = { key: null };
  function polarSpan(mid, lat, lon, off, kind) {
    const key = `${mid}|${lat}|${lon}|${kind}`;
    if (SUNSPAN.key === key) return SUNSPAN.v;
    const walk = (step) => { let k = 0; while (Math.abs(k) < 190 && Solar.times(mid + (k + step) * DAY, lat, lon, off).polar === kind) k += step; return Math.abs(k) < 190 ? mid + k * DAY : null; };
    SUNSPAN.key = key; SUNSPAN.v = { first: walk(-1), last: walk(1) };
    return SUNSPAN.v;
  }
  const dayMonth = (utcMid) => new Date(utcMid).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });

  // hero sun card: decided from the sun's computed altitude (sun.js), not the API's sunrise/sunset, which reads
  // "12:00 AM" for both when the sun never sets and leaves gaps when it never rises
  function renderSun() {
    const { lat, lon } = S.t; const off = S.t.offset ?? 0; const now = Date.now();
    const mid = localMidnightUTC(now);
    const today = Solar.times(mid, lat, lon, off);
    const dot = $('#sunDot'), prog = $('#sunArcProgress');
    const set = (riseLbl, riseTxt, cLbl, cTxt, setLbl, setTxt) => {
      $('#sunriseLabel').textContent = riseLbl; $('#sunrise').textContent = riseTxt;
      $('#dayLenLabel').textContent = cLbl; $('#dayLen').textContent = cTxt;
      $('#sunsetLabel').textContent = setLbl; $('#sunset').textContent = setTxt;
    };
    const place = (f, night, full) => {
      const ang = Math.PI * (1 - clamp(f, 0, 1));
      const x = 120 + 100 * Math.cos(ang), y = 100 - 100 * Math.sin(ang);
      dot.setAttribute('cx', x.toFixed(1)); dot.setAttribute('cy', y.toFixed(1));
      dot.classList.toggle('night', night);
      prog.setAttribute('d', full ? 'M20 100 A100 100 0 0 1 220 100' : night && f <= 0 ? 'M20 100' : `M20 100 A100 100 0 0 1 ${x.toFixed(1)} ${y.toFixed(1)}`);
    };
    const card = $('.sun-box'); card.classList.toggle('polar-day', today.polar === 'day'); card.classList.toggle('polar-night', today.polar === 'night');

    if (today.polar) {
      const sp = polarSpan(mid, lat, lon, off, today.polar);
      const endTxt = sp.last != null ? dayMonth(sp.last + DAY) : 'after 6 months';
      if (today.polar === 'day') {
        // the sun circles the sky without setting: whole arc lit, dot moves through the day
        place((now - (mid - off)) / DAY, false, true);
        set(sp.first != null ? 'Midnight sun since' : 'Sunrise', sp.first != null ? dayMonth(sp.first) : '—',
          'Polar day', 'Sun up all day', 'Next sunset', endTxt);
      } else {
        // the sun stays below the horizon: no arc, dot parked under the horizon line
        dot.setAttribute('cx', '120'); dot.setAttribute('cy', '112'); dot.classList.add('night'); prog.setAttribute('d', 'M20 100');
        set(sp.first != null ? 'Polar night since' : 'Sunset', sp.first != null ? dayMonth(sp.first) : '—',
          'Polar night', 'No sunrise today', 'Next sunrise', endTxt);
      }
      return;
    }

    const sr = today.rise, ss = today.set;
    if (num(sr) && num(ss) && ss > sr) {
      place((now - sr) / (ss - sr), now < sr || now > ss, false);
      if (now < sr) set('Sunrise', fmtHM(sr), 'Sunrise in', dur(sr - now), 'Sunset', fmtHM(ss));
      else if (now > ss) {
        const nsr = Solar.times(mid + DAY, lat, lon, off);
        set('Sunrise', fmtHM(sr), nsr.polar === 'night' ? 'Polar night' : 'Sunrise in', nsr.polar === 'night' ? 'from tomorrow' : num(nsr.rise) ? dur(nsr.rise - now) : '–', 'Sunset', fmtHM(ss));
      } else set('Sunrise', fmtHM(sr), 'Sunset in', dur(ss - now), 'Sunset', fmtHM(ss));
      return;
    }

    // first or last day of a polar day or night: only one of sunrise / sunset happens
    const f = (now - (mid - off)) / DAY;
    if (num(sr) && now < sr) { place(0, true, false); set('Sunrise', fmtHM(sr), 'Sunrise in', dur(sr - now), 'Sunset', 'None today'); }
    else if (num(sr)) { place(f, false, false); set('Sunrise', fmtHM(sr), 'Midnight sun', 'begins today', 'Sunset', 'None today'); }
    else if (num(ss) && now < ss) { place(f, false, false); set('Sunrise', 'None today', 'Sunset in', dur(ss - now), 'Sunset', fmtHM(ss)); }
    else if (num(ss)) { place(1, true, false); set('Sunrise', 'None today', 'Daylight today', dur(today.dayLen), 'Sunset', fmtHM(ss)); }
    else { place(f, today.dayLen < DAY / 2, false); set('Sunrise', '—', 'Daylight today', dur(today.dayLen), 'Sunset', '—'); }
  }

  // ring of six level segments (0 clear … 5 extreme), lit up to the current level
  const TONE_COL = ['#4fd18b', '#b5e35a', '#5cb8ff', '#ffc24d', '#ff9f43', '#ff5d5d'];
  function ringSVG(level) {
    const seg = 60, gap = 7, R = 50, pt = (deg) => [60 + R * Math.cos((deg - 90) * Math.PI / 180), 60 + R * Math.sin((deg - 90) * Math.PI / 180)];
    let out = '';
    for (let k = 0; k < 6; k++) {
      const [x1, y1] = pt(k * seg + gap / 2), [x2, y2] = pt((k + 1) * seg - gap / 2);
      out += `<path d="M${x1.toFixed(2)} ${y1.toFixed(2)} A${R} ${R} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}" class="seg-arc${k <= level ? ' on' : ''}" style="--c:${TONE_COL[k]}"/>`;
    }
    return out;
  }

  function renderPulse() {
    const u = S.pulse; const { H } = S.t; const win = P('pulseWin'), thr = P('pulseThr');
    const card = $('#pulseCard');
    card.dataset.tone = u.tone;
    $('#pulseRing').innerHTML = ringSVG(u.level);
    $('#pulseIcon').innerHTML = WX.pulseSVG(u.icon);
    $('#pulseLevel').textContent = `${u.level}/5`;
    $('#pulseTag').textContent = `Level ${u.level} · ${u.levelName} · next ${win} h`;
    $('#pulseVerdict').textContent = u.verdict;
    $('#pulseDetail').textContent = u.detail;
    $('#pulseGear').innerHTML = u.gear.map((g) => `<li><span aria-hidden="true">${g.icon}</span>${esc(g.label)}</li>`).join('');
    $('#pulseFactors').innerHTML = u.factors.map((f) => `<div class="pf lv${f.level}"><small>${esc(f.label)}</small><b>${esc(f.value)}</b>
      <i class="pips" aria-label="level ${f.level} of 5">${[1, 2, 3, 4, 5].map((k) => `<em class="${k <= f.level ? 'on' : ''}"></em>`).join('')}</i></div>`).join('');
    $('#pulseNotes').innerHTML = u.notes.map((n) => `<li>${esc(n)}</li>`).join('');

    // advisories: SkyPulse + official warnings in the window, the storm near you, and the national service
    const rows = u.advisories.map((w) => {
      const off = w.source === 'official';
      const t = num(w.start) ? `${fmtDay(w.start)} ${fmtHM(w.start)}${num(w.end) && w.end !== w.start ? ' → ' + fmtDay(w.end) + ' ' + fmtHM(w.end) : ''}` : '';
      return `<li class="pa lv-${esc(w.level)}"><span class="pa-ico" aria-hidden="true">${w.icon || '⚠️'}</span><div><b>${esc(w.title)}</b><small>${off ? 'Official · ' + esc(w.agency || '') : 'SkyPulse advisory'}${t ? ' · ' + esc(t) : ''}</small></div></li>`;
    });
    if (u.threat) {
      const th = u.threat, lvTxt = { direct: 'direct threat', near: 'close pass', watch: 'approaching' }[th.level];
      rows.push(`<li class="pa lv-${th.hu ? 'red' : th.ts ? 'orange' : 'yellow'}"><span class="pa-ico" aria-hidden="true">🌀</span><div><button class="linkish" data-goto-storm="${esc(th.s.key)}"><b>${esc(th.s.classText || 'Tropical cyclone')} ${esc(th.s.name)}: ${lvTxt}</b></button><small>Closest approach ${esc(fD(th.cpa.dKm))} · ${esc(fmtDay(th.cpa.t))} ${esc(fmtHM(th.cpa.t))}</small></div></li>`);
    }
    const agency = typeof Hazards !== 'undefined' ? Hazards.localAgency(S.loc?.cc, S.loc) : null;
    const link = agency && safeUrl(agency.url);
    $('#pulseAdv').innerHTML = `<div class="pa-head"><span>Advisories &amp; warnings</span>${(S.hz?.warnings || []).length ? `<button class="linkish" data-goto="alerts">All ${S.hz.warnings.length} in Alerts →</button>` : ''}</div>
      ${rows.length ? `<ul class="pa-list">${rows.join('')}</ul>` : `<p class="muted small pa-none">✓ No SkyPulse advisories or official warnings for the next ${win} h.</p>`}
      ${link ? `<a class="chip pa-agency" href="${esc(link)}" target="_blank" rel="noopener">Official local warnings: ${esc(agency.name)} ↗</a>` : ''}`;

    const bars = $('#pulseBars'); const n = u.rain.idx.length; const every = n <= 8 ? 1 : n <= 13 ? 2 : 4;
    const plot = 38; // bar plot height in px (54 container − 16 label strip)
    bars.innerHTML = u.rain.idx.map((i, k) => {
      const p = H.pp[i] ?? 0;
      return `<div class="b ${p >= thr ? 'hit' : ''}" style="height:${Math.max(2, (p / 100) * plot)}px" title="${esc(fmtHM(H.time[i]))}: ${p}% · ${fP(H.pr[i])} ${pU()}">${k % every === 0 ? `<span>${k === 0 ? 'now' : esc(fmtH(H.time[i]))}</span>` : ''}</div>`;
    }).join('') + `<div class="thr-line" style="bottom:${16 + (thr / 100) * plot}px"></div>`;
    $('#thrVal').textContent = thr + '%';
  }

  function renderTiles() {
    const { cur, H, D } = S.t; const now = Date.now(); const i = nowIdx(); const di = dIdx(now);
    const dp = at('dp', now), uv = at('uv', now), vis = at('vis', now);
    const off = new Set(P('tilesHidden'));
    const tiles = [];
    const tile = (id, html) => { if (!off.has(id)) tiles.push(html); };
    // Feels like
    const fl = cur.at - cur.t;
    tile('feels', `<div class="card tile"><div class="t-head">${ico('thermo')}Feels like</div>
      <div class="t-val">${fT(cur.at)}</div>${trendHTML(dT(cur.t - at('t', now - 3 * HOUR)), '° temp, 3 h', 1, 0.2)}
      <div class="t-note">${fl <= -2 ? 'Wind makes it feel colder' : fl >= 2 ? 'Humidity makes it feel warmer' : 'Close to the actual temperature'} (actual ${fT(cur.t)})</div></div>`);
    // Humidity
    tile('hum', `<div class="card tile"><div class="t-head">${ico('drop')}Humidity</div>
      <div class="t-val">${Math.round(cur.rh)}<small>%</small></div><div class="meter"><i style="width:${clamp(cur.rh, 0, 100)}%"></i></div>
      ${trendHTML(cur.rh - at('rh', now - 3 * HOUR), '% in 3 h', 0, 0.5)}
      <div class="t-note">Dew point ${fT(dp)} · ${dewCat(dp)}</div></div>`);
    // Dew point
    const spread = cur.t - dp;
    tile('dew', `<div class="card tile"><div class="t-head">${ico('drop')}Dew point</div>
      <div class="t-val">${fT(dp)}</div>${trendHTML(dT(dp - at('dp', now - 3 * HOUR)), '° in 3 h', 1, 0.2)}
      <div class="t-note">${dewCat(dp)} · ${spread < 2.5 ? 'air near saturation — fog or mist possible' : `${Math.round(dT(spread))}° below air temperature`}</div></div>`);
    // Cloud cover
    const layer = (n, v) => `<div><span>${n}</span><div class="meter"><i style="width:${clamp(v ?? 0, 0, 100)}%"></i></div><span>${Math.round(v ?? 0)}%</span></div>`;
    tile('cloud', `<div class="card tile"><div class="t-head">${ico('cloud')}Cloud cover</div>
      <div class="t-val">${Math.round(cur.cc)}<small>%</small></div>
      <div class="layers">${layer('Low', H.cl[i])}${layer('Mid', H.cm[i])}${layer('High', H.ch[i])}</div></div>`);
    // Sky colour: what the sky should look like now, from sun height, cloud layers, aerosols and humidity aloft
    if (typeof Sky !== 'undefined' && typeof Solar !== 'undefined') {
      const sun = Solar.position(now, S.t.lat, S.t.lon), aqc = S.aq?.current || {};
      const sky = Sky.describe({ el: sun.el, sunDir: Math.abs(sun.el) < 12 ? `sun in the ${dirName(sun.az)}` : '', cl: H.cl[i], cm: H.cm[i], ch: H.ch[i], cc: cur.cc, wc: cur.wc, pr: cur.pr, vis,
        rh: cur.rh, rh850: at('rh850', now), rh700: at('rh700', now), rh500: at('rh500', now), rh300: at('rh300', now),
        aod: num(aqc.aerosol_optical_depth) ? aqc.aerosol_optical_depth : null, dust: num(aqc.dust) ? aqc.dust : null, pm25: num(aqc.pm2_5) ? aqc.pm2_5 : null, elev: S.t.elev || 0 });
      tile('sky', `<div class="card tile sky-tile"><div class="t-head">${ico('eye')}Sky colour now</div>
        <div class="sky-row"><span class="sky-swatch" style="background:linear-gradient(180deg, ${sky.zenith}, ${sky.horizon})" aria-hidden="true"></span>
        <div><div class="sky-title">${esc(sky.title)}</div><p class="sky-text">${esc(sky.comment)}</p>${sky.notes.map((n) => `<p class="sky-text sky-note">${esc(n)}</p>`).join('')}</div></div>
        <div class="sky-factors">${sky.factors.map((f) => `<span>${esc(f)}</span>`).join('')}</div>
        <div class="t-note">Estimated from the forecast (CAMS aerosols via Open-Meteo), not observed.</div></div>`);
    }
    // Wind
    tile('wind', `<div class="card tile"><div class="t-head">${ico('wind')}Wind</div>
      <div class="t-val">${fW(cur.ws)}<small>${wU()}</small></div>
      <svg class="compass" viewBox="0 0 64 64" aria-hidden="true"><circle class="ring" cx="32" cy="32" r="27"/>
        <text x="32" y="9">N</text><text x="56" y="32">E</text><text x="32" y="56">S</text><text x="8" y="32">W</text>
        <g class="needle" style="transform:rotate(${(cur.wd + 180) % 360}deg)"><path d="M32 14 L37 34 L32 30 L27 34Z" fill="#fff"/><path d="M32 30 L32 48" stroke="rgba(255,255,255,.5)" stroke-width="2"/></g></svg>
      <div class="t-note">From ${dirName(cur.wd)} (${Math.round(cur.wd)}°) · ${beaufort(cur.ws)}<br>Gusts ${fW(cur.wg)} ${wU()}</div></div>`);
    // Pressure
    const pd = cur.ps - at('ps', now - 3 * HOUR);
    const pTxt = pd <= -3 ? 'Falling fast — stormy, unsettled weather likely' : pd <= -1 ? 'Falling — clouds or rain may increase' : pd >= 1 ? 'Rising — weather improving or settling' : 'Steady — little change expected';
    tile('press', `<div class="card tile"><div class="t-head">${ico('gauge')}Pressure</div>
      <div class="t-val">${fPr(cur.ps)}<small>${prU()}</small></div>${trendHTML(cPr(pd), ` ${prU()} in 3 h`, prD() + 1, cPr(0.3))}
      <div class="t-note">${pTxt}</div></div>`);
    // Rain next 24 h
    let r24 = 0, rh24 = 0, past24 = 0;
    for (let k = i; k < i + 24 && k < H.time.length; k++) { r24 += H.pr[k] ?? 0; if ((H.pr[k] ?? 0) >= 0.1) rh24++; }
    for (let k = Math.max(0, i - 24); k < i; k++) past24 += H.pr[k] ?? 0;
    tile('rain', `<div class="card tile"><div class="t-head">${ico('rain')}Rain · next 24 h</div>
      <div class="t-val">${fP(r24)}<small>${pU()}</small></div>
      <div class="t-note">${rh24 ? `${rh24} wet hour${rh24 > 1 ? 's' : ''} expected` : 'No wet hours expected'} · now ${fP(cur.pr)} ${pU()}<br>Last 24 h: ${fP(past24)} ${pU()}</div></div>`);
    // Nowcast: 15-minute precipitation for the next 2 hours
    const slots = [];
    if (S.t.M) for (let j = 0; j < S.t.M.time.length && slots.length < 8; j++) if (S.t.M.time[j] + QH > now) slots.push(j);
    if (slots.length) {
      const pr = slots.map((j) => S.t.M.pr[j] ?? 0); const peak = Math.max(...pr); const firstWet = pr.findIndex((v) => v >= 0.1);
      tile('nowcast', `<div class="card tile"><div class="t-head">${ico('rain')}Nowcast · 2 h</div>
        <div class="t-val" style="font-size:20px">${firstWet < 0 ? 'Dry' : firstWet === 0 ? 'Raining' : 'Rain in ~' + dur(S.t.M.time[slots[firstWet]] - now)}</div>
        <div class="spark">${pr.map((v, k) => `<i title="${esc(fmtHM(S.t.M.time[slots[k]]))}: ${fP(v)} ${pU()}" style="height:${v > 0 ? clamp(15 + (v / Math.max(peak, 1)) * 85, 15, 100) : 4}%" class="${v >= 0.1 ? 'wet' : ''}"></i>`).join('')}</div>
        <div class="t-note">15-min steps · ${esc(fmtHM(S.t.M.time[slots[0]]))}–${esc(fmtHM(S.t.M.time[slots.at(-1)] + QH))}</div></div>`);
    }
    // UV
    const uvNow = cur.day ? Math.max(0, uv ?? 0) : 0;
    tile('uv', `<div class="card tile"><div class="t-head">${ico('sun')}UV index</div>
      <div class="t-val">${uvNow.toFixed(uvNow < 10 ? 1 : 0)}<small>${uvCat(uvNow)}</small></div>
      <div class="uv-scale"><i style="left:${clamp(uvNow / 11, 0, 1) * 100}%"></i></div>
      <div class="t-note">Today's max ${num(D.uvm[di]) ? D.uvm[di].toFixed(1) : '–'} (${uvCat(D.uvm[di] ?? 0)})${D.uvm[di] >= 3 ? ' · sunscreen advised midday' : ''}</div></div>`);
    // Visibility
    tile('vis', `<div class="card tile"><div class="t-head">${ico('eye')}Visibility</div>
      <div class="t-val">${num(vis) ? (cV(vis) >= 10 ? Math.round(cV(vis)) : cV(vis).toFixed(1)) : '–'}<small>${vU()}</small></div>
      <div class="t-note">${num(vis) ? visCat(vis) : 'Not available'}</div></div>`);
    // Air quality (optional)
    const aq = S.aq?.current;
    if (aq && num(aq.us_aqi)) {
      const [catTxt, col] = aqiCat(aq.us_aqi);
      tile('aqi', `<div class="card tile"><div class="t-head">${ico('leaf')}Air quality</div>
        <div class="t-val">${Math.round(aq.us_aqi)}<small>US AQI</small></div>
        <div class="meter"><i style="width:${clamp(aq.us_aqi / 3, 0, 100)}%;background:${col}"></i></div>
        <div class="t-note">${catTxt}${aqDriver(aq)}</div>${aqDetails(aq)}</div>`);
    }
    // Moon phase
    const m = typeof Lunar !== 'undefined' ? moonPhase(now) : null; const dFull = m ? Math.round(m.toFull) : 0;
    if (m) tile('moon', `<div class="card tile"><div class="t-head">${ico('moon')}Moon</div>
      <div class="t-val"><span aria-hidden="true">${m.emoji}</span> ${Math.round(m.illum * 100)}<small>% lit</small></div>
      <div class="t-note">${m.name}<br>${dFull === 0 || dFull >= 29 ? 'Full moon tonight' : `Full moon in ${dFull} day${dFull === 1 ? '' : 's'}`}</div></div>`);
    $('#tiles').innerHTML = tiles.join('') || '<p class="muted small tiles-none">All detail tiles are hidden — choose some in <button class="linkish" data-open-settings>Settings → Layout</button>.</p>';
  }

  /* air-quality details: each pollutant at the surface with its share of the US AQI (CAMS via Open-Meteo) */
  const AQ_ROWS = [['pm2_5', 'PM2.5', 'µg/m³', 'us_aqi_pm2_5'], ['pm10', 'PM10', 'µg/m³', 'us_aqi_pm10'], ['ozone', 'O₃ ozone', 'µg/m³', 'us_aqi_ozone'],
    ['nitrogen_dioxide', 'NO₂', 'µg/m³', 'us_aqi_nitrogen_dioxide'], ['sulphur_dioxide', 'SO₂', 'µg/m³', 'us_aqi_sulphur_dioxide'], ['carbon_monoxide', 'CO', 'µg/m³', 'us_aqi_carbon_monoxide'],
    ['ammonia', 'NH₃', 'µg/m³'], ['dust', 'Dust', 'µg/m³'], ['aerosol_optical_depth', 'Aerosol (AOD)', ''], ['carbon_dioxide', 'CO₂', 'ppm'], ['methane', 'CH₄', 'µg/m³']];
  function aqDriver(aq) {
    const top = AQ_ROWS.filter((r) => r[3] && num(aq[r[3]])).sort((a, b) => aq[b[3]] - aq[a[3]])[0];
    return top ? ` · mainly ${top[1]}` : num(aq.pm2_5) ? ` · PM2.5 ${aq.pm2_5.toFixed(0)} µg/m³` : '';
  }
  function aqDetails(aq) {
    const rows = AQ_ROWS.filter(([k]) => num(aq[k])).map(([k, n, u, ix]) => {
      const v = aq[k], val = k === 'aerosol_optical_depth' ? v.toFixed(2) : v >= 100 ? Math.round(v).toLocaleString() : v.toFixed(1);
      const sub = ix && num(aq[ix]) ? aq[ix] : null, col = sub == null ? 'rgba(255,255,255,.35)' : aqiCat(sub)[1];
      return `<div class="aq-row"><span>${n}</span><i><b style="width:${sub == null ? 0 : clamp(sub / 3, 2, 100)}%;background:${col}"></b></i><em>${val}${u ? ' ' + u : ''}</em></div>`;
    });
    return rows.length > 1 ? `<details class="aq-more"><summary>All pollutants (surface)</summary>${rows.join('')}<p class="muted small">Bars: each pollutant's US AQI sub-index. CAMS model estimates at ground level; the free air-quality service has no values at 850–200 hPa.</p></details>` : '';
  }

  function moonPhase(ms) {
    const p = Lunar.position(ms, S.t.lat, S.t.lon), full = Lunar.phases(ms, 4).find((x) => x.k === 2);
    return { name: Lunar.phaseName(p.elong), emoji: ['🌑', '🌒', '🌓', '🌔', '🌕', '🌖', '🌗', '🌘'][Math.round(p.elong / 45) % 8], illum: p.illum, toFull: full ? (full.t - ms) / 86400000 : 0 };
  }

  /* ---------------- 15-minute outlook ---------------- */
  function renderQ15() {
    const card = $('#q15Card'), { M, rich } = S.t;
    card.hidden = !rich; $('#q15Chip').hidden = !rich;
    if (!rich) { if (S.q15Chart) { S.q15Chart.destroy(); S.q15Chart = null; } return; }
    const now = Date.now(), js = [];
    for (let j = 0; j < M.time.length && js.length < 24; j++) if (M.time[j] + QH > now) js.push(j);
    if (!js.length) return;
    const v = (k, j) => (M[k] ? M[k][j] : null);
    // plain-language summary
    const wet = js.filter((j) => (M.pr[j] ?? 0) >= 0.05);
    const parts = [];
    if (!wet.length) parts.push('Dry for the next 6 hours.');
    else {
      const pk = wet.reduce((a, j) => ((M.pr[j] ?? 0) > (M.pr[a] ?? 0) ? j : a), wet[0]);
      const firstDry = (M.pr[js[0]] ?? 0) >= 0.05 ? js.find((j) => (M.pr[j] ?? 0) < 0.05) : null;
      parts.push((M.pr[js[0]] ?? 0) >= 0.05 ? `Precipitation now${firstDry ? `, easing around ${fmtHM(firstDry === undefined ? now : M.time[firstDry])}` : ' for the next few hours'}.` : `Precipitation from about ${fmtHM(M.time[wet[0]])}.`);
      parts.push(`Heaviest ${fP(M.pr[pk])} ${pU()} in 15 min at ${fmtHM(M.time[pk])}.`);
    }
    const ts = js.map((j) => v('t', j)).filter(num);
    if (ts.length > 1 && Math.abs(ts.at(-1) - ts[0]) >= 1) parts.push(`Temperature ${fT(ts[0])} → ${fT(ts.at(-1))}.`);
    const gs = js.filter((j) => num(v('wg', j)));
    if (gs.length) { const gj = gs.reduce((a, j) => (M.wg[j] > M.wg[a] ? j : a), gs[0]); parts.push(`Gusts up to ${fW(M.wg[gj])} ${wU()} around ${fmtHM(M.time[gj])}.`); }
    $('#q15Sum').textContent = parts.join(' ');
    $('#q15Note').textContent = `Open-Meteo · ${S.loc?.cc === 'US' ? 'US' : 'Europe'} 15-min models`;
    if (typeof Chart === 'undefined') return;
    const labels = js.map((j) => fmtHM(M.time[j]));
    const cfg = {
      data: { labels, datasets: [
        { type: 'line', label: `Temperature (${tU()})`, data: js.map((j) => (num(v('t', j)) ? cT(M.t[j]) : null)), yAxisID: 'y', borderColor: '#ff8a5b', backgroundColor: '#ff8a5b', borderWidth: 2.5, pointRadius: 0, pointHoverRadius: 4, tension: 0.35, order: 1 },
        { type: 'bar', label: `Precipitation (${pU()} / 15 min)`, data: js.map((j) => cP(M.pr[j] ?? 0)), yAxisID: 'y1', backgroundColor: 'rgba(92,184,255,.75)', borderRadius: 2, order: 2 },
      ] },
      options: {
        responsive: true, maintainAspectRatio: false, animation: false, interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { labels: { color: 'rgba(228,236,255,.8)', boxWidth: 12, boxHeight: 3, font: { size: 12 } } },
          tooltip: { backgroundColor: 'rgba(10,16,34,.94)', borderColor: 'rgba(255,255,255,.15)', borderWidth: 1, padding: 10,
            callbacks: {
              label: (it) => (it.datasetIndex === 0 ? ` ${fT(M.t[js[it.dataIndex]])} (feels ${fT(v('at', js[it.dataIndex]))})` : ` ${fP(M.pr[js[it.dataIndex]])} ${pU()} in 15 min`),
              afterBody: (items) => { const j = js[items[0].dataIndex]; return [num(v('wg', j)) ? `Wind ${fW(v('ws', j))} ${wU()} from ${dirName(v('wd', j) ?? 0)}, gusts ${fW(v('wg', j))}` : '', num(v('wc', j)) ? (stormyIn({ wc: M.wc[j], ws: v('ws', j), wg: v('wg', j), pr: (M.pr[j] ?? 0) * 4 }, M.time[j])?.label || cond(M.wc[j])) : '', num(v('vis', j)) ? `Visibility ${fV(M.vis[j])}` : ''].filter(Boolean); },
            } },
        },
        scales: {
          x: { grid: { color: 'rgba(255,255,255,.05)' }, ticks: { color: 'rgba(228,236,255,.6)', maxRotation: 0, autoSkip: true, maxTicksLimit: 7 } },
          y: { grid: { color: 'rgba(255,255,255,.07)' }, border: { display: false }, grace: '10%', ticks: { color: 'rgba(228,236,255,.6)', maxTicksLimit: 5, callback: (x) => Math.round(x) + '°' } },
          y1: { position: 'right', min: 0, suggestedMax: isIn() ? 0.04 : isCm() ? 0.1 : 1, grid: { display: false }, border: { display: false }, ticks: { color: 'rgba(154,216,255,.7)', maxTicksLimit: 4 } },
        },
      },
    };
    if (S.q15Chart) S.q15Chart.destroy();
    S.q15Chart = new Chart($('#q15Chart'), { type: 'bar', ...cfg });
  }

  /* ---------------- chart ---------------- */
  const hexA = (hex, a) => { const n = parseInt(hex.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
  const PARAMS = {
    temp: { unit: tU, series: [
      { k: 't', label: 'Temperature', color: '#ff8a5b', fill: true, conv: cT },
      { k: 'at', label: 'Feels like', color: '#ffd166', width: 1.5, conv: cT },
      { k: 'dp', label: 'Dew point', color: '#6cc6ff', width: 1.5, conv: cT }] },
    hum: { unit: () => '%', min: 0, max: 100, series: [{ k: 'rh', label: 'Relative humidity', color: '#6cc6ff', fill: true }] },
    cloud: { unit: () => '%', min: 0, max: 100, series: [
      { k: 'cc', label: 'Total', color: '#e8eefc', fill: true },
      { k: 'cl', label: 'Low', color: '#9aa7c2', width: 1.5 },
      { k: 'cm', label: 'Mid', color: '#b7a6ff', width: 1.5 },
      { k: 'ch', label: 'High', color: '#7cc4ff', width: 1.5 }] },
    rain: { unit: () => '%', min: 0, max: 100, series: [
      { k: 'pp', label: 'Rain chance', color: '#5cb8ff', fill: true },
      { k: 'pr', label: () => `Precipitation (${pU()})`, color: '#9ad8ff', type: 'bar', axis: 'y1', conv: cP, unit: pU }] },
    wind: { unit: wU, min: 0, series: [
      { k: 'ws', label: 'Wind speed', color: '#4fd18b', fill: true, conv: cW },
      { k: 'wg', label: 'Gusts', color: '#ffc24d', width: 1.5, conv: cW }] },
    press: { unit: prU, series: [{ k: 'ps', label: 'Pressure (MSL)', color: '#c79bff', fill: true, conv: cPr }] },
  };

  const nowLinePlugin = {
    id: 'nowLine',
    beforeDatasetsDraw(chart) {
      const pos = chart.$nowPos; if (pos == null) return;
      const { ctx, chartArea: a, scales: { x } } = chart; const px = x.getPixelForValue(pos);
      if (px < a.left || px > a.right) return;
      ctx.save(); ctx.fillStyle = 'rgba(255,255,255,0.045)'; ctx.fillRect(a.left, a.top, px - a.left, a.bottom - a.top); ctx.restore();
    },
    afterDatasetsDraw(chart) {
      const pos = chart.$nowPos; if (pos == null) return;
      const { ctx, chartArea: a, scales: { x } } = chart; const px = x.getPixelForValue(pos);
      if (px < a.left || px > a.right) return;
      ctx.save();
      ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 1.5; ctx.setLineDash([]);
      ctx.beginPath(); ctx.moveTo(px, a.top + 14); ctx.lineTo(px, a.bottom); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.font = '600 11px Inter, sans-serif'; ctx.textAlign = a.right - px < 18 ? 'right' : 'center';
      ctx.fillText('NOW', px, a.top + 9);
      ctx.fillStyle = 'rgba(255,255,255,.45)'; ctx.font = '500 10px Inter, sans-serif';
      ctx.textAlign = 'right'; ctx.fillText(chart.$pastLabel || '◂ past', px - 6, a.bottom - 6);
      if (a.right - px > 70) { ctx.textAlign = 'left'; ctx.fillText('forecast ▸', px + 6, a.bottom - 6); }
      ctx.restore();
    },
  };

  /* ---------------- observed history ---------------- */
  /** the place's local calendar date (YYYY-MM-DD) of an instant */
  const localYMD = (ms) => new Date(ms + (S.t.offset ?? 0)).toISOString().slice(0, 10);
  /** fetch the observed (analysis/reanalysis) hours for the chart's past; one request per place, refreshed hourly */
  function loadObserved() {
    const { H, lat, lon } = S.t; const key = `${r3(lat)},${r3(lon)}`;
    const o = S.obs;
    if (o && o.key === key && (o.loading || Date.now() - o.at < (o.err ? 5 : 60) * 60e3)) return;
    const mine = { key, at: Date.now(), loading: true };
    S.obs = mine;
    getJSON(archiveURL({ lat, lon }, localYMD(H.time[0]), localYMD(Date.now())), 15000, 1)
      .then((d) => {
        const h = d.hourly || {}; const time = (h.time || []).map((x) => x * 1000);
        const vals = {}; for (const [k, v] of Object.entries(OBS_VARS)) vals[k] = h[v] || [];
        // latest hour with a temperature that isn't in the future
        let until = null; time.forEach((t, i) => { if (t <= Date.now() && num(vals.t[i])) until = t; });
        Object.assign(mine, { loading: false, time, vals, until, err: null });
      })
      .catch((e) => {
        Object.assign(mine, { loading: false, err: e.message });
        feed('warn', '🛰️', `Couldn't load observed history (${e.message}).`);
      })
      .finally(() => { if (S.obs === mine && (S.src === 'obs' || S.cv.verify) && S.t) { S.chartAnimate = true; safely('chart', renderChart); } });
  }
  /* ---------------- forecast models (GFS / ECMWF / ICON) ---------------- */
  /** one model's hourly series for this place, fetched on first use and refreshed hourly: the latest forecast, or
   * (lead given) what it said that many days before each past hour. Returns { loading | err | time, vals }. */
  function modelData(model, lead = 0) {
    const { lat, lon } = S.t, place = `${r3(lat)},${r3(lon)}`, key = `${place}|${model}|${lead}`;
    const old = S.mx.get(key);
    if (old && (old.loading || Date.now() - old.at < (old.err ? 5 : 60) * 60e3)) return old;
    const mine = { at: Date.now(), loading: true, time: old?.time, vals: old?.vals };   // keep drawing the old copy meanwhile
    S.mx.set(key, mine);
    (async () => {
      let err = null;
      for (const id of Models.LIST[model].ids) {
        try {
          const r = Models.read(await getJSON(lead ? Models.leadURL(r3(lat), r3(lon), lead, id) : Models.forecastURL(r3(lat), r3(lon), model, id), 15000, 1), lead);
          if (!Models.isEmpty(r)) return Object.assign(mine, r, { loading: false });
          err = 'no data for this place';
        } catch (e) { err = e.message; if (!/HTTP 400/.test(err)) break; }  // 400 = unknown id: try the next one
      }
      return Object.assign(mine, { loading: false, err });
    })().finally(() => { if (S.mx.get(key) === mine && S.t) { S.chartAnimate = true; safely('chart', renderChart); } });
    return mine;
  }

  const ERR_WORDS = { temp: ['warm', 'cold'], hum: ['humid', 'dry'], cloud: ['cloudy', 'clear'], wind: ['windy', 'calm'], press: ['high', 'low'] };
  /** the verification strip: how far each model's forecasts were from the observations in the hours shown */
  function renderScore(rows, scores) {
    const el = $('#verifyScore'); el.hidden = !scores;
    if (!scores) return;
    const best = rows.length > 1 && S.param !== 'rain' && scores.every(Boolean) ? scores.reduce((a, s, j) => (s.mae < scores[a].mae ? j : a), 0) : -1;
    const twoDp = S.param === 'press' && prU() === 'inHg';
    const unit = { temp: isK() ? ' K' : tU(), hum: '%', cloud: '%', wind: ' ' + wU(), press: ' ' + prU() }[S.param];
    const conv = { temp: dT, wind: cW, press: cPr }[S.param] || ((v) => v);
    const f = (v) => conv(Math.abs(v)).toFixed(twoDp ? 2 : 1);
    el.innerHTML = rows.map((r, j) => {
      const s = scores[j]; let txt;
      if (!s) txt = r.state;
      else if (S.param === 'rain') txt = `<b>${fP(s.sumF)} ${pU()}</b> forecast, <b>${fP(s.sumO)} ${pU()}</b> observed`;
      else {
        const [hi, lo] = ERR_WORDS[S.param], b = f(s.bias);
        txt = `off by <b>${f(s.mae)}${unit}</b> on average, ${+b ? `${b}${unit} too ${s.bias > 0 ? hi : lo}` : 'no overall bias'}`;
      }
      return `<div><i style="background:${r.color}"></i><span><b>${esc(r.name)}</b> ${txt}</span>${j === best ? '<em>closest</em>' : ''}</div>`;
    }).join('');
  }

  function chartNote({ obsUsed, verify, missing, trouble }) {
    const obsMode = S.src === 'obs', sw = (cls, txt) => `<span class="swatch ${cls}"></span>${txt}`;
    $('#legendNote').innerHTML = verify ? sw('past', `Forecast made ${S.cv.lead} day${S.cv.lead > 1 ? 's' : ''} before`) + sw('now', 'Now')
      : obsMode ? sw('obs', 'Observed') + sw('now', 'Now') + sw('', 'Model forecast')
      : sw('past', 'Past (dashed)') + sw('now', 'Now') + sw('fut', 'Forecast');
    const parts = [...trouble];
    if (missing.length) parts.push(`${Models.LIST[S.cv.model].name} doesn't provide ${missing.join(', ').toLowerCase()} here.`);
    if (obsUsed) {
      const o = S.obs;
      parts.push(!o || o.loading ? 'Loading observed history…'
        : o.err ? `Observed history is unavailable right now (${o.err}).`
        : !o.until ? 'No observed hours are available for this place yet.'
        : `Observed: ECMWF IFS analysis and ERA5 reanalysis via Open-Meteo, which blend station, satellite and balloon observations on a ~9 km grid. Latest hour: ${fmtDay(o.until)} ${fmtHM(o.until)}.${verify ? ' As it is built with ECMWF\'s own model, it can favour ECMWF slightly.' : ''}`);
    }
    const el = $('#chartNote'); el.hidden = !parts.length; el.textContent = parts.join(' ');
  }

  /** Phones: the plot gets a fixed width per day and scrolls; this copies the drawn axes to the canvases beside it. */
  const axisPlugin = {
    id: 'stickyAxes',
    afterDraw(chart) {
      if (!chart.$wide) return;
      const a = chart.chartArea, r = chart.currentDevicePixelRatio;
      [['#axisL', 0, a.left], ['#axisR', a.right, chart.width - a.right]].forEach(([sel, x, w]) => {
        const c = $(sel), W = Math.round(w * r), H = chart.canvas.height;
        c.hidden = W < 2; if (c.hidden) return;
        if (c.width !== W || c.height !== H) { c.width = W; c.height = H; c.style.width = w + 'px'; }
        const g = c.getContext('2d'); g.clearRect(0, 0, W, H);
        // a line at the plot's edge spills over it by a pixel or two: leave that strip out
        const cut = Math.round(3 * r), from = x ? cut : 0;
        g.drawImage(chart.canvas, Math.round(x * r) + from, 0, W - cut, H, from, 0, W - cut, H);
      });
    },
  };
  const crosshairPlugin = {
    id: 'crosshair',
    afterDatasetsDraw(chart) {
      const p = chart.getActiveElements()[0]; if (!p) return;
      const { ctx, chartArea: a } = chart;
      ctx.save(); ctx.strokeStyle = 'rgba(255,255,255,.35)'; ctx.lineWidth = 1; ctx.beginPath(); ctx.moveTo(p.element.x, a.top); ctx.lineTo(p.element.x, a.bottom); ctx.stroke(); ctx.restore();
    },
  };
  const PX_PER_DAY = 108;     // phones: enough for the daily cycle to read clearly

  function renderChart() {
    if (typeof Chart === 'undefined') return;
    const { H } = S.t, cv = S.cv, ni = nowIdx(), t0 = H.time[0];
    const obsMode = S.src === 'obs', verify = cv.verify, all = cv.model === 'all';
    const models = Models.picked(cv.model), one = models[0];
    const a = clamp(ni - cv.back * 24, 0, ni);
    let b = ni + Math.max(1, Math.min(cv.ahead, Models.maxAhead(cv.model)) * 24);
    const relNow = ni - a + clamp((Date.now() - H.time[ni]) / HOUR, 0, 1);
    const isPast = (i) => i <= relNow;
    const grid = (time, values) => Models.align(t0 + a * HOUR, b - a + 1, time, values);
    const Pm = PARAMS[S.param];
    const obsUsed = obsMode || verify;
    if (obsUsed) loadObserved();
    const obsOf = (k) => { const o = S.obs, now = Date.now(); return grid(o?.time, o?.vals?.[k]).map((v, i) => (t0 + (a + i) * HOUR <= now ? v : null)); };

    // the latest run of each model shown (Auto is the page's own forecast)
    const trouble = [], missing = [];
    const latest = Object.fromEntries(models.map((m) => [m, m === 'auto' ? { time: H.time, vals: H } : modelData(m)]));
    const report = (d, what) => { if (d.loading && !d.time) trouble.push(`Loading ${what}…`); else if (d.err) trouble.push(`${what} is unavailable right now (${d.err}).`); };
    models.forEach((m) => report(latest[m], `${Models.LIST[m].name} forecast`));

    const narrow = ($('.chart-wrap').clientWidth || window.innerWidth) < 560;
    const area = (color, top = 0.32) => (ctx) => {
      const { chart } = ctx; const ar = chart.chartArea; if (!ar) return 'transparent';
      const g = chart.ctx.createLinearGradient(0, ar.top, 0, ar.bottom);
      g.addColorStop(0, hexA(color, top)); g.addColorStop(1, hexA(color, 0)); return g;
    };
    const lineStyle = (color, width) => ({ type: 'line', yAxisID: 'y', borderColor: color, borderWidth: width, pointRadius: 0, pointHoverRadius: 4, pointBackgroundColor: color, tension: 0.35, fill: false });
    // which points are observed, per series (for the tooltip and the line style)
    const obsFlags = {};
    const main = Pm.series.find((s) => s.k === Models.MAIN[S.param]);
    // several models, or forecast against observed: one variable, one line per source
    const compare = all || verify;
    let datasets, scoreRows = null, scores = null;

    if (compare) {
      const conv = main.conv || ((v) => v), rain = S.param === 'rain';
      const out = (raw) => raw.map((v) => (num(v) ? conv(v) : null));
      const ob = obsUsed ? obsOf(main.k) : null;
      const leads = models.map((m) => { if (!verify) return null; const d = modelData(m, cv.lead); report(d, `${Models.LIST[m].name} past forecast`); return grid(d.time, d.vals?.[main.k]); });
      datasets = models.map((m, j) => {
        const now = grid(latest[m].time, latest[m].vals?.[main.k]);
        const raw = now.map((v, i) => (!isPast(i) ? v : verify ? leads[j][i] : obsMode ? null : v));
        const color = Models.LIST[m].color || main.color, L = Models.LIST[m];
        return { ...lineStyle(color, 2.2), label: m === 'auto' ? 'Forecast' : verify && !all ? `${L.name} forecast` : L.name, data: out(raw), order: 1, tension: rain ? 0 : 0.35,
          ...(!all && !obsMode ? { fill: 'start', backgroundColor: area(color, 0.22) } : {}),
          segment: {
            borderDash: (c) => (isPast(c.p1DataIndex) ? [5, 4] : undefined),
            // the past line is an older forecast than the line ahead: don't join them
            borderColor: (c) => (verify && isPast(c.p0DataIndex) && !isPast(c.p1DataIndex) ? 'transparent' : undefined),
          } };
      });
      if (ob) {
        const white = '#f4f7ff';
        datasets.push(rain ? { type: 'bar', label: 'Observed', data: out(ob), yAxisID: 'y', order: 2, backgroundColor: hexA(white, 0.45), borderColor: white, borderRadius: 2, barPercentage: 1, categoryPercentage: 0.8 }
          : { ...lineStyle(white, 2.6), label: 'Observed', data: out(ob), order: 0, ...(obsMode ? { fill: 'start', backgroundColor: area(white, 0.14) } : {}) });
      }
      if (verify) {
        scoreRows = models.map((m, j) => { const d = modelData(m, cv.lead); return { name: m === 'auto' ? 'Forecast' : Models.LIST[m].name, color: Models.LIST[m].color || main.color, state: (d.loading && !d.time) || S.obs?.loading ? 'loading…' : 'has no past forecasts to check here' }; });
        scores = Models.score(leads, ob);
      }
    } else {
      const src = latest[one];
      datasets = Pm.series.map((s) => {
        const fc = grid(src.time, src.vals?.[s.k]);
        if (one !== 'auto' && src.time && !fc.some(num)) { missing.push(typeof s.label === 'function' ? s.label() : s.label); return null; }
        let raw = fc, isObs = null;
        if (obsMode) {
          if (OBS_VARS[s.k]) {
            // observed where there is an observation, the model elsewhere (incl. any gap just before now)
            const ob = obsOf(s.k);
            isObs = ob.map(num);
            raw = fc.map((v, i) => (isObs[i] ? ob[i] : v));
          } else raw = fc.map((v, i) => (isPast(i) ? null : v)); // e.g. rain chance: a forecast-only quantity
          obsFlags[s.k] = isObs;
        }
        const data = raw.map((v) => (num(v) ? (s.conv ? s.conv(v) : v) : null));
        const label = typeof s.label === 'function' ? s.label() : s.label;
        const solid = (i) => (obsMode ? !!isObs?.[i] : !isPast(i));
        if (s.type === 'bar') {
          return { type: 'bar', label, data, yAxisID: s.axis, order: 2, $unit: s.unit, borderColor: s.color,
            backgroundColor: data.map((_, i) => hexA(s.color, solid(i) ? 0.8 : 0.35)), borderRadius: 2, barPercentage: 1, categoryPercentage: 0.8 };
        }
        const dashed = obsMode ? (c) => !(isObs?.[c.p0DataIndex] && isObs?.[c.p1DataIndex]) : (c) => isPast(c.p1DataIndex);
        return { ...lineStyle(s.color, s.width ?? 2.5), label, data, order: 1,
          ...(s.fill ? { fill: 'start', backgroundColor: area(s.color) } : {}),
          segment: { borderDash: (c) => (dashed(c) ? [5, 4] : undefined), borderColor: (c) => (dashed(c) ? hexA(s.color, 0.6) : undefined) } };
      }).filter(Boolean);
    }
    chartNote({ obsUsed, verify, missing, trouble });
    renderScore(scoreRows || [], scores);

    // end the axis where the data ends (ICON stops after 7.5 days)
    let end = Math.ceil(relNow);
    datasets.forEach((d) => { for (let i = d.data.length - 1; i > end; i--) if (num(d.data[i])) { end = i; break; } });
    if (end > relNow + 1) { b = a + end; datasets.forEach((d) => { d.data.length = end + 1; }); }
    const times = Array.from({ length: b - a + 1 }, (_, i) => t0 + (a + i) * HOUR);

    // plot width and label spacing
    const scroll = $('#chartScroll'), clip = scroll.firstElementChild, inner = clip.firstElementChild;
    const dual = !compare && datasets.some((d) => d.yAxisID === 'y1');
    const AX_L = 40, AX_R = dual ? 34 : 0;
    const room = Math.max(200, ($('.chart-wrap').clientWidth || window.innerWidth) - AX_L - AX_R);
    const plotW = narrow ? Math.max(room, Math.round((times.length / 24) * PX_PER_DAY)) : room;
    const step = [3, 6, 12, 24, 48].find((h) => (plotW / times.length) * h >= 52) || 72;
    const keepScroll = S.chart?.$wide ? scroll.scrollLeft : null;
    if (S.chart) { S.chart.destroy(); S.chart = null; }
    scroll.classList.toggle('wide', narrow);
    clip.style.width = inner.style.width = inner.style.left = '';
    if (narrow) inner.style.width = `${plotW + AX_L + AX_R}px`;
    else { $('#axisL').hidden = true; $('#axisR').hidden = true; }

    const unit = compare && S.param === 'rain' ? () => pU() + '/h' : Pm.unit;
    const twoDp = Pm.unit() === 'inHg' || (compare && S.param === 'rain' && (isIn() || isCm()));
    const tick = { color: 'rgba(228,236,255,.75)', font: { size: narrow ? 12 : 11 } };
    const fixed = (w) => (narrow ? { afterFit: (s) => { s.width = w; } } : {});
    const scales = {
      x: {
        grid: { color: (ctx) => (ctx.tick && hourOf(times[ctx.tick.value]) === 0 ? 'rgba(255,255,255,.16)' : 'rgba(255,255,255,.05)') },
        ticks: {
          ...tick, autoSkip: false, maxRotation: 0,
          callback: (v) => { const t = times[v]; if (t == null) return null; const h = hourOf(t); if (h % Math.min(step, 24)) return null; if (step > 24 && Math.floor((t + (S.t.offset ?? 0)) / (24 * HOUR)) % (step / 24)) return null; return h === 0 ? `${fmtDay(t)} ${fmtDate(t).replace(/^\D+\s/, '')}` : fmtH(t); },
        },
      },
      y: {
        ...fixed(AX_L),
        min: compare && S.param === 'rain' ? 0 : Pm.min, max: compare && S.param === 'rain' ? undefined : Pm.max, grace: Pm.min == null ? '8%' : 0,
        ...(compare && S.param === 'rain' ? { suggestedMax: isIn() ? 0.1 : isCm() ? 0.2 : 2 } : {}),
        grid: { color: 'rgba(255,255,255,.07)' }, border: { display: false },
        ticks: { ...tick, maxTicksLimit: 6, callback: (v) => `${twoDp ? v.toFixed(2) : Math.round(v * 10) / 10}${unit() === '%' ? '%' : narrow && S.param === 'temp' && !isK() ? '°' : ''}` },
        title: { display: !narrow, text: unit(), color: 'rgba(228,236,255,.5)' },
      },
    };
    if (dual) {
      scales.y1 = { ...fixed(AX_R), position: 'right', min: 0, suggestedMax: isIn() ? 0.1 : isCm() ? 0.2 : 2, grid: { display: false }, border: { display: false },
        ticks: { ...tick, color: 'rgba(154,216,255,.8)', maxTicksLimit: 5 }, title: { display: !narrow, text: pU() + '/h', color: 'rgba(154,216,255,.6)' } };
    }
    const whenTxt = (i) => {
      const t = times[i], past = t <= Date.now();
      const tag = compare ? (past ? '  (past)' : '') : !obsMode ? (past ? '  (past)' : '') : Object.values(obsFlags).some((f) => f?.[i]) ? '  (observed)' : past ? '  (model)' : '  (forecast)';
      return `${fmtDay(t)} ${fmtDate(t)}, ${fmtHM(t)}${tag}`;
    };
    const valTxt = (ds, v) => `${num(v) ? (twoDp ? v.toFixed(2) : Math.abs(v) < 10 ? v.toFixed(1) : Math.round(v)) : '–'} ${ds.$unit ? ds.$unit() : unit()}`;
    // phones: values go to a line above the plot, where the finger doesn't cover them
    const read = $('#chartRead'); read.hidden = !narrow;
    read.textContent = `${unit()} · tap for values${plotW > room ? ', swipe for more days' : ''}`;
    const readout = ({ chart, tooltip }) => {
      const p = tooltip.opacity ? tooltip.dataPoints : null; if (!p?.length) return;
      read.innerHTML = `<b>${esc(whenTxt(p[0].dataIndex))}</b><br>` + p.filter((x) => num(x.parsed.y)).map((x) => `${esc(chart.data.datasets[x.datasetIndex].label)} <b>${esc(valTxt(x.dataset, x.parsed.y).replace(/ (?:(°)[CF]|(%))$/, '$1$2'))}</b>`).join(' · ');   // short units, to fit one line
    };

    const config = {
      data: { labels: times.map((t) => `${fmtDay(t)} ${fmtHM(t)}`), datasets },
      options: {
        responsive: true, maintainAspectRatio: false,
        animation: S.chartAnimate ? { duration: 500 } : false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: false },   // drawn as HTML below, so it stays put when the plot scrolls
          tooltip: {
            enabled: !narrow, ...(narrow ? { external: readout } : {}),
            backgroundColor: 'rgba(10,16,34,.94)', borderColor: 'rgba(255,255,255,.15)', borderWidth: 1, padding: 10, titleColor: '#fff', bodyColor: 'rgba(228,236,255,.9)',
            callbacks: { title: (items) => whenTxt(items[0].dataIndex), label: (it) => ` ${it.dataset.label}: ${valTxt(it.dataset, it.parsed.y)}` },
          },
        },
        scales,
      },
      plugins: [nowLinePlugin, crosshairPlugin, axisPlugin],
    };

    Chart.defaults.font.family = "'Inter', system-ui, sans-serif";
    const c = S.chart = new Chart($('#mainChart'), { type: 'line', ...config });
    c.$nowPos = relNow; c.$vw = window.innerWidth; c.$wide = narrow;
    c.$pastLabel = obsMode && !compare ? '◂ observed' : null;
    if (narrow) {
      const ar = c.chartArea;
      clip.style.width = `${ar.right - ar.left}px`; inner.style.left = `${-ar.left}px`;
      // start with now in view: mostly the days ahead, or mostly the past when checking forecasts
      const span = `${cv.back}|${cv.ahead}|${verify}|${S.src}|${cv.model}`;
      scroll.scrollLeft = keepScroll != null && S.chartSpan === span ? keepScroll : c.scales.x.getPixelForValue(relNow) - ar.left - room * (verify || obsMode ? 0.85 : 0.3);
      S.chartSpan = scroll.clientWidth ? span : null;   // drawn in a hidden tab: nothing could be scrolled yet
    }
    c.draw();
    S.chartAnimate = false;

    const lg = $('#chartLegend');
    lg.hidden = datasets.length < 2;
    lg.innerHTML = datasets.map((d, i) => `<button data-i="${i}" aria-pressed="true"><i style="background:${d.borderColor}"></i>${esc(d.label)}</button>`).join('');
  }

  function renderHourly() {
    const { H, D, cur } = S.t; const i0 = nowIdx(); const now = Date.now();
    const events = [];
    D.sr.forEach((t, k) => { if (num(t) && t > now && t < now + 25 * HOUR) events.push({ t, kind: 'Sunrise', ss: D.ss[k] }); });
    D.ss.forEach((t) => { if (num(t) && t > now && t < now + 25 * HOUR) events.push({ t, kind: 'Sunset' }); });
    const cards = [];
    for (let i = i0; i <= i0 + 24 && i < H.time.length; i++) {
      const isNow = i === i0;
      const t = isNow ? cur.t : H.t[i], wc = isNow ? cur.wc : H.wc[i], day = isNow ? cur.day : !!H.day[i];
      const pp = H.pp[i] ?? 0;
      const storm = isNow ? stormyNow() : stormyIn({ wc, ws: H.ws[i], wg: H.wg[i], pr: H.pr[i], ps: H.ps[i] }, H.time[i]);
      cards.push(`<div class="hour ${isNow ? 'now' : ''}${isStormIcon(storm) ? ' stormy' : ''}" title="${esc(storm?.label || cond(wc))}"><span class="h-t">${isNow ? 'Now' : esc(fmtH(H.time[i]))}</span>
        ${WX.iconSVG(wc, day, 36, isStormIcon(storm))}<span class="h-temp">${fT(t)}</span>
        <span class="h-pp ${pp < 20 ? 'dim' : ''}">💧${pp}%</span></div>`);
      events.filter((e) => e.t >= H.time[i] && e.t < H.time[i] + HOUR && !(isNow && e.t < now)).forEach((e) => {
        cards.push(`<div class="hour sunev"><span class="h-t">${esc(fmtHM(e.t))}</span>
          ${WX.iconSVG(0, true, 36)}<span class="h-temp" style="font-size:13px">${e.kind}</span><span class="h-pp dim">${e.kind === 'Sunrise' ? '↑' : '↓'}</span></div>`);
      });
    }
    $('#hourly').innerHTML = cards.join('');
  }

  /** a day is stormy if its weather and peak gust qualify, or a cyclone or storm warning affects it */
  const dayStormy = (k) => { const D = S.t.D; return num(D.time[k]) ? stormyIn({ wc: D.wc[k], wg: D.gmax[k], pr: (D.prs[k] ?? 0) / 24 }, D.time[k], D.time[k] + 24 * HOUR - 1) : null; };
  function renderDaily() {
    const { D, cur } = S.t; const di = dIdx(Date.now());
    const idx = []; for (let k = di; k < D.time.length; k++) idx.push(k);
    const lo = Math.min(...idx.map((k) => D.tmin[k]).filter(num)), hi = Math.max(...idx.map((k) => D.tmax[k]).filter(num));
    const span = hi - lo || 1;
    // daily .time is local midnight expressed in UTC; label via UTC to avoid DST/offset drift
    const dayName = (k) => k === di ? 'Today' : k === di + 1 ? 'Tomorrow' : new Date(D.time[k] + (S.t.offset ?? 0)).toLocaleDateString(undefined, { weekday: 'long', timeZone: 'UTC' });
    const dateTxt = (k) => new Date(D.time[k] + (S.t.offset ?? 0)).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
    $('#daily').innerHTML = idx.map((k) => {
      const l = ((D.tmin[k] - lo) / span) * 100, w = ((D.tmax[k] - D.tmin[k]) / span) * 100;
      const nowDot = k === di && num(cur.t) ? `<span class="now-dot" style="left:${clamp(((cur.t - lo) / span) * 100, 0, 100)}%"></span>` : '';
      const pp = D.ppm[k] ?? 0;
      const storm = dayStormy(k);
      return `<div class="day${isStormIcon(storm) ? ' stormy' : ''}" title="${esc(storm?.label || cond(D.wc[k]))}"><div class="d-name"><b>${dayName(k)}</b><small>${dateTxt(k)}</small></div>
        ${WX.iconSVG(D.wc[k], true, 34, isStormIcon(storm))}
        <div class="d-pp" title="Max rain chance · total precipitation">${pp >= 10 ? pp + '%' : ''}<small>${(D.prs[k] ?? 0) >= 0.1 ? fP(D.prs[k]) + ' ' + pU() : ''}</small></div>
        <span class="d-lo">${fT(D.tmin[k])}</span>
        <div class="range"><i style="left:${l}%;width:${Math.max(w, 2)}%"></i>${nowDot}</div>
        <span class="d-hi">${fT(D.tmax[k])}</span></div>`;
    }).join('');
  }

  function renderPast() {
    const { H, D, cur } = S.t; const now = Date.now(); const i = nowIdx(); const di = dIdx(now);
    const range = (k, from, to) => { const out = []; for (let j = Math.max(0, from); j < to; j++) if (num(H[k][j])) out.push(H[k][j]); return out; };
    const sum = (a) => a.reduce((x, y) => x + y, 0);
    const rain24 = sum(range('pr', i - 24, i)), rain48 = sum(range('pr', i - 48, i));
    const gust24 = Math.max(0, ...range('wg', i - 24, i));
    const rh24 = range('rh', i - 24, i);
    const yd = di - 1;
    const stats = `<div class="past-grid">
      <div class="stat"><small>Yesterday</small><b>${fT(D.tmax[yd])} / ${fT(D.tmin[yd])}</b><br><span>${esc(dayStormy(yd)?.label || cond(D.wc[yd]))}</span></div>
      <div class="stat"><small>Rain · last 24 h</small><b>${fP(rain24)} ${pU()}</b><br><span>48 h: ${fP(rain48)} ${pU()}</span></div>
      <div class="stat"><small>Peak gust · 24 h</small><b>${fW(gust24)} ${wU()}</b><br><span>${beaufort(gust24)}</span></div>
      <div class="stat"><small>Humidity · 24 h</small><b>${rh24.length ? Math.round(sum(rh24) / rh24.length) : '–'}% avg</b><br><span>${rh24.length ? `${Math.round(Math.min(...rh24))}–${Math.round(Math.max(...rh24))}% range` : ''}</span></div>
    </div>`;
    const y = now - 24 * HOUR;
    const row = (name, was, nowV, fmtV, diffV, unit, digits = 0) => {
      const d = diffV(nowV - was);
      const cls = Math.abs(d) < 0.5 * (diffV(1) || 1) ? 'flat' : d > 0 ? 'up' : 'down';
      return `<div class="cmp-row"><span>${name}</span><span class="was">${fmtV(was)}</span><span>${fmtV(nowV)} <span class="t-trend ${cls}">${signed(d, digits)}${unit}</span></span></div>`;
    };
    const cmp = `<div class="compare"><h3>Now vs. this time yesterday</h3>
      ${row('Temperature', at('t', y), cur.t, fT, dT, '°')}
      ${row('Humidity', at('rh', y), cur.rh, (v) => Math.round(v) + '%', (d) => d, '%')}
      ${row('Cloud cover', at('cc', y), cur.cc, (v) => Math.round(v) + '%', (d) => d, '%')}
      ${row('Pressure', at('ps', y), cur.ps, (v) => fPr(v) + ' ' + prU(), cPr, ' ' + prU(), prD() + 1)}
      ${row('Wind', at('ws', y), cur.ws, (v) => fW(v) + ' ' + wU(), cW, '')}
    </div>`;
    $('#past').innerHTML = stats + cmp;
  }

  /* ---------------- sun tracker ---------------- */
  const DAY = 86400000;
  const ST = { key: null, yearKey: null };
  const svgNS = (tag, attrs = {}, text) => `<${tag} ${Object.entries(attrs).map(([k, v]) => `${k}="${v}"`).join(' ')}>${text ?? ''}</${tag}>`;
  const durHMS = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m ${String(s % 60).padStart(2, '0')}s`; };
  const deltaMS = (ms) => { const s = Math.round(Math.abs(ms) / 1000); return `${ms >= 0 ? '+' : '−'}${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`; };
  const azTxt = (az) => (num(az) ? `${Math.round(az)}° ${dirName(az)}` : '–');
  const tOr = (t, alt = '–') => (num(t) ? fmtHM(t) : alt);
  /** UTC-midnight epoch of the location's current calendar date */
  function localMidnightUTC(ms) {
    const key = 'ymd' + TZ; let f = fmtCache.get(key);
    if (!f) { try { f = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }); } catch { f = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit' }); } fmtCache.set(key, f); }
    return Date.parse(f.format(ms) + 'T00:00:00Z');
  }

  // curve geometry (viewBox 640×250)
  const CV = { L: 40, R: 624, TOP: 24, HZ: 185, BOT: 212 };
  // dome geometry (viewBox 240×240)
  const DM = { C: 120, R: 98 };
  const domePt = (az, el) => {
    const r = el >= 0 ? (DM.R * (90 - el)) / 90 : DM.R + 7;
    return [DM.C + r * Math.sin(az * Math.PI / 180), DM.C - r * Math.cos(az * Math.PI / 180)];
  };

  function buildSunTracker(mid) {
    const { lat, lon } = S.t; const off = S.t.offset ?? 0;
    const svgW = (el) => Math.max(300, Math.round(el.parentElement.clientWidth - 24));
    const cw = svgW($("#stCurve")); CV.R = cw - 16; $("#stCurve").setAttribute("viewBox", `0 0 ${cw} 250`);
    const today = Solar.times(mid, lat, lon, off);
    const yday = Solar.times(mid - DAY, lat, lon, off), tmrw = Solar.times(mid + DAY, lat, lon, off);
    const partial = !today.polar && (today.rise == null || today.set == null); // first/last day of midnight sun or polar night
    const whole = today.polar || partial;
    const [d0, d1] = whole ? [mid - off, mid - off + DAY] : [today.rise, today.set];
    ST.whole = whole;
    const yMax = Math.max(15, Math.ceil(Math.max(today.maxEl, 1) / 15) * 15);
    const X = (t) => CV.L + ((t - d0) / (d1 - d0)) * (CV.R - CV.L);
    const Y = (e) => (e >= 0 ? CV.HZ - (Math.min(e, yMax) / yMax) * (CV.HZ - CV.TOP) : CV.HZ + (Math.min(-e, 18) / 18) * (CV.BOT - CV.HZ));
    Object.assign(ST, { today, yday, tmrw, d0, d1, X, Y, mid, lat, lon, off });

    // ---- elevation curve ----
    const N = 160, pts = [];
    for (let k = 0; k <= N; k++) { const t = d0 + ((d1 - d0) * k) / N; pts.push([X(t), Y(Solar.position(t, lat, lon).el)]); }
    const line = 'M' + pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L');
    const area = 'M' + pts.map(([x, y]) => `${x.toFixed(1)},${Math.min(y, CV.HZ).toFixed(1)}`).join('L') + `L${CV.R},${CV.HZ}L${CV.L},${CV.HZ}Z`;
    let g = `<defs><linearGradient id="stFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffc94d" stop-opacity=".35"/><stop offset="1" stop-color="#ff8a5b" stop-opacity=".02"/></linearGradient>
      <clipPath id="stPastClip"><rect id="stClipRect" x="${CV.L}" y="0" width="0" height="250"/></clipPath></defs>`;
    g += svgNS('rect', { class: 'below', x: CV.L, y: CV.HZ, width: CV.R - CV.L, height: CV.BOT - CV.HZ });
    for (let e = 15; e <= yMax; e += 15) {
      g += svgNS('line', { class: 'grid-line', x1: CV.L, x2: CV.R, y1: Y(e), y2: Y(e) });
      g += svgNS('text', { x: CV.L - 6, y: Y(e) + 4, 'text-anchor': 'end' }, e + '°');
    }
    g += svgNS('text', { x: CV.L - 6, y: CV.HZ + 4, 'text-anchor': 'end' }, '0°');
    g += svgNS('text', { x: CV.L - 6, y: CV.BOT + 2, 'text-anchor': 'end' }, '−18°');
    if (!whole) {
      if (num(today.goldenAmEnd)) g += svgNS('rect', { class: 'golden', x: X(d0), y: CV.TOP, width: Math.max(0, X(today.goldenAmEnd) - X(d0)), height: CV.HZ - CV.TOP });
      if (num(today.goldenPmStart)) g += svgNS('rect', { class: 'golden', x: X(today.goldenPmStart), y: CV.TOP, width: Math.max(0, X(d1) - X(today.goldenPmStart)), height: CV.HZ - CV.TOP });
    }
    g += svgNS('path', { d: area, fill: 'url(#stFill)' });
    g += svgNS('line', { class: 'horizon-line', x1: CV.L, x2: CV.R, y1: CV.HZ, y2: CV.HZ });
    g += svgNS('path', { class: 'track-future', d: line });
    g += svgNS('path', { class: 'track-past', d: line, 'clip-path': 'url(#stPastClip)' });
    if (today.noon >= d0 && today.noon <= d1) {
      const xn = X(today.noon);
      g += svgNS('line', { class: 'noon-line', x1: xn, x2: xn, y1: Y(today.maxEl), y2: CV.HZ });
      g += svgNS('text', { x: xn, y: Math.max(12, Y(today.maxEl) - 10), 'text-anchor': 'middle', class: 'lbl-strong' }, `☀ Solar noon ${esc(fmtHM(today.noon))} · ${today.maxEl < 0 ? "−" : ""}${Math.abs(today.maxEl).toFixed(1)}°`);
    }
    // local-hour ticks
    const span = (d1 - d0) / HOUR, every = span > 16 ? 3 : span > 9 ? 2 : 1;
    for (let t = Math.ceil((d0 + off) / HOUR) * HOUR - off; t < d1; t += HOUR) {
      const x = X(t); const h = hourOf(t);
      g += svgNS('line', { class: 'grid-line', x1: x, x2: x, y1: CV.BOT, y2: CV.BOT + 4 });
      if (h % every === 0 && x - CV.L > 34 && CV.R - x > 34) g += svgNS('text', { x, y: CV.BOT + 16, 'text-anchor': 'middle' }, esc(fmtH(t)));
    }
    if (partial) {
      g += svgNS('text', { x: (CV.L + CV.R) / 2, y: 247, 'text-anchor': 'middle', class: 'lbl-strong' }, today.rise != null ? `Sun rises at ${esc(fmtHM(today.rise))} and stays up — midnight sun begins (${durHMS(today.dayLen)} of daylight)` : today.set != null ? `Sun sets at ${esc(fmtHM(today.set))} — the midnight sun ends today` : `Transition day: ${durHMS(today.dayLen)} of daylight`);
    } else if (!today.polar) {
      g += svgNS('text', { x: CV.L, y: 247, class: 'lbl-strong' }, `↑ Sunrise ${esc(fmtHM(d0))}`);
      g += svgNS('text', { x: CV.R, y: 247, 'text-anchor': 'end', class: 'lbl-strong' }, `Sunset ${esc(fmtHM(d1))} ↓`);
    } else {
      g += svgNS('text', { x: (CV.L + CV.R) / 2, y: 247, 'text-anchor': 'middle', class: 'lbl-strong' }, today.polar === 'day' ? 'Polar day — the sun does not set today (local midnight → midnight)' : 'Polar night — the sun stays below the horizon today');
    }
    g += `<line id="stNowLine" class="now-line" x1="0" x2="0" y1="${CV.TOP}" y2="${CV.BOT}"/>
      <g id="stSunG"><circle class="sun-glow" r="15"/><circle class="sun-core" r="7"/><text id="stSunTxt" class="lbl-strong" text-anchor="middle" y="-20"></text></g>
      <g id="stHover" style="display:none"><line id="stHoverLine" class="hover-line" x1="0" x2="0" y1="${CV.TOP}" y2="${CV.BOT}"/><circle id="stHoverDot" class="hover-dot" r="5"/></g>`;
    $('#stCurve').innerHTML = g;
    $('#stCurveTip').hidden = true;

    // ---- sky dome ----
    let d = '';
    d += svgNS('circle', { class: 'dome-edge', cx: DM.C, cy: DM.C, r: DM.R });
    [30, 60].forEach((e) => {
      d += svgNS('circle', { class: 'dome-ring', cx: DM.C, cy: DM.C, r: (DM.R * (90 - e)) / 90 });
      d += svgNS('text', { x: DM.C + 3, y: DM.C - (DM.R * (90 - e)) / 90 + 11 }, e + '°');
    });
    d += svgNS('circle', { cx: DM.C, cy: DM.C, r: 2, fill: 'rgba(255,255,255,.5)' });
    [['N', 0], ['E', 90], ['S', 180], ['W', 270]].forEach(([n, a]) => {
      const [x, y] = domePt(a, -1).map((v, i) => (i === 0 ? DM.C + (v - DM.C) * 1.11 : DM.C + (v - DM.C) * 1.11));
      d += svgNS('text', { x, y: y + 4, 'text-anchor': 'middle', class: 'lbl-strong' }, n);
    });
    const dp = [];
    for (let k = 0; k <= 144; k++) { const t = d0 + ((d1 - d0) * k) / 144; const p = Solar.position(t, lat, lon); if (p.el >= -0.3) dp.push(domePt(p.az, Math.max(0, p.el))); }
    if (dp.length > 1) d += svgNS('path', { class: 'track-future', d: 'M' + dp.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L') });
    [[today.riseAz, '↑'], [today.setAz, '↓']].forEach(([az, s]) => {
      if (!num(az)) return;
      const [x, y] = domePt(az, 0);
      d += svgNS('line', { class: 'dome-ray', x1: DM.C, y1: DM.C, x2: x, y2: y });
      d += svgNS('circle', { class: 'ev-dot', cx: x, cy: y, r: 4 });
      const [lx, ly] = [DM.C + (x - DM.C) * 0.8, DM.C + (y - DM.C) * 0.8];
      d += svgNS('text', { x: lx, y: ly + 4, 'text-anchor': 'middle' }, `${s}${Math.round(az)}°`);
    });
    d += `<g id="stDomeSun"><circle class="sun-glow" r="13"/><circle class="sun-core" r="6"/></g>`;
    d += `<circle id="stDomeHover" class="hover-dot" r="5" style="display:none"/>`;
    $('#stDome').innerHTML = d;

    // ---- static stats ----
    const Yr = yearData(mid);
    const dl = today.dayLen, dly = dl - yday.dayLen, dlt = tmrw.dayLen - dl;
    const polarTxt = today.polar === 'day' ? 'Sun stays up all day (polar day)' : 'Sun stays below the horizon (polar night)';
    const noonAz = Solar.position(today.noon, lat, lon).az;
    const vsPeak = today.maxEl - Yr.el[Yr.iElMax];
    $('#stStats').innerHTML = `
      <div class="stat"><small>Elevation now</small><b id="stEl">–</b><span id="stElSub"></span></div>
      <div class="stat"><small>Azimuth now</small><b id="stAz">–</b><span id="stAzSub"></span></div>
      <div class="stat"><small>Shadow length</small><b id="stShadow">–</b><span id="stShadowSub"></span></div>
      <div class="stat"><small id="stCountLbl">Daylight left</small><b id="stCount">–</b><span id="stCountSub"></span></div>
      <div class="stat"><small>Sunrise</small><b>${today.polar ? '—' : esc(tOr(today.rise, 'No sunrise'))}</b><span>${today.polar ? polarTxt : `Azimuth ${azTxt(today.riseAz)} · civil dawn ${esc(tOr(today.civilDawn))}`}</span></div>
      <div class="stat"><small>Sunset</small><b>${today.polar ? '—' : esc(tOr(today.set, 'No sunset'))}</b><span>${today.polar ? polarTxt : `Azimuth ${azTxt(today.setAz)} · civil dusk ${esc(tOr(today.civilDusk))}`}</span></div>
      <div class="stat"><small>Solar noon</small><b>${esc(fmtHM(today.noon))}</b><span>Sun due ${dirName(noonAz)} (${Math.round(noonAz)}°) · ${deltaMS(today.noon - (mid - off + DAY / 2))} vs clock noon</span></div>
      <div class="stat"><small>Max sun angle · today</small><b>${fDeg(today.maxEl)}</b><span>${Math.abs(vsPeak) < 0.05 ? 'Highest of the year' : `${fDeg(vsPeak)} vs year peak`} · tomorrow ${fDeg(tmrw.maxEl)}</span></div>
      <div class="stat"><small>Max sun angle · ${Yr.yr}</small><b>${fDeg(Yr.el[Yr.iElMax])}</b><span>${Yr.zenith.length ? `Sun overhead on ${Yr.zenith.map(Yr.md).join(' & ')}` : `Peak ${Yr.md(Yr.iElMax)}`} · lowest noon ${fDeg(Yr.el[Yr.iElMin])} ${Yr.md(Yr.iElMin)}</span></div>
      <div class="stat"><small>Day length</small><b>${durHMS(dl)}</b><span>${deltaMS(dly)} vs yesterday · tomorrow ${deltaMS(dlt)}</span></div>
      <div class="stat"><small>Golden hour</small><b>${today.polar ? '—' : `${esc(tOr(today.goldenPmStart))}–${esc(tOr(today.set))}`}</b><span>${today.polar ? '' : `Morning ${esc(tOr(today.rise))}–${esc(tOr(today.goldenAmEnd))}`}</span></div>
      <div class="stat"><small>Twilight</small><b>${esc(tOr(today.astroDawn, '—'))} · ${esc(tOr(today.astroDusk, '—'))}</b><span>Astronomical dawn · dusk (sun 18° down)</span></div>`;
    const doy = Math.floor((mid - Date.UTC(new Date(mid).getUTCFullYear(), 0, 1)) / DAY) + 1;
    $('#stSub').textContent = `${Math.abs(lat).toFixed(3)}°${lat >= 0 ? 'N' : 'S'} ${Math.abs(lon).toFixed(3)}°${lon >= 0 ? 'E' : 'W'} · day ${doy} of the year · solar declination ${today.decl >= 0 ? '+' : '−'}${Math.abs(today.decl).toFixed(2)}° · equation of time ${deltaMS(today.eot * 60000)}`;

    buildYearChart(Yr);
  }

  const fDeg = (v) => `${v < 0 ? '−' : ''}${Math.abs(v).toFixed(1)}°`;
  const hmH = (h) => { const m = Math.round(h * 60); return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`; };

  /** day length (h) and noon sun angle (°) for every day of the location's current year — cached per place/year */
  function yearData(mid) {
    const { lat, lon } = S.t; const off = S.t.offset ?? 0;
    const yr = new Date(mid).getUTCFullYear();
    const key = `${lat.toFixed(2)},${lon.toFixed(2)},${yr}`;
    const jan1 = Date.UTC(yr, 0, 1), nDays = (Date.UTC(yr + 1, 0, 1) - jan1) / DAY;
    if (!ST.yr || ST.yr.key !== key) {
      ST.yr = {
        key, yr, jan1, nDays, lat, lon, off, ...Solar.year(jan1, nDays, lat, lon, off),
        md: (k) => new Date(jan1 + k * DAY).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' }),
      };
    }
    ST.yr.todayK = Math.round((mid - jan1) / DAY);
    return ST.yr;
  }

  function buildYearChart(Yr) {
    const { yr, jan1, nDays, dl, el, todayK, iMin, iMax, iElMax, md, zenith, dayMarks, elMarks, sunSpan, nightSpan } = Yr;
    const yw = Math.max(300, Math.round($('#stYear').parentElement.clientWidth - 24));
    $('#stYear').setAttribute('viewBox', `0 0 ${yw} 150`);
    const W = { L: 34, R: yw - 34, TOP: 10, BOT: 118 };
    const X = (k) => W.L + (k / (nDays - 1)) * (W.R - W.L);
    const Yh = (h) => W.BOT - (h / 24) * (W.BOT - W.TOP);                       // day length axis (left, 0–24 h)
    const Ye = (e) => W.BOT - (clamp(e, 0, 90) / 90) * (W.BOT - W.TOP);         // sun angle axis (right, 0–90°)
    Object.assign(Yr, { W, X, Yh, Ye });
    let g = '';
    [0, 6, 12, 18, 24].forEach((h) => { g += svgNS('line', { class: 'grid-line', x1: W.L, x2: W.R, y1: Yh(h), y2: Yh(h) }) + svgNS('text', { x: W.L - 5, y: Yh(h) + 4, 'text-anchor': 'end' }, h + 'h'); });
    [0, 45, 90].forEach((e) => { g += svgNS('text', { x: W.R + 5, y: Ye(e) + 4, fill: '#ffc94d' }, e + '°'); });
    for (let m = 0; m < 12; m++) {
      const k = (Date.UTC(yr, m, 1) - jan1) / DAY;
      g += svgNS('line', { class: 'grid-line', x1: X(k), x2: X(k), y1: W.TOP, y2: W.BOT + 4 });
      g += svgNS('text', { x: X(k) + 3, y: W.BOT + 16 }, new Date(Date.UTC(yr, m, 1)).toLocaleDateString(undefined, { month: 'short', timeZone: 'UTC' }));
    }
    const ptsH = dl.map((v, k) => `${X(k).toFixed(1)},${Yh(v).toFixed(1)}`);
    const ptsE = el.map((v, k) => `${X(k).toFixed(1)},${Ye(v).toFixed(1)}`);
    g += svgNS('path', { class: 'yr-area', d: `M${W.L},${Yh(0)}L${ptsH.join('L')}L${W.R},${Yh(0)}Z` });
    g += svgNS('path', { class: 'yr-line', d: 'M' + ptsH.join('L') });
    g += svgNS('path', { class: 'yr-el', d: 'M' + ptsE.join('L') });
    elMarks.forEach((m) => { g += svgNS('circle', { class: 'yr-el-ext' + (m.big ? ' big' : ''), cx: X(m.k).toFixed(1), cy: Ye(el[m.k]).toFixed(1), r: m.big ? 5 : 3.6 }); });
    dayMarks.forEach((k) => { g += svgNS('circle', { class: 'yr-ext', cx: X(k).toFixed(1), cy: Yh(dl[k]).toFixed(1), r: 4.2 }); });
    const tx = X(todayK), ty = Yh(dl[todayK] ?? 0);
    g += svgNS('line', { class: 'yr-today', x1: tx, x2: tx, y1: W.TOP, y2: W.BOT });
    g += svgNS('circle', { class: 'yr-dot', cx: tx, cy: ty, r: 5 });
    g += svgNS('circle', { class: 'yr-dot', cx: tx, cy: Ye(el[todayK] ?? 0), r: 5 });
    g += svgNS('text', { x: tx + (tx > W.R - 150 ? -8 : 8), y: W.TOP + 10, 'text-anchor': tx > W.R - 150 ? 'end' : 'start', class: 'lbl-strong' }, `Today ${hmH(dl[todayK] ?? 0)} · ${fDeg(el[todayK] ?? 0)}`);
    g += `<g id="stYearHover" style="display:none"><line id="stYHLine" class="hover-line" x1="0" x2="0" y1="${W.TOP}" y2="${W.BOT}"/>
      <circle id="stYHDay" class="hover-dot" r="4.5" stroke="#7cc4ff"/><circle id="stYHEl" class="hover-dot" r="4.5" stroke="#ffc94d"/></g>`;
    $('#stYear').innerHTML = g;
    $('#stYearTip').hidden = true;
    const nSun = dl.filter((v) => v >= 23.99).length, nNight = dl.filter((v) => v <= 0.01).length;
    const range = (sp) => (sp[0] === sp[1] ? md(sp[0]) : `${md(sp[0])}–${md(sp[1])}`);
    $('#stYearNote').textContent = [
      nSun ? `Midnight sun ${range(sunSpan)} (${nSun} day${nSun > 1 ? 's' : ''})` : `Longest ${md(iMax)} · ${hmH(dl[iMax])}`,
      nNight ? `Polar night ${range(nightSpan)} (${nNight} day${nNight > 1 ? 's' : ''})` : `Shortest ${md(iMin)} · ${hmH(dl[iMin])}`,
      zenith.length ? `Sun overhead (90°) ${zenith.map(md).join(' & ')}` : `Highest sun ${md(iElMax)} · ${fDeg(el[iElMax])}`,
    ].join('  ·  ');
  }

  /* ---- hover tooltips (past/future sun angle, any day of the year) ---- */
  function svgX(svg, e) {
    const r = svg.getBoundingClientRect(); const vb = svg.viewBox.baseVal;
    return ((e.clientX - r.left) * vb.width) / r.width;
  }
  function placeTip(tip, svg, sx, sy) {
    tip.hidden = false;
    const r = svg.getBoundingClientRect(), pr = tip.parentElement.getBoundingClientRect(), vb = svg.viewBox.baseVal;
    const px = r.left - pr.left + (sx * r.width) / vb.width, py = r.top - pr.top + (sy * r.height) / vb.height;
    const w = tip.offsetWidth, h = tip.offsetHeight;
    let left = px + 16; if (left + w > pr.width - 4) left = px - 16 - w;
    tip.style.left = Math.max(4, left) + 'px';
    tip.style.top = clamp(py - h / 2, 4, Math.max(4, pr.height - h - 4)) + 'px';
  }
  const relTag = (t) => { const d = t - Date.now(); return Math.abs(d) < 60e3 ? 'now' : d > 0 ? `in ${dur(d)}` : `${dur(d)} ago`; };

  function curveHover(e) {
    if (!ST.today || !ST.X) return;
    const svg = $('#stCurve'); const x = svgX(svg, e);
    const t = ST.d0 + clamp((x - CV.L) / (CV.R - CV.L), 0, 1) * (ST.d1 - ST.d0);
    const p = Solar.position(t, ST.lat, ST.lon);
    const sx = ST.X(t), sy = ST.Y(p.el);
    $('#stHover').style.display = '';
    $('#stHoverLine').setAttribute('x1', sx.toFixed(1)); $('#stHoverLine').setAttribute('x2', sx.toFixed(1));
    $('#stHoverDot').setAttribute('cx', sx.toFixed(1)); $('#stHoverDot').setAttribute('cy', sy.toFixed(1));
    const [dx, dy] = domePt(p.az, p.el); const dh = $('#stDomeHover');
    dh.style.display = ''; dh.setAttribute('cx', dx.toFixed(1)); dh.setAttribute('cy', dy.toFixed(1));
    const shadow = p.el > 0.5 ? `${(1 / Math.tan(p.el * Math.PI / 180)).toFixed(2)}× height` : '—';
    const tip = $('#stCurveTip');
    tip.innerHTML = `<b>${esc(fmtDay(t))} ${esc(fmtDate(t))}, ${esc(fmtHM(t))}<span class="tag">${relTag(t)}</span></b>
      <div><i style="background:#ffc94d"></i>Sun angle: ${fDeg(p.el)}</div>
      <div><i style="background:#7cc4ff"></i>Azimuth: ${azTxt(p.az)}</div>
      <div><i style="background:#9aa7c2"></i>Shadow: ${shadow}</div>
      <div><i style="background:#ff8a5b"></i>${Solar.phase(p.el)}</div>`;
    placeTip(tip, svg, sx, sy);
  }
  function curveLeave() {
    const h = $('#stHover'); if (h) h.style.display = 'none';
    const dh = $('#stDomeHover'); if (dh) dh.style.display = 'none';
    $('#stCurveTip').hidden = true;
  }

  function yearHover(e) {
    const Yr = ST.yr; if (!Yr || !Yr.X) return;
    const svg = $('#stYear'); const x = svgX(svg, e);
    const k = clamp(Math.round(((x - Yr.W.L) / (Yr.W.R - Yr.W.L)) * (Yr.nDays - 1)), 0, Yr.nDays - 1);
    const sx = Yr.X(k);
    $('#stYearHover').style.display = '';
    $('#stYHLine').setAttribute('x1', sx.toFixed(1)); $('#stYHLine').setAttribute('x2', sx.toFixed(1));
    $('#stYHDay').setAttribute('cx', sx.toFixed(1)); $('#stYHDay').setAttribute('cy', Yr.Yh(Yr.dl[k]).toFixed(1));
    $('#stYHEl').setAttribute('cx', sx.toFixed(1)); $('#stYHEl').setAttribute('cy', Yr.Ye(Yr.el[k]).toFixed(1));
    const day = Yr.jan1 + k * DAY; const ev = Solar.times(day, Yr.lat, Yr.lon, Yr.off);
    const rel = k - Yr.todayK;
    const tag = rel === 0 ? 'today' : rel === 1 ? 'tomorrow' : rel === -1 ? 'yesterday' : rel > 0 ? `in ${rel} days` : `${-rel} days ago`;
    const dDl = (Yr.dl[k] - Yr.dl[Yr.todayK]) * HOUR;
    const tip = $('#stYearTip');
    tip.innerHTML = `<b>${new Date(day).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })}<span class="tag">${tag}</span></b>
      <div><i style="background:#7cc4ff"></i>Day length: ${hmH(Yr.dl[k])}${rel ? ` (${dDl >= 0 ? '+' : '−'}${hmH(Math.abs(dDl) / HOUR)} vs today)` : ''}</div>
      <div><i style="background:#ffc94d"></i>Max sun angle: ${Yr.zenith.includes(k) ? `90° — sun directly overhead (zenith passage) at ${esc(fmtHM(ev.noon))}` : `${fDeg(Yr.el[k])} at ${esc(fmtHM(ev.noon))}`}</div>
      <div><i style="background:#ff9a3d"></i>${ev.polar === 'day' ? 'Midnight sun — no sunset' : ev.polar === 'night' ? 'Polar night — no sunrise' : ev.rise == null && ev.set == null ? 'Sunrise/sunset transition day' : `Sunrise ${esc(tOr(ev.rise, 'none'))} · sunset ${esc(tOr(ev.set, 'none'))}`}</div>`;
    placeTip(tip, svg, sx, Yr.Ye(Yr.el[k]));
  }
  function yearLeave() {
    const h = $('#stYearHover'); if (h) h.style.display = 'none';
    $('#stYearTip').hidden = true;
  }
  [['#stCurve', curveHover, curveLeave], ['#stYear', yearHover, yearLeave]].forEach(([sel, move, leave]) => {
    const el = $(sel);
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerdown', move);
    el.addEventListener('pointerleave', leave);
    el.addEventListener('pointercancel', leave);
  });

  /** live part — runs every second */
  function updateSunTracker() {
    if (!S.t || typeof Solar === 'undefined') return;
    const now = Date.now(); const mid = localMidnightUTC(now);
    const key = `${S.t.lat.toFixed(4)},${S.t.lon.toFixed(4)},${TZ},${mid}`;
    if (ST.key !== key) { ST.key = key; buildSunTracker(mid); }
    const { today, tmrw, d0, d1, X, Y } = ST;
    const p = Solar.position(now, S.t.lat, S.t.lon);
    const up = p.el > -0.833 + 0.27; // apparent elevation of the sun's centre at rise/set ≈ −0.56°
    const x = X(clamp(now, d0, d1)), y = Y(p.el);

    const sunG = $('#stSunG'); if (!sunG) return;
    sunG.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
    sunG.classList.toggle('sun-down', p.el < 0);
    // label above the dot (below it would hit the sunrise/sunset captions), pulled inwards at the chart edges
    const txt = $('#stSunTxt'); txt.textContent = `${p.el.toFixed(1)}°`; txt.setAttribute('y', -20);
    txt.setAttribute('text-anchor', x < CV.L + 30 ? 'start' : x > CV.R - 30 ? 'end' : 'middle'); txt.setAttribute('x', x < CV.L + 30 ? -8 : x > CV.R - 30 ? 8 : 0);
    const nl = $('#stNowLine'); nl.setAttribute('x1', x.toFixed(1)); nl.setAttribute('x2', x.toFixed(1)); nl.style.display = now >= d0 && now <= d1 ? '' : 'none';
    $('#stClipRect').setAttribute('width', Math.max(0, x - CV.L).toFixed(1));

    const [dx, dy] = domePt(p.az, p.el);
    const ds = $('#stDomeSun'); ds.setAttribute('transform', `translate(${dx.toFixed(1)} ${dy.toFixed(1)})`); ds.classList.toggle('sun-down', p.el < 0);

    // countdown to the next event
    let lbl, target, sub;
    if (today.polar === 'day') { lbl = 'Polar day'; target = null; sub = 'Sun stays up all day'; }
    else if (today.polar === 'night') { lbl = 'Polar night'; target = null; sub = 'Sun stays below the horizon'; }
    else if (ST.whole) { lbl = 'Daylight today'; target = null; sub = today.rise != null ? `Midnight sun from ${fmtHM(today.rise)}` : today.set != null ? `First sunset after the midnight sun, at ${fmtHM(today.set)}` : 'Transition day'; $('#stCount').textContent = durHMS(today.dayLen); }
    else if (now < today.rise) { lbl = 'Sunrise in'; target = today.rise; sub = `Sunrise at ${fmtHM(today.rise)}`; }
    else if (now < today.set) { lbl = 'Daylight left'; target = today.set; sub = `${Math.round(((now - today.rise) / today.dayLen) * 100)}% of daylight elapsed`; }
    else { lbl = 'Sunrise in'; target = tmrw.rise; sub = num(tmrw.rise) ? `Tomorrow at ${fmtHM(tmrw.rise)}` : 'No sunrise tomorrow'; }
    $('#stCountLbl').textContent = lbl;
    if (!ST.whole || today.polar) $('#stCount').textContent = num(target) ? durHMS(target - now) : '—';
    $('#stCountSub').textContent = sub;

    const ph = Solar.phase(p.el);
    $('#stEl').textContent = `${p.el >= 0 ? '' : '−'}${Math.abs(p.el).toFixed(2)}°`;
    $('#stElSub').textContent = up ? `${ph} · ${p.ha < 0 ? 'rising' : 'descending'}` : `${ph} · below horizon`;
    $('#stAz').textContent = `${p.az.toFixed(1)}°`;
    $('#stAzSub').textContent = `${dirName(p.az)} · ${p.ha < 0 ? 'before' : 'after'} solar noon`;
    if (p.el > 0.5) {
      const r = 1 / Math.tan(p.el * Math.PI / 180);
      $('#stShadow').textContent = `${r < 10 ? r.toFixed(2) : Math.round(r)}× height`;
      $('#stShadowSub').textContent = `A 1.7 m person casts ${(1.7 * r).toFixed(1)} m · pointing ${dirName((p.az + 180) % 360)}`;
    } else { $('#stShadow').textContent = '—'; $('#stShadowSub').textContent = 'Sun too low for a defined shadow'; }
    $('#stPhase').textContent = `${ph}${num(target) ? ` · ${lbl.toLowerCase()} ${dur(target - now)}` : ''}`;
  }

  /* ---------------- moon tracker (moon.js) ---------------- */
  const MT = { key: null, diskAt: 0 };
  const MV = { L: 40, R: 624, TOP: 24, HZ: 168, BOT: 212 };      // curve geometry; below the horizon down to −30°
  /** the Moon's disk with its lit part. Unrotated, the bright limb faces right; rot turns it clockwise on screen. */
  function moonDiskSVG(illum, r, rot = 0, cls = '') {
    const k = clamp(illum, 0, 1), rx = Math.abs(1 - 2 * k) * r;
    const lit = k < 0.004 ? '' : k > 0.996 ? `<circle r="${r}" class="m-lit"/>`
      : `<path class="m-lit" d="M0,${-r}A${r},${r} 0 0 1 0,${r}A${rx.toFixed(2)},${r} 0 0 ${k < 0.5 ? 0 : 1} 0,${-r}Z" transform="rotate(${rot.toFixed(1)})"/>`;
    return `<g class="moon-disk ${cls}"><circle r="${r}" class="m-dark"/>${lit}<circle r="${r}" class="m-rim"/></g>`;
  }
  // the bright limb as seen from here: Lunar's tilt is anticlockwise from straight up
  const limbRot = (p) => -p.tilt - 90;
  // calendar icon, upright: lit on the right while waxing in the northern hemisphere, on the left in the southern
  const moonIcon = (illum, waxing, south, size = 22) => `<svg viewBox="-12 -12 24 24" width="${size}" height="${size}" aria-hidden="true">${moonDiskSVG(illum, 10.5, waxing !== south ? 0 : 180)}</svg>`;
  const pct = (v) => `${Math.round(v * 100)}%`;
  const dayTag = (t) => { const d = Math.round((localMidnightUTC(t) - localMidnightUTC(Date.now())) / DAY); return d === 0 ? 'today' : d === 1 ? 'tomorrow' : d === -1 ? 'yesterday' : d > 0 ? `in ${d} days` : `${-d} days ago`; };
  const whenTxt = (t) => `${fmtDay(t)} ${fmtDate(t)}, ${fmtHM(t)}`;

  /** when the Moon is up at night over the next 18 h, and how cloudy those hours look */
  function moonViewing() {
    const { H } = S.t; const now = Date.now(); const hrs = [];
    for (let i = nowIdx(); i < H.time.length && H.time[i] <= now + 18 * HOUR; i++) {
      const t = Math.max(H.time[i], now);
      if (Lunar.position(t, MT.lat, MT.lon).alt > 3 && Solar.position(t, MT.lat, MT.lon).el < -6) hrs.push({ t, cc: H.cc[i] });
    }
    if (!hrs.length) return { title: 'Not up after dark', sub: 'The Moon isn’t above the horizon at night in the next 18 h' };
    const cc = hrs.reduce((s, h) => s + (num(h.cc) ? h.cc : 0), 0) / hrs.length;
    const title = cc < 25 ? 'Clear view' : cc < 60 ? 'Partly cloudy view' : cc < 85 ? 'Mostly hidden by cloud' : 'Hidden by cloud';
    return { title, sub: `${fmtHM(hrs[0].t)}–${fmtHM(hrs[hrs.length - 1].t + HOUR)} · cloud cover ${Math.round(cc)}%` };
  }

  function buildMoonTracker(mid) {
    const { lat, lon } = S.t; const off = S.t.offset ?? 0;
    const svg = $('#mtCurve'); const cw = Math.max(300, Math.round(svg.parentElement.clientWidth - 24));
    MV.R = cw - 16; svg.setAttribute('viewBox', `0 0 ${cw} 250`);
    const d0 = mid - off, d1 = d0 + DAY;
    const ev = Lunar.times(mid, lat, lon, off), evT = Lunar.times(mid + DAY, lat, lon, off);
    const yMax = Math.max(15, Math.ceil(Math.max(ev.transitAlt, 1) / 15) * 15);
    const X = (t) => MV.L + ((t - d0) / DAY) * (MV.R - MV.L);
    const Y = (a) => (a >= 0 ? MV.HZ - (Math.min(a, yMax) / yMax) * (MV.HZ - MV.TOP) : MV.HZ + (Math.min(-a, 30) / 30) * (MV.BOT - MV.HZ));
    Object.assign(MT, { ev, evT, d0, d1, X, Y, lat, lon, off, mid, diskAt: 0, south: lat < 0 });

    // ---- altitude curve ----
    const pts = [];
    for (let k = 0; k <= 192; k++) { const t = d0 + (DAY * k) / 192; pts.push([X(t), Y(Lunar.position(t, lat, lon).alt)]); }
    const line = 'M' + pts.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L');
    const area = 'M' + pts.map(([x, y]) => `${x.toFixed(1)},${Math.min(y, MV.HZ).toFixed(1)}`).join('L') + `L${MV.R},${MV.HZ}L${MV.L},${MV.HZ}Z`;
    let g = `<defs><linearGradient id="mtFill" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#dfe6fb" stop-opacity=".28"/><stop offset="1" stop-color="#7c8fc8" stop-opacity=".02"/></linearGradient>
      <clipPath id="mtPastClip"><rect id="mtClipRect" x="${MV.L}" y="0" width="0" height="250"/></clipPath></defs>`;
    g += svgNS('rect', { class: 'below', x: MV.L, y: MV.HZ, width: MV.R - MV.L, height: MV.BOT - MV.HZ });
    for (let e = 15; e <= yMax; e += 15) {
      g += svgNS('line', { class: 'grid-line', x1: MV.L, x2: MV.R, y1: Y(e), y2: Y(e) });
      g += svgNS('text', { x: MV.L - 6, y: Y(e) + 4, 'text-anchor': 'end' }, e + '°');
    }
    g += svgNS('text', { x: MV.L - 6, y: MV.HZ + 4, 'text-anchor': 'end' }, '0°');
    g += svgNS('text', { x: MV.L - 6, y: MV.BOT + 2, 'text-anchor': 'end' }, '−30°');
    g += svgNS('path', { d: area, fill: 'url(#mtFill)' });
    g += svgNS('line', { class: 'horizon-line', x1: MV.L, x2: MV.R, y1: MV.HZ, y2: MV.HZ });
    g += svgNS('path', { class: 'track-future', d: line });
    g += svgNS('path', { class: 'track-past', d: line, 'clip-path': 'url(#mtPastClip)' });
    if (!ev.alwaysDown && ev.transit > d0 + 20 * 60e3 && ev.transit < d1 - 20 * 60e3) {
      const xt = X(ev.transit);
      g += svgNS('line', { class: 'noon-line', x1: xt, x2: xt, y1: Y(ev.transitAlt), y2: MV.HZ });
      g += svgNS('text', { x: clamp(xt, MV.L + 70, MV.R - 70), y: Math.max(12, Y(ev.transitAlt) - 10), 'text-anchor': 'middle', class: 'lbl-strong' }, `☾ Highest ${esc(fmtHM(ev.transit))} · ${fDeg(ev.transitAlt)}`);
    }
    [[ev.rise, '↑'], [ev.set, '↓']].forEach(([t, s]) => {
      if (!num(t)) return;
      const x = X(t);
      g += svgNS('circle', { class: 'ev-dot', cx: x, cy: MV.HZ, r: 4 });
      g += svgNS('text', { x: clamp(x, MV.L + 24, MV.R - 24), y: MV.HZ - 9, 'text-anchor': 'middle', class: 'lbl-strong' }, `${s}${esc(fmtHM(t))}`);
    });
    const every = (MV.R - MV.L) / 8 < 56 ? 6 : 3;                 // hour labels: every 3 h, or 6 h on narrow screens
    for (let t = Math.ceil((d0 + off) / HOUR) * HOUR - off; t < d1; t += HOUR) {
      const x = X(t);
      g += svgNS('line', { class: 'grid-line', x1: x, x2: x, y1: MV.BOT, y2: MV.BOT + 4 });
      if (hourOf(t) % every === 0 && x - MV.L > 20 && MV.R - x > 20) g += svgNS('text', { x, y: MV.BOT + 16, 'text-anchor': 'middle' }, esc(fmtH(t)));
    }
    const caption = ev.alwaysUp ? 'The Moon stays above the horizon all day'
      : ev.alwaysDown ? 'The Moon stays below the horizon all day'
      : [num(ev.rise) ? `Moonrise ${fmtHM(ev.rise)}` : 'No moonrise today', num(ev.set) ? `moonset ${fmtHM(ev.set)}` : 'no moonset today'].join(' · ');
    g += svgNS('text', { x: (MV.L + MV.R) / 2, y: 247, 'text-anchor': 'middle', class: 'lbl-strong' }, esc(caption));
    g += `<line id="mtNowLine" class="now-line" x1="0" x2="0" y1="${MV.TOP}" y2="${MV.BOT}"/>
      <g id="mtMoonG"><circle class="moon-glow" r="14"/><g id="mtMoonDisk"></g><text id="mtMoonTxt" class="lbl-strong" text-anchor="middle" y="-19"></text></g>
      <g id="mtHover" style="display:none"><line id="mtHoverLine" class="hover-line" x1="0" x2="0" y1="${MV.TOP}" y2="${MV.BOT}"/><circle id="mtHoverDot" class="hover-dot" r="5"/></g>`;
    svg.innerHTML = g;
    $('#mtCurveTip').hidden = true;

    // ---- sky dome: today's path above the horizon ----
    let d = svgNS('circle', { class: 'dome-edge', cx: DM.C, cy: DM.C, r: DM.R });
    [30, 60].forEach((e) => {
      d += svgNS('circle', { class: 'dome-ring', cx: DM.C, cy: DM.C, r: (DM.R * (90 - e)) / 90 });
      d += svgNS('text', { x: DM.C + 3, y: DM.C - (DM.R * (90 - e)) / 90 + 11 }, e + '°');
    });
    [['N', 0], ['E', 90], ['S', 180], ['W', 270]].forEach(([n, a]) => {
      const [x, y] = domePt(a, -1).map((v) => DM.C + (v - DM.C) * 1.11);
      d += svgNS('text', { x, y: y + 4, 'text-anchor': 'middle', class: 'lbl-strong' }, n);
    });
    let seg = [], segs = [];
    for (let k = 0; k <= 192; k++) {
      const p = Lunar.position(d0 + (DAY * k) / 192, lat, lon);
      if (p.alt >= -0.3) seg.push(domePt(p.az, Math.max(0, p.alt))); else if (seg.length) { segs.push(seg); seg = []; }
    }
    if (seg.length) segs.push(seg);
    segs.filter((s) => s.length > 1).forEach((s) => { d += svgNS('path', { class: 'track-future', d: 'M' + s.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join('L') }); });
    [[ev.riseAz, '↑'], [ev.setAz, '↓']].forEach(([az, s]) => {
      if (!num(az)) return;
      const [x, y] = domePt(az, 0);
      d += svgNS('line', { class: 'dome-ray', x1: DM.C, y1: DM.C, x2: x, y2: y });
      d += svgNS('circle', { class: 'ev-dot', cx: x, cy: y, r: 4 });
      d += svgNS('text', { x: DM.C + (x - DM.C) * 0.8, y: DM.C + (y - DM.C) * 0.8 + 4, 'text-anchor': 'middle' }, `${s}${Math.round(az)}°`);
    });
    d += `<g id="mtDomeMoon"><circle class="moon-glow" r="12"/><g id="mtDomeDisk"></g></g><circle id="mtDomeHover" class="hover-dot" r="5" style="display:none"/>`;
    $('#mtDome').innerHTML = d;

    // ---- stats ----
    const now = Date.now(), p = Lunar.position(now, lat, lon);
    const next = Lunar.phases(now, 4), full = next.find((x) => x.k === 2), nw = next.find((x) => x.k === 0), qtr = next.find((x) => x.k === 1 || x.k === 3);
    const sizeVs = (p.diam / 31.09 - 1) * 100;                    // 31.09′ = the apparent diameter at the mean distance
    const fullNote = !full ? '' : full.dist < 361000 ? `Supermoon — ${fD(full.dist)} away` : full.dist > 404000 ? `Micromoon — ${fD(full.dist)} away` : dayTag(full.t);
    const riseTxt = (t, alt) => (num(t) ? esc(fmtHM(t)) : alt);
    const nextRise = num(ev.rise) ? null : num(evT.rise) ? `Tomorrow ${fmtHM(evT.rise)}` : '';
    const nextSet = num(ev.set) ? null : num(evT.set) ? `Tomorrow ${fmtHM(evT.set)}` : '';
    const view = moonViewing();
    $('#mtStats').innerHTML = `
      <div class="stat"><small>Altitude now</small><b id="mtAlt">–</b><span id="mtAltSub"></span></div>
      <div class="stat"><small>Azimuth now</small><b id="mtAz">–</b><span id="mtAzSub"></span></div>
      <div class="stat"><small>Illumination</small><b id="mtIllum">–</b><span id="mtIllumSub"></span></div>
      <div class="stat"><small id="mtCountLbl">Next moonrise</small><b id="mtCount">–</b><span id="mtCountSub"></span></div>
      <div class="stat"><small>Moonrise</small><b>${riseTxt(ev.rise, ev.alwaysUp ? 'Up all day' : 'None today')}</b><span>${num(ev.rise) ? `Azimuth ${azTxt(ev.riseAz)}` : esc(nextRise || (ev.alwaysUp ? 'Above the horizon all day' : 'Below the horizon all day'))}</span></div>
      <div class="stat"><small>Moonset</small><b>${riseTxt(ev.set, ev.alwaysDown ? 'Down all day' : 'None today')}</b><span>${num(ev.set) ? `Azimuth ${azTxt(ev.setAz)}` : esc(nextSet || '')}</span></div>
      <div class="stat"><small>Highest today</small><b>${ev.alwaysDown ? '—' : fDeg(ev.transitAlt)}</b><span>${ev.alwaysDown ? 'Below the horizon all day' : `${esc(fmtHM(ev.transit))} · due ${dirName(ev.transitAz)}`}</span></div>
      <div class="stat"><small>Distance</small><b>${esc(fD(p.dist))}</b><span>Looks ${p.diam.toFixed(1)}′ wide · ${Math.abs(sizeVs) < 0.5 ? 'average size' : `${Math.abs(sizeVs).toFixed(0)}% ${sizeVs > 0 ? 'larger' : 'smaller'} than average`}</span></div>
      <div class="stat"><small>Next full moon</small><b>${full ? esc(`${fmtDay(full.t)} ${fmtDate(full.t)}`) : '—'}</b><span>${full ? `${esc(fmtHM(full.t))} · ${esc(fullNote)}` : ''}</span></div>
      <div class="stat"><small>Next new moon</small><b>${nw ? esc(`${fmtDay(nw.t)} ${fmtDate(nw.t)}`) : '—'}</b><span>${nw ? `${esc(fmtHM(nw.t))} · ${dayTag(nw.t)}` : ''}</span></div>
      <div class="stat"><small>${qtr ? esc(qtr.name) : 'Next quarter'}</small><b>${qtr ? esc(`${fmtDay(qtr.t)} ${fmtDate(qtr.t)}`) : '—'}</b><span>${qtr ? `${esc(fmtHM(qtr.t))} · ${dayTag(qtr.t)}` : ''}</span></div>
      <div class="stat"><small>Moon viewing</small><b>${esc(view.title)}</b><span>${esc(view.sub)}</span></div>`;
    $('#mtSub').textContent = `${Lunar.phaseName(p.elong)} · ${pct(p.illum)} lit · ${Lunar.age(now).toFixed(1)} days old · ${fD(p.dist)} away`;

    // ---- next 30 days ----
    const evs = Lunar.phases(d0, 9);
    let strip = '';
    for (let k = 0; k < 30; k++) {
      const t = d0 + k * DAY + 21 * HOUR, q = Lunar.position(t, lat, lon);
      const e = evs.find((x) => x.t >= d0 + k * DAY && x.t < d0 + (k + 1) * DAY);
      const label = new Date(d0 + k * DAY + off).toLocaleDateString(undefined, { day: 'numeric', timeZone: 'UTC' });
      const wd = new Date(d0 + k * DAY + off).toLocaleDateString(undefined, { weekday: 'narrow', timeZone: 'UTC' });
      strip += `<div class="mt-day${k === 0 ? ' today' : ''}${e ? ' ev' : ''}" title="${esc(`${fmtDate(d0 + k * DAY + 12 * HOUR)} · ${Lunar.phaseName(q.elong)} · ${pct(q.illum)} lit${e ? ` · ${e.name} at ${fmtHM(e.t)}` : ''}`)}">
        <span>${esc(wd)}</span>${moonIcon(q.illum, q.waxing, MT.south, 24)}<b>${esc(label)}</b>${e ? `<em>${esc(['New', '1st Q', 'Full', 'Last Q'][e.k])}</em>` : ''}</div>`;
    }
    $('#mtStrip').innerHTML = strip;
    $('#mtMonthNote').textContent = full && full.dist < 361000 ? `Supermoon on ${fmtDate(full.t)}` : '';
  }

  /** live part — runs every second while the page is visible */
  function updateMoonTracker() {
    if (!S.t || typeof Lunar === 'undefined' || !$('#mtCurve')) return;
    if ($('[data-sec="moon"]')?.classList.contains('user-hidden')) return;
    const now = Date.now(); const mid = localMidnightUTC(now);
    const key = `${S.t.lat.toFixed(4)},${S.t.lon.toFixed(4)},${TZ},${mid}`;
    if (MT.key !== key) { MT.key = key; buildMoonTracker(mid); }
    const { ev, evT, d0, d1, X, Y } = MT;
    const p = Lunar.position(now, MT.lat, MT.lon), up = p.alt > -0.3;
    const x = X(clamp(now, d0, d1)), y = Y(p.alt);
    const g = $('#mtMoonG'); if (!g) return;
    g.setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`); g.classList.toggle('moon-down', !up);
    // label above the dot, or below it when it would run into the "Highest" caption
    const nearTop = !ev.alwaysDown && Math.abs(x - X(ev.transit)) < 90 && y < Y(ev.transitAlt) + 34;
    const txt = $('#mtMoonTxt'); txt.textContent = fDeg(p.alt); txt.setAttribute('y', nearTop ? 26 : -19);
    txt.setAttribute('text-anchor', x < MV.L + 30 ? 'start' : x > MV.R - 30 ? 'end' : 'middle'); txt.setAttribute('x', x < MV.L + 30 ? -8 : x > MV.R - 30 ? 8 : 0);
    const nl = $('#mtNowLine'); nl.setAttribute('x1', x.toFixed(1)); nl.setAttribute('x2', x.toFixed(1));
    $('#mtClipRect').setAttribute('width', Math.max(0, x - MV.L).toFixed(1));
    const [dx, dy] = domePt(p.az, p.alt);
    const dm = $('#mtDomeMoon'); dm.setAttribute('transform', `translate(${dx.toFixed(1)} ${dy.toFixed(1)})`); dm.classList.toggle('moon-down', !up);
    // the lit side turns slowly: redraw the disks once a minute
    if (now - MT.diskAt > 60e3) {
      MT.diskAt = now;
      const rot = limbRot(p);
      $('#mtMoonDisk').innerHTML = moonDiskSVG(p.illum, 7, rot);
      $('#mtDomeDisk').innerHTML = moonDiskSVG(p.illum, 6, rot);
      $('#mtDisk').innerHTML = moonDiskSVG(p.illum, 56, rot, 'big') + svgNS('text', { x: 0, y: -62, 'text-anchor': 'middle' }, '↑ straight up');
      $('#mtDiskNote').textContent = `${Lunar.phaseName(p.elong)} · ${pct(p.illum)} lit${up ? '' : ' · below the horizon now'}`;
      $('#mtIllum').textContent = pct(p.illum);
      $('#mtIllumSub').textContent = `${Lunar.phaseName(p.elong)} · ${p.waxing ? 'waxing' : 'waning'} · ${Lunar.age(now).toFixed(1)} days old`;
    }
    $('#mtAlt').textContent = `${p.alt >= 0 ? '' : '−'}${Math.abs(p.alt).toFixed(2)}°`;
    const rising = Lunar.position(now + 5 * 60e3, MT.lat, MT.lon).alt > p.alt;
    $('#mtAltSub').textContent = up ? (rising ? 'Above the horizon · rising' : 'Above the horizon · sinking') : 'Below the horizon';
    $('#mtAz').textContent = `${p.az.toFixed(1)}°`;
    $('#mtAzSub').textContent = `${dirName(p.az)}${up ? ' · look this way' : ''}`;
    // countdown to the next moonrise or moonset
    const evts = [[ev.rise, 'rise'], [ev.set, 'set'], [evT.rise, 'rise'], [evT.set, 'set']].filter(([t]) => num(t) && t > now).sort((a, b) => a[0] - b[0]);
    const nxt = evts.find(([, k]) => (up ? k === 'set' : k === 'rise'));
    $('#mtCountLbl').textContent = up ? 'Moonset in' : 'Moonrise in';
    $('#mtCount').textContent = nxt ? durHMS(nxt[0] - now) : '—';
    $('#mtCountSub').textContent = nxt ? `${dayTag(nxt[0]) === 'today' ? 'Today' : 'Tomorrow'} at ${fmtHM(nxt[0])}` : up ? 'Stays up through tomorrow' : 'Stays down through tomorrow';
    $('#mtPhase').textContent = `${up ? `Up · ${fDeg(p.alt)}` : 'Below the horizon'}${nxt ? ` · ${up ? 'sets' : 'rises'} in ${dur(nxt[0] - now)}` : ''}`;
  }

  function moonHover(e) {
    if (!MT.X) return;
    const svg = $('#mtCurve'); const x = svgX(svg, e);
    const t = MT.d0 + clamp((x - MV.L) / (MV.R - MV.L), 0, 1) * DAY;
    const p = Lunar.position(t, MT.lat, MT.lon);
    const sx = MT.X(t), sy = MT.Y(p.alt);
    $('#mtHover').style.display = '';
    $('#mtHoverLine').setAttribute('x1', sx.toFixed(1)); $('#mtHoverLine').setAttribute('x2', sx.toFixed(1));
    $('#mtHoverDot').setAttribute('cx', sx.toFixed(1)); $('#mtHoverDot').setAttribute('cy', sy.toFixed(1));
    const [dx, dy] = domePt(p.az, p.alt); const dh = $('#mtDomeHover');
    dh.style.display = p.alt > -0.3 ? '' : 'none'; dh.setAttribute('cx', dx.toFixed(1)); dh.setAttribute('cy', dy.toFixed(1));
    const tip = $('#mtCurveTip');
    tip.innerHTML = `<b>${esc(whenTxt(t))}<span class="tag">${relTag(t)}</span></b>
      <div><i style="background:#dfe6fb"></i>Moon altitude: ${fDeg(p.alt)}${p.alt < -0.3 ? ' (below the horizon)' : ''}</div>
      <div><i style="background:#7cc4ff"></i>Azimuth: ${azTxt(p.az)}</div>
      <div><i style="background:#f3efd9"></i>${pct(p.illum)} lit · ${Lunar.phaseName(p.elong).toLowerCase()}</div>`;
    placeTip(tip, svg, sx, sy);
  }
  function moonLeave() {
    const h = $('#mtHover'); if (h) h.style.display = 'none';
    const dh = $('#mtDomeHover'); if (dh) dh.style.display = 'none';
    $('#mtCurveTip').hidden = true;
  }
  if ($('#mtCurve')) {
    const el = $('#mtCurve');
    el.addEventListener('pointermove', moonHover); el.addEventListener('pointerdown', moonHover);
    el.addEventListener('pointerleave', moonLeave); el.addEventListener('pointercancel', moonLeave);
  }

  function renderStatus() {
    const pill = $('#livePill'); pill.className = 'live-pill';
    const L = S.loc;
    if (!L) { $('#liveText').textContent = 'Waiting for location'; return; }
    if (L.source === 'gps') { pill.classList.add('live'); $('#liveText').textContent = `Live · GPS ±${L.acc < 1000 ? Math.round(L.acc) + ' m' : (L.acc / 1000).toFixed(1) + ' km'}`; }
    else if (L.source === 'saved') { pill.classList.add('manual'); $('#liveText').textContent = L.at ? `Saved location · ${ago(L.at)}` : 'Last known location'; }
    else { pill.classList.add('manual'); $('#liveText').textContent = 'Manual location · auto-refreshing'; }
    const lat = `${Math.abs(L.lat).toFixed(3)}°${L.lat >= 0 ? 'N' : 'S'}`, lon = `${Math.abs(L.lon).toFixed(3)}°${L.lon >= 0 ? 'E' : 'W'}`;
    $('#locMeta').textContent = `${lat}, ${lon}${S.t && num(S.t.elev) ? ` · ${Math.round(S.t.elev)} m` : ''}`;
    $('#locateBtn').classList.toggle('on', S.mode === 'gps');
  }

  function tick() {
    if (S.t) {
      $('#clock').textContent = `Local ${fmt(Date.now(), { hour: 'numeric', minute: '2-digit', second: '2-digit' })} ${S.t.tzAbbr || ''}`.trim();
      $('#updated').textContent = `Updated ${ago(S.lastFetch)}${S.source === 'cache' ? ' · saved copy' : S.source === 'stale' ? ' · offline copy' : ''}`;
      const left = S.nextFetch - Date.now();
      $('#nextRefresh').textContent = S.fetching ? 'Updating…' : left > 0 && left < Infinity ? `Next update in ${Math.floor(left / 60e3)}:${String(Math.floor((left % 60e3) / 1000)).padStart(2, '0')}` : '';
      if (!document.hidden) { updateSunTracker(); safely('moon tracker', updateMoonTracker); }
    }
    if (Date.now() >= S.nextFetch && !document.hidden && !S.fetching) refresh('auto');
  }

  /* ---------------- live feed ---------------- */
  const FEED_ICON = { info: '•', alert: '☔', warn: '⚠️', err: '⚠️', good: '✓' };
  function feed(kind, icon, msg) {
    S.feed.unshift({ t: Date.now(), kind, icon: icon || FEED_ICON[kind], msg, fresh: true });
    const fb = document.getElementById("feedBadge"); if (fb && document.getElementById("app").dataset.active !== "feed") fb.hidden = false;
    if (S.feed.length > FEED_MAX) S.feed.length = FEED_MAX;
    renderFeed();
  }
  function renderFeed() {
    $('#feed').innerHTML = S.feed.map((f) => `<li class="${f.kind}${f.fresh ? ' fresh' : ''}"><span class="f-ico" aria-hidden="true">${f.icon}</span>
      <div class="f-text">${esc(typeof f.msg === 'function' ? f.msg() : f.msg)}<time>${deviceTime(f.t)} · ${ago(f.t)}</time></div></li>`).join('');
    S.feed.forEach((f) => { f.fresh = false; });            // only new entries slide in
  }
  // announcement keys remember when they were made, so a long-running session can forget old ones
  const once = (key, fn) => { if (!S.announced.has(key)) { S.announced.set(key, Date.now()); fn(); } };
  const pruneAnnounced = () => { const cut = Date.now() - 48 * HOUR; S.announced.forEach((t, k) => { if (t < cut) S.announced.delete(k); }); };

  function snapshot() {
    const { cur } = S.t;
    return { t: cur.t, rh: cur.rh, cc: cur.cc, ps: cur.ps, ws: cur.ws, wc: cur.wc, label: condNow(), time: cur.time };
  }

  function feedAfterRefresh(reason) {
    const snap = snapshot(); const prev = S.prevSnap; const u = S.pulse;
    if (prev) {
      let changes = 0;
      const dTemp = snap.t - prev.t;
      if (Math.abs(dTemp) >= 0.5) { changes++; feed('info', dTemp > 0 ? '🌡️' : '🧊', () => `Temperature ${dTemp > 0 ? 'rose' : 'fell'} ${Math.abs(dT(dTemp)).toFixed(1)}° to ${fT(snap.t)}`); }
      if (Math.abs(snap.rh - prev.rh) >= 4) { changes++; feed('info', '💧', `Humidity ${snap.rh > prev.rh ? 'up' : 'down'} to ${Math.round(snap.rh)}% (was ${Math.round(prev.rh)}%)`); }
      if (Math.abs(snap.cc - prev.cc) >= 15) { changes++; feed('info', '☁️', `Cloud cover ${snap.cc > prev.cc ? 'increased' : 'decreased'} to ${Math.round(snap.cc)}%`); }
      if (Math.abs(snap.ps - prev.ps) >= 0.8) { changes++; feed('info', '📉', () => `Pressure ${snap.ps > prev.ps ? 'rising' : 'falling'}: ${fPr(snap.ps)} ${prU()}`); }
      if (Math.abs(snap.ws - prev.ws) >= 6) { changes++; feed('info', '💨', () => `Wind ${snap.ws > prev.ws ? 'picked up' : 'eased'} to ${fW(snap.ws)} ${wU()}`); }
      if (snap.label !== prev.label) { changes++; feed(isWet(snap.wc) || stormyNow() ? 'alert' : 'info', '🔄', `Conditions changed: ${prev.label} → ${snap.label}`); }
      if (!changes && reason !== 'auto-quiet') feed('good', '✓', snap.time !== prev.time ? 'New observation — conditions steady' : 'Checked — no change since last update');
    }
    feedPulse(u);
    S.prevSnap = snap;
    checkUpcoming();
  }
  /** log Pulse Advisor level changes (only while window, threshold and profile are unchanged) */
  function feedPulse(u) {
    const key = `${P('pulseWin')}|${P('pulseThr')}|${P('profile')}`;
    if (S.prevPulse && S.prevPulse.key === key && S.prevPulse.level !== u.level) {
      feed(u.level > S.prevPulse.level ? 'warn' : 'good', '🫀', `Pulse Advisor: ${u.verdict}. ${u.detail}`);
    } else if (!S.prevPulse) {
      feed(u.level >= 2 ? 'alert' : u.level === 1 ? 'warn' : 'good', '🫀', `Pulse Advisor: ${u.verdict}. ${u.detail}`);
    }
    S.prevPulse = { key, level: u.level };
  }

  /** forward-looking alerts, each announced once */
  function checkUpcoming() {
    if (!S.t) return;
    const { H, M, D } = S.t; const now = Date.now(); const i0 = nowIdx(); const thr = P('pulseThr');
    for (let i = i0 + 1; i < H.time.length && H.time[i] < now + 3 * HOUR; i++) {
      if ((H.pp[i] ?? 0) >= thr) { once('rain-' + H.time[i], () => feed('alert', '☔', `Rain likely around ${fmtHM(H.time[i])} (${H.pp[i]}% chance)`)); break; }
    }
    if (M) for (let j = 0; j < M.time.length; j++) {
      if (M.time[j] < now) continue; if (M.time[j] > now + HOUR) break;
      if ((M.pr[j] ?? 0) >= 0.1) { once('nc-' + M.time[j], () => feed('alert', '🌧️', `Nowcast: rain may start in ~${dur(M.time[j] - now)} (${fmtHM(M.time[j])})`)); break; }
    }
    for (let i = i0; i < H.time.length && H.time[i] < now + 6 * HOUR; i++) {
      if (H.wc[i] >= 95) { once('ts-' + H.time[i], () => feed('warn', '⚡', `Thunderstorm risk around ${fmtHM(H.time[i])}`)); break; }
    }
    [...D.sr.map((t) => ['Sunrise', '🌅', t]), ...D.ss.map((t) => ['Sunset', '🌇', t])].forEach(([name, icon, t]) => {
      if (num(t) && t > now && t - now <= HOUR) once(name + t, () => feed('info', icon, `${name} in ${dur(t - now)} (${fmtHM(t)})`));
    });
    const uv = S.t.cur.day ? at('uv', now) : 0;
    if (uv >= 6) once('uv-' + dIdx(now) + S.loc.lat.toFixed(2), () => feed('warn', '🧴', `UV index ${uv.toFixed(1)} (${uvCat(uv)}) — sunscreen and shade recommended`));
    const g = at('wg', now);
    if (g >= 60) once('gust-' + i0, () => feed('warn', '🌬️', () => `Strong gusts right now: ${fW(g)} ${wU()}`));
  }

  /* ---------------- data refresh (with the on-device cache) ---------------- */
  const cacheTTL = () => (P('cacheMin') || 0) * 60e3;
  /** next refresh: a quarter-hour mark (+1 min for Open-Meteo to publish) nearest to one TTL after the fetch */
  const nextRefreshAt = (at) => Math.ceil((at + (cacheTTL() || QH) - QH / 2 - 60e3) / QH) * QH + 60e3;
  const hasCache = () => typeof WxCache !== 'undefined';

  async function fetchForecast(loc, mode) {
    try { return await getJSON(forecastURL(loc, mode)); }
    catch (e) { if (/HTTP 400/.test(e.message)) return getJSON(forecastURL(loc, 'legacy')); throw e; } // parameter not accepted: plain request
  }

  async function refresh(reason = 'auto') {
    if (!S.loc) return;
    const token = ++S.fetchToken; const loc = S.loc;
    const mode = wants15(loc) ? 'm15' : 'std';
    // a recent copy saved on this device beats a new request (manual refresh always fetches)
    if (reason !== 'manual' && cacheTTL() && hasCache()) {
      const hit = WxCache.get(loc.lat, loc.lon, { kind: mode });
      if (hit && Date.now() < nextRefreshAt(hit.at)) {
        try {
          if (hit.place && !(loc.name && loc.cc)) Object.assign(loc, hit.place);
          applyData(hit.fc, hit.aq, { at: hit.at, source: 'cache', reason, token });
          return;
        } catch (e) { console.error('SkyPulse: saved copy unusable, fetching instead', e); } // fall through to the network
      }
    }
    S.fetching = true; $('#refreshBtn').classList.add('spin');
    try {
      const [fc, aq, place] = await Promise.all([
        fetchForecast(loc, mode),
        fetchAQ(loc),
        loc.source === 'search' || (loc.name && loc.cc) ? null : reverseGeocode(loc).catch(() => null),   // never rename a searched place
      ]);
      if (token !== S.fetchToken) return; // superseded by a newer request
      if (place) Object.assign(loc, place);
      if (hasCache()) WxCache.put(loc.lat, loc.lon, mode, { fc, aq, place: loc.name ? loc : null });
      applyData(fc, aq, { at: Date.now(), source: 'network', reason, token });
    } catch (e) {
      if (token !== S.fetchToken) return;
      S.nextFetch = Date.now() + 60e3;
      const stale = !S.t && hasCache() ? WxCache.get(loc.lat, loc.lon) : null;
      if (stale) { // offline or API down: show the newest saved copy, however old, and keep retrying
        if (stale.place && !(loc.name && loc.cc)) Object.assign(loc, stale.place);
        applyData(stale.fc, stale.aq, { at: stale.at, source: 'stale', reason, token });
        feed('warn', '📴', `Can't reach the forecast service (${e.message}) — showing data saved ${ago(stale.at)}. Retrying in 1 minute.`);
        return;
      }
      feed('err', '⚠️', `Update failed (${e.message}). Retrying in 1 minute.`);
      if (!S.t) gateFail('Could not load weather data', `${e.message}. Check your connection and try again.`);
      else window.SkyGuard?.report('Error', e.message, e.stack);   // data arrived but couldn't be shown (only acts during start-up)
    } finally {
      if (token === S.fetchToken) { S.fetching = false; $('#refreshBtn').classList.remove('spin'); tick(); }
    }
  }

  function applyData(fc, aq, { at, source, reason, token }) {
    const loc = S.loc;
    store.set('lastLoc', { lat: loc.lat, lon: loc.lon, name: loc.name, sub: loc.sub, cc: loc.cc, country: loc.country, admins: loc.admins });
    // the next launch starts from this fix instead of a permission prompt (rounded to ~100 m, like the API requests)
    if (loc.source === 'gps') store.set('lastGps', { lat: +r3(loc.lat), lon: +r3(loc.lon), acc: Math.round(loc.acc) || null, at: Date.now(), name: loc.name, sub: loc.sub, cc: loc.cc, country: loc.country, admins: loc.admins });
    S.t = processData(fc); S.t.offset = fc.utc_offset_seconds * 1000; S.t.lat = loc.lat; S.t.lon = loc.lon; S.aq = aq;
    S.lastFetch = at; S.source = source;
    S.nextFetch = source === 'stale' ? Date.now() + 60e3 : Math.max(Date.now() + 30e3, nextRefreshAt(at));
    const first = !S.prevSnap;
    renderAll();
    if (first) {
      $('#app').setAttribute('aria-busy', 'false');
      feed('info', source === 'cache' ? '💾' : '🛰️', source === 'cache'
        ? `Loaded the copy saved ${ago(at)} for ${loc.name || 'this point'} — no new request needed`
        : `Loaded ${fc.hourly.time.length} hours of data (${PAST_DAYS} days past → ${FC_DAYS} days ahead)${S.t.rich ? ' plus 15-minute steps' : ''} for ${loc.name || 'this point'}, grid elevation ${Math.round(fc.elevation)} m`);
    }
    feedAfterRefresh(reason);
    hideGate();
    updateHazards(token);
  }

  /* ---------------- hazards: cyclones + warnings ---------------- */
  const LVN = { red: 3, orange: 2, yellow: 1, info: 0 };
  async function updateHazards(token = S.fetchToken) {
    if (!S.t || typeof Hazards === 'undefined') return;
    const loc = S.loc;
    S.hzAt = Date.now();
    try {
      const hz = await Hazards.update({ loc: { lat: S.t.lat, lon: S.t.lon }, t: S.t, cc: loc.cc, countryName: loc.country, admins: loc.admins });
      if (!hz || token !== S.fetchToken) return;                    // superseded by a newer place or update
      S.hz = hz;
    } catch (e) { console.warn('hazards', e); return; }
    safely('weather effects', applyFx);
    updatePulse(); safely('Pulse Advisor', renderPulse); safely('current conditions', renderHero);
    safely('alerts', () => hazardFeed(S.hz));
  }
  function hazardFeed(hz) {
    const w = hz.warnings.filter((x) => LVN[x.level] >= 1);
    const badge = $('#alertBadge');
    badge.hidden = !w.length; badge.textContent = w.length;
    badge.classList.toggle('amber', !w.some((x) => LVN[x.level] >= 2));
    $('#stormBadge').hidden = !hz.threat;
    hz.warnings.forEach((x) => {
      const what = { red: 'red warning', orange: 'orange alert', yellow: 'yellow advisory', info: 'notice' }[x.level] || 'warning';
      if (LVN[x.level] >= 2 || x.source === 'official') once('w-' + x.id + x.level, () => feed(LVN[x.level] >= 2 ? 'warn' : 'alert', x.icon || '⚠️', `${x.source === 'official' ? 'Official' : 'Forecast'} ${what} — ${x.title}. ${x.text}`));
    });
    const th = hz.threat;
    if (th) once(`tc-${th.s.key}-${th.level}`, () => feed('warn', '🌀', () => `${th.s.classText || 'Tropical cyclone'} ${th.s.name}: ${th.level === 'direct' ? 'direct threat' : th.level === 'near' ? 'close pass' : 'approaching'} — now ${fD(th.dNow)} away; closest approach ${fD(th.cpa.dKm)} at ${fmtDay(th.cpa.t)} ${fmtHM(th.cpa.t)}.`));
    feedPulse(S.pulse);
  }

  /* ---------------- weather effects ---------------- */
  const FX_KINDS = ['none', 'drizzle', 'rain', 'heavy', 'storm', 'cyclone', 'snow', 'fog', 'clouds', 'stars'];
  function applyFx() {
    if (!S.t || typeof FX === 'undefined') return;
    const c = S.t.cur, code = c.wc, pr = c.pr || 0;
    let kind = 'none', intensity = 0.5, hail = false;
    if (code >= 95) { kind = 'storm'; intensity = code === 95 ? 0.75 : 1; hail = code !== 95; }
    else if (code === 82) { kind = 'heavy'; intensity = 1; }
    else if (code === 65 || code === 67) { kind = 'heavy'; intensity = 0.85; }
    else if (code === 63 || code === 81 || code === 66) { kind = 'rain'; intensity = 0.75; }
    else if (code === 61 || code === 80) { kind = 'rain'; intensity = 0.4; }
    else if (code >= 51 && code <= 57) { kind = 'drizzle'; intensity = code === 51 || code === 56 ? 0.45 : code === 53 ? 0.7 : 0.95; }
    else if (isSnow(code)) { kind = 'snow'; intensity = code === 71 || code === 85 ? 0.4 : code === 73 ? 0.7 : 1; }
    else if (code === 45 || code === 48) kind = 'fog';
    else if (code === 2 || code === 3) kind = 'clouds';
    else if (!c.day) kind = 'stars';
    if (pr >= 0.1 && ['none', 'clouds', 'stars', 'fog'].includes(kind)) { kind = pr >= 4 ? 'heavy' : pr >= 0.6 ? 'rain' : 'drizzle'; intensity = Math.min(1, 0.3 + pr / 5); }
    else if (kind === 'rain') intensity = Math.max(intensity, Math.min(1, pr / 4));
    if (S.hz?.cyclone) { kind = 'cyclone'; intensity = Math.min(1, 0.5 + (S.hz.tcWindowKt(1) || 0) / 130); }
    const force = new URLSearchParams(location.search).get('fx');
    if (force) {
      kind = { moderate: 'rain', light: 'rain', hail: 'storm', thunder: 'storm' }[force] || force;
      if (!FX_KINDS.includes(kind)) kind = 'none';
      intensity = { light: 0.35, moderate: 0.75, drizzle: 0.8, heavy: 1, storm: 0.9, hail: 1, cyclone: 1 }[force] ?? 0.7;
      hail = force === 'hail';
    }
    FX.set({ kind, intensity, hail, windKmh: kind === 'cyclone' ? Math.max(c.ws, 90) : c.ws, windFromDeg: c.wd, isDay: c.day,
      hemisphere: S.hz?.hemisphere || (S.t.lat < 0 ? 'S' : 'N'), stormBearing: S.hz?.stormBearing, quality: P('effects') });
    setScene(kind === 'cyclone' ? 'cyclone' : WX.scene(code, c.day));
  }
  function setScene(name) {
    document.body.classList.forEach((k) => { if (k.startsWith('scene-')) document.body.classList.remove(k); });
    document.body.classList.add('scene-' + name);
  }

  function setLocation(loc, why) {
    const changedPlace = !S.loc || haversine(S.loc, loc) > 0.5;
    // a GPS fix has no name yet: reuse one saved for this spot instead of asking the reverse geocoder again
    if (!loc.name && hasCache()) { const p = WxCache.place(loc.lat, loc.lon); if (p) Object.assign(loc, p); }
    S.loc = loc;
    if (changedPlace) { S.prevSnap = null; S.prevPulse = null; S.hz = null; S.announced.clear(); S.chartAnimate = true; S.obs = null; S.mx.clear(); }
    if (why) feed('info', loc.source === 'gps' ? '📍' : '🔎', why);
    renderStatus();
    refresh('location');
  }

  function haversine(a, b) {
    const R = 6371, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLon = (b.lon - a.lon) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }

  /* ---------------- geolocation ---------------- */
  function startGPS() {
    if (!('geolocation' in navigator)) { fallbackFromGPS('This browser does not support geolocation.'); return; }
    stopGPS();
    S.mode = 'gps'; renderStatus(); $('#locateBtn').classList.add('on');
    if (!S.t) showGate('Finding your location…', 'Allow location access for live, hyper-local updates.');
    S.watchId = navigator.geolocation.watchPosition(onPos, onPosErr, { enableHighAccuracy: true, maximumAge: 30000, timeout: 20000 });
  }
  /** At launch, reuse the last GPS fix instead of prompting for permission on every visit. Live tracking starts by
   *  itself only when the browser already allows it (no prompt), or when the user chose to be asked each time. */
  async function launchLocation() {
    const saved = store.get('lastGps', null);
    let state = 'unknown';
    try {
      const q = navigator.permissions?.query({ name: 'geolocation' });
      state = (await Promise.race([q, new Promise((r) => setTimeout(r, 1500))]))?.state || state;
    } catch { /* Permissions API missing */ }
    if (!saved || !num(saved.lat) || !num(saved.lon) || P('locLaunch') === 'gps' || state === 'granted') { startGPS(); return; }
    S.mode = 'manual';
    setLocation({ ...saved, source: 'saved' }, `Using your saved location from ${ago(saved.at)} — tap Live GPS to update it`);
  }
  function stopGPS() {
    if (S.watchId != null) { navigator.geolocation.clearWatch(S.watchId); S.watchId = null; }
  }
  function onPos(p) {
    if (S.mode !== 'gps') return;
    const { latitude: lat, longitude: lon, accuracy: acc } = p.coords;
    const next = { lat, lon, acc, source: 'gps' };
    if (!S.loc || S.loc.source !== 'gps') {
      setLocation(next, `Live location locked (±${Math.round(acc)} m)`);
      return;
    }
    const km = haversine(S.loc, next);
    // coarse fixes (Wi-Fi/IP positioning on PCs) wander by kilometres: only a shift bigger than the fix's own accuracy counts
    if (km >= Math.max(MOVE_KM, (acc || 0) / 1000)) {
      const refined = acc < (S.loc.acc || Infinity) / 3;
      setLocation(next, refined ? `Location refined to ±${acc < 1000 ? Math.round(acc) + ' m' : (acc / 1000).toFixed(1) + ' km'} — refreshing the forecast` : `You moved ${km.toFixed(1)} km — refreshing forecast for your new position`);
    } else { S.loc.acc = acc; renderStatus(); }
  }
  function onPosErr(e) {
    const msg = e.code === 1 ? 'Location permission was denied.' : e.code === 3 ? 'Timed out while getting your location.' : 'Your location is currently unavailable.';
    if (S.loc && S.loc.source === 'gps') {               // transient error while tracking: keep last fix
      if (e.code === 1) { stopGPS(); S.mode = 'manual'; S.loc.source = 'saved'; renderStatus(); feed('warn', '📍', msg + ' Live tracking stopped.'); }
      return;
    }
    fallbackFromGPS(msg);
  }
  function fallbackFromGPS(msg) {
    stopGPS(); S.mode = 'manual'; renderStatus();
    const saved = store.get('lastLoc', null);
    if (!S.loc && saved && num(saved.lat) && num(saved.lon)) {
      setLocation({ ...saved, source: 'saved' }, `${msg} Showing your last known place.`);
    } else if (!S.loc) {
      gateFail(msg, 'You can retry GPS or search for a city instead.');
    } else feed('warn', '📍', msg);
  }

  /* ---------------- gate & toast ---------------- */
  let gateTimer;
  const openGate = () => { clearTimeout(gateTimer); $('#gate').hidden = false; $('#gate').classList.remove('hide'); $('#gateErr').hidden = true; $('#gateErrActions').hidden = true; };
  function showGate(title, msg) {
    openGate(); $('#gateTitle').textContent = title; $('#gateMsg').textContent = msg;
    $('#gateSpinner').classList.remove('off'); $('#gateActions').hidden = true;
  }
  function gateFail(title, msg = '') {
    openGate(); $('#gateTitle').textContent = title; $('#gateMsg').textContent = msg;
    $('#gateSpinner').classList.add('off'); $('#gateActions').hidden = false;
    $('#liveText').textContent = 'No location'; $('#livePill').className = 'live-pill error';
  }
  const hideGate = () => { $('#gate').classList.add('hide'); clearTimeout(gateTimer); gateTimer = setTimeout(() => { $('#gate').hidden = true; }, 450); };
  let toastTimer;
  function toast(msg) { const t = $('#toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), 2600); }

  /* ---------------- search ---------------- */
  let searchTimer, searchSeq = 0, results = [], active = -1;
  const searchMemo = new Map();                         // query → results, so retyping doesn't re-query
  const input = $('#searchInput'), list = $('#searchResults');
  function renderResults() {
    list.hidden = !results.length;
    list.innerHTML = results.map((r, k) => `<li role="option" data-k="${k}" class="${k === active ? 'active' : ''}${r.station ? ' station' : ''}"><span>${esc(r.name)}</span><small>${esc([r.admin1, countryOf(r)].filter(Boolean).join(', '))}</small></li>`).join('');
  }
  /** GeoNames places named exactly as typed first, then matching research stations, then the rest. A GeoNames entry
   *  for one of those stations (within 30 km) is dropped in favour of the labelled one. */
  function mergeResults(q, remote, local) {
    const nq = Stations.norm(q);
    const ok = remote.filter((r) => r && num(r.latitude) && num(r.longitude)
      && !local.some((st) => haversine({ lat: r.latitude, lon: r.longitude }, { lat: st.latitude, lon: st.longitude }) < 30));
    const exact = ok.filter((r) => Stations.norm(r.name) === nq);
    return [...exact, ...local, ...ok.filter((r) => !exact.includes(r))].slice(0, 9);
  }
  function pick(r) {
    if (!r || !num(r.latitude) || !num(r.longitude)) return;
    stopGPS(); S.mode = 'manual';
    input.value = ''; results = []; renderResults(); input.blur();
    const country = countryOf(r);
    setLocation({ lat: r.latitude, lon: r.longitude, name: r.name, sub: [r.admin1, country].filter(Boolean).join(', '), source: 'search',
      cc: r.country_code || (country === 'Antarctica' ? 'AQ' : undefined), country, admins: [...new Set([r.name, r.admin4, r.admin3, r.admin2, r.admin1].filter(Boolean))] }, `Switched to ${r.name}${country ? ', ' + country : ''}`);
    document.body.classList.remove('search-open');
    hideGate();
  }
  input.addEventListener('input', () => {
    clearTimeout(searchTimer);
    const q = input.value.trim();
    if (q.length < 2) { results = []; renderResults(); return; }
    searchTimer = setTimeout(async () => {
      const seq = ++searchSeq, key = q.toLowerCase();
      const local = typeof Stations !== 'undefined' ? Stations.search(q) : [];   // research stations work offline too
      let remote = [], err = null;
      try {
        const r = searchMemo.get(key) || await getJSON(searchURL(q), 8000);
        if (!searchMemo.has(key)) { searchMemo.set(key, r); if (searchMemo.size > 40) searchMemo.delete(searchMemo.keys().next().value); }
        remote = Array.isArray(r.results) ? r.results : [];
      } catch (e) { err = e; }
      if (seq !== searchSeq) return;
      results = local.length ? mergeResults(q, remote, local) : remote; active = results.length ? 0 : -1; renderResults();
      if (!results.length) toast(err ? 'Search failed: ' + err.message : `No places found for “${q}”`);
    }, 300);
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { active = Math.min(results.length - 1, active + 1); renderResults(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); renderResults(); e.preventDefault(); }
    else if (e.key === 'Enter') pick(results[active]);
    else if (e.key === 'Escape') { results = []; renderResults(); }
  });
  list.addEventListener('mousedown', (e) => { const li = e.target.closest('li'); if (li) { e.preventDefault(); pick(results[+li.dataset.k]); } });
  input.addEventListener('blur', () => setTimeout(() => { list.hidden = true; }, 150));
  input.addEventListener('focus', () => { if (results.length) list.hidden = false; });

  /* ---------------- controls ---------------- */
  const setSeg = (sel, attr, val) => document.querySelectorAll(`${sel} button`).forEach((b) => b.classList.toggle('active', b.dataset[attr] === String(val)));

  document.querySelectorAll('[data-unit]').forEach((b) => b.addEventListener('click', () => Prefs.preset(b.dataset.unit === 'F' ? 'imperial' : 'metric')));
  $('#pulseWin').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) Prefs.set('pulseWin', +b.dataset.h); });
  $('#thrInput').addEventListener('input', (e) => Prefs.set('pulseThr', +e.target.value));
  $('#paramTabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    S.param = b.dataset.p; setSeg('#paramTabs', 'p', S.param); S.chartAnimate = true; if (S.t) renderChart();
  });
  $('#srcTabs').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b) return;
    S.src = b.dataset.s; chartControls();
    S.chartAnimate = true; if (S.t) renderChart();
  });
  /** bring the chart's controls in line with S.cv / S.src */
  function chartControls() {
    const cv = S.cv;
    // saved choices may come from another version: fall back to something valid
    if (cv.model !== 'all' && !Models.LIST[cv.model]) cv.model = 'auto';
    if (!Models.BACK.includes(cv.back)) cv.back = 2;
    if (!Models.LEADS.includes(cv.lead)) cv.lead = 1;
    if (!num(cv.ahead)) cv.ahead = 3;
    const days = (n) => `${n} day${n === 1 ? '' : 's'}`, fill = (sel, list, val, txt) => { $(sel).innerHTML = list.map((n) => `<option value="${n}"${n === val ? ' selected' : ''}>${txt(n)}</option>`).join(''); };
    const ahead = Models.aheadOptions(cv.model);
    fill('#backSel', Models.BACK, cv.back, days);
    // a longer range than this model reaches shows as its limit, and comes back with a longer-range model
    fill('#aheadSel', ahead, ahead.filter((d) => d <= cv.ahead).at(-1) ?? 0, (n) => (n ? days(n) : 'none'));
    fill('#leadSel', Models.LEADS, cv.lead, (n) => `${days(n)} before`);
    setSeg('#modelTabs', 'm', cv.model); setSeg('#srcTabs', 's', S.src);
    document.querySelectorAll('#modelTabs button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.m === cv.model)));
    document.querySelectorAll('#srcTabs button').forEach((x) => x.setAttribute('aria-selected', String(x.dataset.s === S.src)));
    const v = $('#verifyBtn');
    v.textContent = S.src === 'obs' ? 'Overlay past forecast' : 'Overlay observed';
    v.classList.toggle('on', !!cv.verify); v.setAttribute('aria-pressed', String(!!cv.verify));
    $('#leadWrap').hidden = !cv.verify;
  }
  const setChart = (patch) => { Object.assign(S.cv, patch); store.set('chart', S.cv); chartControls(); S.chartAnimate = true; if (S.t) renderChart(); };
  $('#modelTabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setChart({ model: b.dataset.m }); });
  $('#verifyBtn').addEventListener('click', () => setChart({ verify: !S.cv.verify }));
  $('#backSel').addEventListener('change', (e) => setChart({ back: +e.target.value }));
  $('#aheadSel').addEventListener('change', (e) => setChart({ ahead: +e.target.value }));
  $('#leadSel').addEventListener('change', (e) => setChart({ lead: +e.target.value }));
  $('#chartLegend').addEventListener('click', (e) => {
    const b = e.target.closest('button'); if (!b || !S.chart) return;
    const on = !S.chart.isDatasetVisible(+b.dataset.i);
    S.chart.setDatasetVisibility(+b.dataset.i, on); S.chart.update();
    b.classList.toggle('off', !on); b.setAttribute('aria-pressed', String(on));
  });
  chartControls();
  $('#refreshBtn').addEventListener('click', () => refresh('manual'));
  $('#locateBtn').addEventListener('click', () => {
    if (S.mode === 'gps' && S.loc?.source === 'gps') {
      navigator.geolocation.getCurrentPosition((p) => { onPos(p); toast(`Location re-checked (±${Math.round(p.coords.accuracy)} m)`); refresh('manual'); }, onPosErr, { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
    } else { feed('info', '📍', 'Switching to live GPS tracking…'); startGPS(); }
  });
  $('#gateRetry').addEventListener('click', startGPS);
  $('#gateSearch').addEventListener('click', () => { hideGate(); $('#placeName').textContent = 'Choose a location'; $('#placeSub').textContent = 'Search for a city above'; input.focus(); });
  // in-card links: jump to the Alerts tab / a storm on the tracker
  document.addEventListener('click', (e) => {
    const go = e.target.closest('[data-goto]');
    if (go) { goTo(go.dataset.goto); return; }
    const st = e.target.closest('[data-goto-storm]');
    if (st) { goTo('storms'); if (typeof Storms !== 'undefined') Storms.select(st.dataset.gotoStorm, { scroll: !isPhone() }); }
  });
  function goTo(tab) {
    if (isPhone()) setTab(tab);
    else ({ alerts: $('#warnCard'), storms: $('#stormsPanel') }[tab])?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // settings changes re-render what they affect
  Prefs.on((changed) => {
    const has = (...k) => k.some((x) => changed.has(x));
    if (has('temp', 'wind', 'precip', 'pressure', 'dist', 'clock')) {
      fmtCache.clear(); ST.key = null; MT.key = null; setSeg('.top-actions .seg', 'unit', P('temp'));
      if (S.t) { renderAll(); renderFeed(); updateHazards(); }
    }
    if (has('pulseWin', 'pulseThr', 'profile')) {
      setSeg('#pulseWin', 'h', P('pulseWin')); $('#thrInput').value = P('pulseThr'); $('#thrVal').textContent = P('pulseThr') + '%';
      if (S.t) { S.pulse = computePulse(); renderPulse(); renderHero(); }
    }
    if (has('tilesHidden') && S.t) renderTiles();
    if (has('effects')) applyFx();
    if (has('min15') && S.loc) refresh('location');
    if (has('cacheMin') && S.lastFetch) S.nextFetch = Math.max(Date.now() + 30e3, nextRefreshAt(S.lastFetch));
    if (has('order', 'hidden')) requestAnimationFrame(() => { if (S.t) { renderChart(); renderQ15(); ST.key = null; updateSunTracker(); MT.key = null; updateMoonTracker(); } if (typeof Storms !== 'undefined') Storms.refresh(); });
  });
  Prefs.hooks({
    dataInfo: () => { if (!hasCache()) return ''; const i = WxCache.info(); return i.places ? `${i.places} place${i.places > 1 ? 's' : ''} · ${i.kb} KB` : 'No saved forecasts'; },
    clearData: () => { if (hasCache()) WxCache.clear(); store.set('lastLoc', null); store.set('lastGps', null); toast('Saved forecasts and places cleared'); },
  });

  let resizeTimer;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    if (S.chart && S.chart.$vw !== window.innerWidth) setTimeout(() => { if (S.t && S.chart?.$vw !== window.innerWidth) safely('chart', renderChart); }, 200); // e.g. phone turned sideways
    resizeTimer = setTimeout(() => { ST.key = null; updateSunTracker(); MT.key = null; updateMoonTracker(); }, 200); // sun/moon SVGs are sized in real pixels
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !S.loc) return;
    if (Date.now() >= S.nextFetch) refresh('auto');
    else if (Date.now() - S.hzAt > HZ_MS) updateHazards();
  });

  /* ---------------- phone app shell: tabs, gestures, search, install ---------------- */
  const TABS = ['now', 'forecast', 'alerts', 'storms', 'sun', 'moon', 'feed'];
  const TAB_TITLE = { now: '', forecast: 'Forecast', alerts: 'Alerts', storms: 'Cyclone tracker', sun: 'Sun & daylight', moon: 'Moon', feed: 'Live feed' };
  const isPhone = () => window.matchMedia('(max-width: 760px)').matches;
  const tabScroll = {};
  function setTab(name, { remember = true } = {}) {
    const main = $('#app'), prev = main.dataset.active;
    const vis = (typeof Layout !== 'undefined' && Layout.visibleTabs) || TABS;
    if (!TABS.includes(name) || !vis.includes(name)) name = vis[0] || 'now';
    if (prev === name) { window.scrollTo({ top: 0, behavior: 'smooth' }); return; }
    tabScroll[prev] = window.scrollY;
    main.dataset.active = name;
    document.querySelectorAll('#tabbar button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
    $('#tabTitle').textContent = TAB_TITLE[name] + (TAB_TITLE[name] && S.loc?.name ? ` · ${S.loc.name}` : '');
    if (remember) store.set('tab', name);
    if (name === 'feed') $('#feedBadge').hidden = true;
    if (typeof Layout !== 'undefined') Layout.emptyCheck();
    window.scrollTo(0, isPhone() ? tabScroll[name] || 0 : window.scrollY);
    // components measured while hidden need a re-layout once visible
    requestAnimationFrame(() => {
      if (name === 'forecast' && S.t) { renderChart(); renderQ15(); }
      if (name === 'sun') { ST.key = null; updateSunTracker(); }
      if (name === 'moon') { MT.key = null; updateMoonTracker(); }
      if (name === 'storms' && typeof Storms !== 'undefined') Storms.refresh();
    });
  }
  $('#tabbar').addEventListener('click', (e) => { const b = e.target.closest('button[data-tab]'); if (b) setTab(b.dataset.tab); });
  window.addEventListener('layout:tabs', (e) => { if (!e.detail.includes($('#app').dataset.active)) setTab(e.detail[0] || 'now', { remember: false }); });

  // horizontal swipe between tabs (ignores swipes that start on scrollable/interactive widgets)
  let sw = null;
  $('#app').addEventListener('touchstart', (e) => {
    if (!isPhone() || e.touches.length !== 1 || e.target.closest('.hourly, .chart-wrap, .q15-wrap, svg, .seg, .sp-map-wrap, .sp-time, .tc-table-wrap, input, .leaflet-container')) { sw = null; return; }
    sw = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
  }, { passive: true });
  $('#app').addEventListener('touchend', (e) => {
    if (!sw) return;
    const dx = e.changedTouches[0].clientX - sw.x, dy = e.changedTouches[0].clientY - sw.y;
    if (Math.abs(dx) > 70 && Math.abs(dy) < 45 && Date.now() - sw.t < 600) {
      const vis = (typeof Layout !== 'undefined' && Layout.visibleTabs) || TABS;
      const i = vis.indexOf($('#app').dataset.active) + (dx < 0 ? 1 : -1);
      if (i >= 0 && i < vis.length) setTab(vis[i]);
    }
    sw = null;
  }, { passive: true });

  // pull to refresh (phones)
  let ptr = null;
  const ptrEl = $('#ptr');
  window.addEventListener('touchstart', (e) => { ptr = isPhone() && window.scrollY <= 0 && !document.body.classList.contains('search-open') && !document.body.classList.contains('sheet-open') && !document.body.classList.contains('map-full') && !e.target.closest('.sp-map-wrap, .leaflet-container') ? { y: e.touches[0].clientY, d: 0 } : null; }, { passive: true });
  window.addEventListener('touchmove', (e) => {
    if (!ptr) return;
    ptr.d = Math.max(0, e.touches[0].clientY - ptr.y);
    if (ptr.d > 6) { ptrEl.style.opacity = Math.min(1, ptr.d / 80); ptrEl.style.transform = `translateY(${Math.min(70, ptr.d * 0.6) - 60}px) rotate(${ptr.d * 3}deg)`; }
  }, { passive: true });
  window.addEventListener('touchend', () => {
    if (!ptr) return;
    const go = ptr.d > 90; ptr = null;
    if (go) {
      ptrEl.classList.add('spin'); ptrEl.style.transform = 'translateY(10px)';
      refresh('manual').finally(() => setTimeout(() => { ptrEl.classList.remove('spin'); ptrEl.style.opacity = 0; ptrEl.style.transform = 'translateY(-60px)'; }, 300));
    } else { ptrEl.style.opacity = 0; ptrEl.style.transform = 'translateY(-60px)'; }
  });

  // search sheet on phones
  $('#searchToggle').addEventListener('click', () => {
    const open = document.body.classList.toggle('search-open');
    if (open) setTimeout(() => input.focus(), 30); else input.blur();
  });
  input.addEventListener('blur', () => setTimeout(() => { if (!input.value) document.body.classList.remove('search-open'); }, 200));
  input.addEventListener('keydown', (e) => { if (e.key === 'Escape') document.body.classList.remove('search-open'); });

  // install as an app (PWA)
  let installEvt = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); installEvt = e; $('#installBtn').hidden = false; });
  $('#installBtn').addEventListener('click', async () => {
    if (!installEvt) return;
    installEvt.prompt(); await installEvt.userChoice.catch(() => null); installEvt = null; $('#installBtn').hidden = true;
  });
  window.addEventListener('appinstalled', () => { $('#installBtn').hidden = true; toast('SkyPulse installed ✓'); });
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    // updateViaCache 'none': the browser always checks sw.js itself for a new release, never its HTTP cache
    window.addEventListener('load', () => navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }).then((reg) => {
      // an installed app can stay open for days: look for a new release whenever it comes back to the front
      document.addEventListener('visibilitychange', () => { if (!document.hidden) reg.update().catch(() => {}); });
    }).catch(() => {}));
    // a new release's worker took over this page: reload once so the page runs the new files too
    if (navigator.serviceWorker.controller) {
      let reloaded = false;
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded) { reloaded = true; location.reload(); } });
    }
  }

  /* ---------------- boot ---------------- */
  const helpers = { esc, safeUrl, fmtHM, fmtH, fmtDay, fmtDate, fT, fW, cW, wU, fP, pU, fV, fD, fPr, prU, dirName, dur, ago, getJSON, cond, miles: isMi };
  Pulse.init(helpers);
  if (typeof Hazards !== 'undefined') Hazards.init(helpers);
  if (typeof Storms !== 'undefined') Storms.init(helpers);
  const startTab = new URLSearchParams(location.search).get('tab') || (P('defaultTab') === 'last' ? store.get('tab', 'now') : P('defaultTab'));
  setTab(startTab, { remember: false });
  setSeg('.top-actions .seg', 'unit', P('temp'));
  setSeg('#pulseWin', 'h', P('pulseWin'));
  $('#thrInput').value = P('pulseThr'); $('#thrVal').textContent = P('pulseThr') + '%';
  setInterval(tick, 1000);
  setInterval(() => { if (S.t) { renderSun(); checkUpcoming(); renderFeed(); pruneAnnounced(); } }, 30e3);
  setInterval(() => { if (S.t && !document.hidden) updateHazards(); }, HZ_MS);
  feed('info', '👋', 'SkyPulse started');
  launchLocation();
})();

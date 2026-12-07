#!/usr/bin/env python3
"""Collect current European weather warnings from MeteoAlarm for SkyPulse.

MeteoAlarm (EUMETNET) republishes the official CAP warnings of 39 national
weather services. Its feeds send no CORS headers and are large (Germany's is
several MB, in eight languages, and still lists warnings that have ended), so
this script, run by the Pages workflow, keeps only what the app needs:

  * warnings that are in force now or later (expired, cancelled, superseded
    and "all clear" messages, and green "no warning" levels, are dropped);
  * one language per warning (English when the agency provides it);
  * each area's name, geocode and, where the agency sends one, its polygon
    (rounded to ~100 m) so the app can tell whether a place is inside it.

It writes one small file per country, LiveWeather/data/meteoalarm/<cc>.json,
plus index.json with per-country status.

Data: MeteoAlarm, https://meteoalarm.org (CC BY 4.0).
Usage: python pipeline/fetch_meteoalarm.py --out LiveWeather/data/meteoalarm
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone

UA = 'Mozilla/5.0 (compatible; SkyPulse-weather/1.0; +https://kauswai.github.io/Live-Weather/)'
API = 'https://feeds.meteoalarm.org/api/v1/warnings/feeds-{}'
UTC = timezone.utc

# ISO country code → MeteoAlarm feed name (the list on https://feeds.meteoalarm.org/)
COUNTRIES = {
    'AD': 'andorra', 'AT': 'austria', 'BE': 'belgium', 'BA': 'bosnia-herzegovina', 'BG': 'bulgaria', 'HR': 'croatia',
    'CY': 'cyprus', 'CZ': 'czechia', 'DK': 'denmark', 'EE': 'estonia', 'FI': 'finland', 'FR': 'france', 'DE': 'germany',
    'GR': 'greece', 'HU': 'hungary', 'IS': 'iceland', 'IE': 'ireland', 'IL': 'israel', 'IT': 'italy', 'LV': 'latvia',
    'LT': 'lithuania', 'LU': 'luxembourg', 'MT': 'malta', 'MD': 'moldova', 'ME': 'montenegro', 'NL': 'netherlands',
    'MK': 'republic-of-north-macedonia', 'NO': 'norway', 'PL': 'poland', 'PT': 'portugal', 'RO': 'romania', 'RS': 'serbia',
    'SK': 'slovakia', 'SI': 'slovenia', 'ES': 'spain', 'SE': 'sweden', 'CH': 'switzerland', 'UA': 'ukraine', 'GB': 'united-kingdom',
}
LEVELS = {'2': 'yellow', '3': 'orange', '4': 'red'}   # MeteoAlarm awareness levels; 1 (green) means "no warning"
MAX_POLY_POINTS = 300


def fetch_json(url: str, timeout: int = 60, tries: int = 2):
    last = None
    for attempt in range(tries):
        try:
            req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': 'application/json'})
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode('utf-8', errors='replace'))
        except Exception as e:  # noqa: BLE001 - any network failure is retried, then reported
            last = e
            time.sleep(1.5 * (attempt + 1))
    raise RuntimeError(f'{url}: {last}')


def parse_time(s: str | None) -> datetime | None:
    if not s:
        return None
    try:
        t = datetime.fromisoformat(s.strip().replace('Z', '+00:00'))
        return t if t.tzinfo else t.replace(tzinfo=UTC)
    except ValueError:
        return None


def param(info: dict, name: str) -> str:
    for p in info.get('parameter') or []:
        if p.get('valueName') == name:
            return str(p.get('value') or '')
    return ''


def level_of(info: dict) -> str | None:
    """'2; yellow; Moderate' → 'yellow' (None for green/unknown)."""
    v = param(info, 'awareness_level')
    m = re.match(r'\s*(\d)', v)
    return LEVELS.get(m.group(1)) if m else None


def type_of(info: dict) -> str:
    """'1; Wind' → 'wind'."""
    v = param(info, 'awareness_type')
    return v.split(';', 1)[1].strip().lower() if ';' in v else v.strip().lower()


def polygon(s: str) -> list[list[float]] | None:
    """CAP polygon 'lat,lon lat,lon …' → [[lat, lon], …], rounded and thinned."""
    pts = []
    for pair in str(s).split():
        try:
            la, lo = pair.split(',')[:2]
            pts.append([round(float(la), 3), round(float(lo), 3)])
        except ValueError:
            continue
    if len(pts) < 3:
        return None
    if len(pts) > MAX_POLY_POINTS:
        step = len(pts) / MAX_POLY_POINTS
        pts = [pts[int(i * step)] for i in range(MAX_POLY_POINTS)]
    return pts


def area_of(a: dict) -> dict:
    out = {'name': str(a.get('areaDesc') or '').strip()}
    geo = a.get('geocode') or []
    code = next((g.get('value') for g in geo if g.get('valueName') == 'EMMA_ID'), None) or next((g.get('value') for g in geo), None)
    if code:
        out['code'] = str(code)
    polys = [p for p in (polygon(s) for s in a.get('polygon') or []) if p]
    if polys:
        out['polys'] = polys
    return out


def pick_language(infos: list[dict]) -> str | None:
    langs = [str(i.get('language') or '') for i in infos]
    return next((l for l in langs if l.lower().startswith('en')), langs[0] if langs else None)


def clip(s, n: int) -> str:
    s = re.sub(r'[ \t]+', ' ', str(s or '')).strip()
    return s if len(s) <= n else s[:n - 1].rstrip() + '…'


def simplify(doc: dict, now: datetime) -> list[dict]:
    """A MeteoAlarm country feed → the warnings that are in force now or later."""
    items = [w.get('alert') or {} for w in (doc or {}).get('warnings') or []]
    # a newer Update or Cancel names the messages it replaces in "references" (sender,identifier,sent …)
    superseded = set()
    for a in items:
        for ref in str(a.get('references') or '').split():
            parts = ref.split(',')
            if len(parts) >= 2:
                superseded.add(parts[1])
    out, seen = [], set()
    for a in items:
        ident = a.get('identifier')
        if a.get('status') != 'Actual' or a.get('msgType') == 'Cancel' or not ident or ident in superseded:
            continue
        infos = [i for i in a.get('info') or [] if isinstance(i, dict)]
        lang = pick_language(infos)
        for k, info in enumerate(i for i in infos if i.get('language') == lang):
            lv = level_of(info)
            if not lv or 'AllClear' in (info.get('responseType') or []):
                continue
            expires = parse_time(info.get('expires'))
            if expires and expires < now:
                continue
            areas = [area_of(x) for x in info.get('area') or []]
            areas = [x for x in areas if x['name'] or x.get('polys')]
            if not areas:
                continue
            onset = info.get('onset') or info.get('effective') or a.get('sent')
            key = (info.get('event'), lv, onset, info.get('expires'), tuple(x.get('code') or x['name'] for x in areas))
            if key in seen:
                continue
            seen.add(key)
            out.append({
                'id': ident + (f'#{k}' if k else ''), 'event': clip(info.get('event'), 120), 'level': lv, 'type': type_of(info),
                'onset': onset, 'expires': info.get('expires'), 'sent': a.get('sent'),
                'headline': clip(info.get('headline'), 300), 'description': clip(info.get('description'), 800),
                'instruction': clip(info.get('instruction'), 500), 'sender': clip(info.get('senderName') or a.get('sender'), 120),
                'web': info.get('web') if str(info.get('web') or '').startswith('https://') else None,
                'lang': lang, 'areas': areas,
            })
    rank = {'red': 0, 'orange': 1, 'yellow': 2}
    out.sort(key=lambda w: (rank[w['level']], w['onset'] or ''))
    return out


def iso(t: datetime) -> str:
    return t.astimezone(UTC).strftime('%Y-%m-%dT%H:%M:%SZ')


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--out', default='LiveWeather/data/meteoalarm')
    args = ap.parse_args()
    now = datetime.now(UTC)
    os.makedirs(args.out, exist_ok=True)

    def one(item):
        cc, slug = item
        t0 = time.time()
        try:
            warnings = simplify(fetch_json(API.format(slug)), now)
            return cc, {'ok': True, 'n': len(warnings), 'secs': round(time.time() - t0, 1)}, warnings
        except Exception as e:  # noqa: BLE001
            print(f'[MeteoAlarm] {cc}: {e}', file=sys.stderr)
            return cc, {'ok': False, 'error': str(e)[:200]}, []

    with ThreadPoolExecutor(max_workers=6) as ex:
        results = list(ex.map(one, COUNTRIES.items()))

    index = {'generated': iso(now), 'source': 'MeteoAlarm (EUMETNET), CC BY 4.0', 'countries': {}}
    for cc, status, warnings in results:
        index['countries'][cc] = status
        doc = {'generated': iso(now), 'country': cc, 'ok': status['ok'], 'source': 'MeteoAlarm', 'warnings': warnings}
        with open(os.path.join(args.out, cc.lower() + '.json'), 'w', encoding='utf-8') as f:
            json.dump(doc, f, ensure_ascii=False, separators=(',', ':'))
    with open(os.path.join(args.out, 'index.json'), 'w', encoding='utf-8') as f:
        json.dump(index, f, ensure_ascii=False, separators=(',', ':'))
    ok = sum(1 for _, s, _ in results if s['ok'])
    print(f'wrote {args.out}: {ok}/{len(results)} countries, {sum(len(w) for *_, w in results)} warnings')
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())

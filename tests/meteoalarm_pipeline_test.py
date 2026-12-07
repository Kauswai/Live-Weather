"""Checks pipeline/fetch_meteoalarm.py's feed simplification against a hand-made MeteoAlarm feed.
Run with: python3 tests/meteoalarm_pipeline_test.py   (stdlib only, no network)"""
import importlib.util
import json
import os
import sys
import unittest
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location('fetch_meteoalarm', os.path.join(HERE, '..', 'pipeline', 'fetch_meteoalarm.py'))
ma = importlib.util.module_from_spec(spec)
spec.loader.exec_module(ma)

NOW = datetime(2026, 12, 7, 6, 0, tzinfo=timezone.utc)
with open(os.path.join(HERE, 'fixtures', 'meteoalarm-sample.json'), encoding='utf-8') as f:
    FEED = json.load(f)


class Simplify(unittest.TestCase):
    def setUp(self):
        self.out = ma.simplify(FEED, NOW)
        self.by_id = {w['id']: w for w in self.out}

    def test_keeps_only_current_warnings(self):
        self.assertEqual(sorted(self.by_id), ['DE.frost.1', 'FR.frost.dup', 'NO.gale.2'])

    def test_drops_expired_superseded_green_allclear_cancel_exercise(self):
        for gone in ('DE.fog.old', 'NO.gale.1', 'ES.green', 'UK.flood.clear', 'FR.cancel', 'FR.exercise'):
            self.assertNotIn(gone, self.by_id)

    def test_prefers_english(self):
        de = self.by_id['DE.frost.1']
        self.assertEqual((de['lang'], de['event'], de['headline']), ('en', 'frost', 'Official WARNING of FROST'))
        self.assertEqual(self.by_id['NO.gale.2']['event'], 'Gale')

    def test_level_type_and_areas(self):
        de = self.by_id['DE.frost.1']
        self.assertEqual((de['level'], de['type']), ('yellow', 'low-temperature'))
        self.assertEqual([a['name'] for a in de['areas']], ['Kreis Greiz', 'Kyffhäuserkreis'])
        self.assertEqual(de['areas'][0]['code'], 'DE352')
        no = self.by_id['NO.gale.2']
        self.assertEqual(no['level'], 'orange')
        self.assertEqual(no['areas'][0]['polys'][0][:2], [[63.788, 8.196], [63.592, 8.563]])

    def test_orange_sorts_first_and_duplicates_collapse(self):
        self.assertEqual(self.out[0]['id'], 'NO.gale.2')
        self.assertEqual(sum(1 for w in self.out if w['id'].startswith('FR.frost.dup')), 1)

    def test_only_https_links(self):
        self.assertIsNone(self.by_id['FR.frost.dup']['web'])
        self.assertEqual(self.by_id['DE.frost.1']['web'], 'https://dwd.de/warnungen')

    def test_empty_or_broken_feed(self):
        self.assertEqual(ma.simplify({}, NOW), [])
        self.assertEqual(ma.simplify({'warnings': [{'alert': {'status': 'Actual', 'identifier': 'x', 'info': [{}]}}]}, NOW), [])

    def test_polygon_thinning(self):
        ring = ' '.join(f'{50 + i / 1000},{10 + i / 1000}' for i in range(1000))
        self.assertEqual(len(ma.polygon(ring)), ma.MAX_POLY_POINTS)
        self.assertIsNone(ma.polygon('1,2 3,4'))

    def test_every_country_has_a_feed_name(self):
        self.assertEqual(len(ma.COUNTRIES), 39)


if __name__ == '__main__':
    sys.exit(unittest.main(verbosity=1, exit=False).result.wasSuccessful() is False)

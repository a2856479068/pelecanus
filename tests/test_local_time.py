"""Local calendar conversion never changes stored timestamps or durations."""
from datetime import datetime
from pathlib import Path
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from server import Monitor, run_filename, guest_filename


class LocalTimeTests(unittest.TestCase):
    def test_export_names_follow_system_calendar_in_summer_and_winter(self):
        for instant in ('2026-10-17T20:08:00+00:00', '2026-01-18T04:08:00+00:00'):
            stamp = datetime.fromisoformat(instant).timestamp()
            expected = f"gpt6-astra-{datetime.fromtimestamp(stamp):%m%d-%H%M%S}.svg"
            self.assertEqual(run_filename({'model':'gpt-6-astra','started':stamp}), expected)
            self.assertEqual(guest_filename({'model':'gpt-6-astra','submitted':stamp}), expected)

    def test_date_groups_sort_and_paginate_by_local_calendar(self):
        with tempfile.TemporaryDirectory() as folder:
            monitor = Monitor(folder)
            # Reverse insertion order and cross local midnight over two pages.
            for day, hour in [(19,0)]*7 + [(18,23)]*7:
                started = datetime(2026,10,day,hour,59).timestamp()
                with monitor.db() as db:
                    db.execute('''INSERT INTO runs
                        (started,finished,status,source,model,base_url,effort,protocol,scene,nonce,prompt)
                        VALUES (?,?,'success','manual','fixture','','low','codex','','','')''',
                        (started, started + 101))
            pages = [monitor.gallery(page=page, group_by='date') for page in (1,2)]
            items = [item for page in pages for item in page['items']]
            self.assertEqual([item['group_key'] for item in items], ['2026-10-18']*7 + ['2026-10-19']*7)
            for item in items:
                self.assertEqual(item['finished'] - item['started'], 101)
                self.assertEqual(item['group_key'], datetime.fromtimestamp(item['started']).strftime('%Y-%m-%d'))


if __name__ == '__main__':
    unittest.main()

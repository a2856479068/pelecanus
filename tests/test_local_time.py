"""Local calendar conversion never changes stored timestamps or durations."""
from datetime import datetime
from pathlib import Path
import sys
import tempfile
import threading
import json
import time
import unittest
from urllib import request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
from server import Monitor, Handler, ThreadingHTTPServer, run_filename, guest_filename, with_local_times


class LocalTimeTests(unittest.TestCase):
    def test_all_display_dates_use_host_time_without_modifying_input(self):
        summer = datetime.fromisoformat('2026-10-18T09:44:00+00:00').timestamp()
        winter = datetime.fromisoformat('2026-01-18T04:08:00+00:00').timestamp()
        source = {'server_time':summer, 'settings':{'next_run':summer+180},
                  'items':[{'started':summer,'finished':summer+101}, {'started':winter}],
                  'account':{'checked_at':summer}, 'guest':{'submitted':winter}}
        result = with_local_times(source)
        self.assertNotIn('local_times', source)
        self.assertNotIn('local_times', source['items'][0])
        for item, key, stamp in [(result,'server_time',summer), (result['settings'],'next_run',summer+180),
                                 (result['items'][0],'started',summer), (result['items'][1],'started',winter),
                                 (result['account'],'checked_at',summer), (result['guest'],'submitted',winter)]:
            self.assertEqual(item[key], stamp)
            self.assertEqual(item['local_times'][str(int(stamp))], datetime.fromtimestamp(stamp).strftime('%Y/%m/%d %H:%M:%S'))
        self.assertEqual(result['items'][0]['finished']-result['items'][0]['started'],101)
        end=(int(summer//1800)+1)*1800
        for bucket in range(end-86400,end,1800):
            self.assertEqual(result['local_times'][str(bucket)],datetime.fromtimestamp(bucket).strftime('%Y/%m/%d %H:%M:%S'))
        self.assertNotIn('local_times',with_local_times({'started':None,'finished':False,'next_run':float('inf')}))

    def test_http_pages_and_state_supply_computer_calendar_labels(self):
        with tempfile.TemporaryDirectory() as folder:
            monitor = Monitor(folder)
            started = time.time()
            with monitor.db() as db:
                rid=db.execute('''INSERT INTO runs
                    (started,finished,status,source,model,base_url,effort,protocol,scene,nonce,prompt)
                    VALUES (?,?,'success','manual','fixture','','low','codex','','','')''',
                    (started,started+101)).lastrowid
            http=ThreadingHTTPServer(('127.0.0.1',0),Handler)
            http.monitor=monitor
            thread=threading.Thread(target=http.serve_forever)
            thread.start()
            client=request.build_opener(request.ProxyHandler({}))
            try:
                for route in ('/api/state','/api/runs?page=1',f'/api/runs/{rid}','/api/runs'):
                    with client.open(f'http://127.0.0.1:{http.server_port}'+route,timeout=3) as response:
                        data=json.load(response)
                    row=data[0] if isinstance(data,list) else data['timeline'][0] if 'timeline' in data else data['items'][0] if 'items' in data else data
                    self.assertEqual(row['local_times'][str(int(started))],datetime.fromtimestamp(started).strftime('%Y/%m/%d %H:%M:%S'))
                    self.assertEqual(row['started'],started)
            finally:
                http.shutdown()
                thread.join(3)
                http.server_close()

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

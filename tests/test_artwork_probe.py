"""Artwork completion and the fixed Codex endpoint, with no real login or network."""
import base64
from contextlib import contextmanager
import io
import json
from pathlib import Path
import ssl
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import codex_probe
from server import Monitor
from worker_wait import wait_for_worker

SVG = '<svg xmlns="http://www.w3.org/2000/svg"><circle r="1"/></svg>'
HTML = '<html><body>fixture</body></html>'
SUCCESS = dict(overall='ok', text_top_p=1.0, audio_top_p=1.0, summary='正常（top_p=1.0 且音频输入受支持）')


class ArtworkProbeTests(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.directory = directory.name
        self.model = Mock(return_value=(SVG, {}, 'drawing'))
        self.probe = Mock(return_value=SUCCESS)
        self.m = Monitor(directory.name, model_call=self.model, probe_call=self.probe)
        self.m.save(dict(protocol='chat', api_key='fixture', base_url='https://example.invalid',
                         model='drawing', effort='ultra'))
        self.gate = threading.Event()
        self.entered = threading.Event()

    def tearDown(self):
        self.gate.set()
        self.wait()
        self.m.shutdown()

    def wait(self):
        wait_for_worker(self.m)
        worker = self.m.probes.worker
        if worker:
            worker.join(timeout=3)
            self.assertFalse(worker.is_alive())

    def delayed(self, active):
        self.entered.set()
        self.gate.wait(5)
        return SUCCESS

    def items(self):
        return self.m.gallery(include_account=True)['items']

    def test_manual_and_scheduled_once_per_artwork_persist_across_restart(self):
        self.assertTrue(self.m.settings()['probe_enabled'])
        self.m.run_once()
        self.wait()
        self.model.return_value = (HTML, {}, 'drawing')
        self.m.start_testing()
        self.m.schedule_once(now=time.time() + 5)
        self.wait()
        self.assertEqual(self.probe.call_count, 2)
        self.assertEqual(self.m.stats()['total'], 2)
        self.assertEqual([r['probe'] for r in self.items()], [SUCCESS, SUCCESS])
        self.assertEqual(self.items()[0]['effort'], 'ultra')
        self.assertNotIn('probe', self.m.gallery()['items'][0])
        self.assertNotIn('codex_probe', self.m.gallery()['items'][0])
        self.m.save(dict(probe_enabled=False))
        self.m.stop_testing()
        self.m.run_once()
        self.wait()
        self.assertNotIn('probe', self.items()[0])
        restarted = Monitor(self.directory, model_call=self.model, probe_call=self.probe)
        self.assertFalse(restarted.settings()['probe_enabled'])
        self.assertEqual(restarted.runs(include_account=True)[1]['probe'], SUCCESS)
        self.assertEqual(self.probe.call_count, 2)
        with self.assertRaises(ValueError):
            self.m.save(dict(probe_enabled='true'))

    def test_no_preview_failure_and_guest_skip_retry_success_runs_once(self):
        self.model.return_value = ('plain text', {}, 'drawing')
        self.m.run_once()
        self.wait()
        self.model.side_effect = ValueError('offline')
        rid = self.m.run_once()
        self.wait()
        self.model.side_effect = None
        self.model.return_value = (SVG, {}, 'drawing')
        self.m.save(dict(guest_enabled=True))
        self.m.guest_test(dict(protocol='chat', api_key='fixture', base_url='https://example.invalid'))
        self.probe.assert_not_called()
        self.assertEqual(self.m.stats()['probe'], dict(ok=0, degraded=0, error=0, pending=0, rate=None))
        self.m.retry_run(rid)
        self.wait()
        self.probe.assert_called_once()

    def test_disabling_cancels_backlog_and_late_results(self):
        self.probe.side_effect = self.delayed
        self.m.run_once()
        self.assertTrue(self.entered.wait(2))
        self.assertEqual(self.items()[0]['probe']['overall'], 'pending')
        self.m.run_once()
        wait_for_worker(self.m)
        self.assertEqual(len(self.items()), 2)
        self.assertEqual(self.m.stats()['probe']['pending'], 2)
        self.probe.assert_called_once()
        self.m.save(dict(probe_enabled=False))
        self.assertFalse(self.probe.call_args.args[0]())
        self.gate.set()
        self.wait()
        self.assertTrue(all('probe' not in item for item in self.items()))
        self.assertEqual(self.m.stats()['probe']['pending'], 0)
        self.probe.assert_called_once()

    def test_deleted_row_cannot_receive_late_result_on_id_reuse(self):
        self.probe.side_effect = self.delayed
        first = self.m.run_once()
        self.assertTrue(self.entered.wait(2))
        self.m.delete_runs([first])
        self.probe.side_effect = RuntimeError('private-detail')
        # Simulate an older writer reusing a rowid while a probe is in flight.
        # Current submissions use a monotonic sequence, even after deletion.
        with self.m.lock, self.m.db() as db:
            second = db.execute("""INSERT INTO runs
                (started,status,source,model,base_url,effort,protocol,scene,nonce,prompt,svg)
                VALUES (?,'success','manual','drawing','','low','chat','','','',?)""",
                (time.time()+1, SVG)).lastrowid
            self.m.probes.enqueue(db, second)
        self.assertEqual(first, second)
        self.gate.set()
        self.wait()
        self.assertEqual(self.probe.call_count, 2)
        self.assertEqual(self.items()[0]['probe']['overall'], 'error')
        self.assertNotIn('private-detail', json.dumps(self.items()))
        self.assertEqual(self.items()[0]['status'], 'success')
        self.assertEqual(self.m.stats()['probe'], dict(ok=0, degraded=0, pending=0, error=1, rate=None))

    def test_verdicts_are_private_and_independent_of_request_success(self):
        self.probe.side_effect = [SUCCESS, SUCCESS, dict(SUCCESS, overall='degraded', audio_top_p=0.98), codex_probe.SafetyStop]
        for _ in range(4):
            self.m.run_once()
            self.wait()
        self.m.save(dict(probe_enabled=False))
        self.m.run_once()
        self.wait()
        expected = dict(ok=2, degraded=1, error=1, pending=0, rate=66.7)
        self.assertNotIn('probe', self.m.state('initial')['stats'])
        private = self.m.state('initial', include_prompts=True)
        self.assertEqual(private['stats']['probe'], expected)
        self.assertEqual(private['stats']['rate'], 100)
        self.assertEqual(private['stats']['total'], 5)
        self.m.delete_runs([r['id'] for r in self.items()])
        self.assertEqual(self.m.stats()['probe'], expected)
        self.assertEqual(Monitor(self.directory).stats()['probe'], expected)
        self.m.reset_generation_data()
        self.assertEqual(self.m.stats()['probe'], dict(ok=0, degraded=0, error=0, pending=0, rate=None))

    @staticmethod
    def remove_probe_ledger(db):
        db.execute("DROP TRIGGER runs_outcome_insert")
        db.execute("DROP TRIGGER runs_probe_outcome")
        db.execute("ALTER TABLE run_outcomes DROP COLUMN probe_status")

    def test_probe_window_and_backfill_of_existing_verdicts(self):
        self.m.run_once()
        self.wait()
        started = self.items()[0]['started']
        with self.m.db() as db:
            self.remove_probe_ledger(db)
        restarted = Monitor(self.directory, probe_call=self.probe)
        self.assertEqual(restarted.stats(started + 86400)['probe']['ok'], 1)
        self.assertIsNone(restarted.stats(started + 86400.01)['probe']['rate'])
        self.probe.assert_called_once()

    def test_incomplete_historical_probes_are_excluded_without_overwriting_artwork(self):
        ids = []
        for _ in range(4):
            ids.append(self.m.run_once())
            self.wait()
        invalid = [dict(SUCCESS, overall='degraded', audio_top_p=None, summary='疑似降智：音频输入被拒绝或失效'),
                   dict(SUCCESS, text_top_p=None), dict(SUCCESS, audio_top_p=True)]
        saved = [(json.dumps(result), rid) for result, rid in zip(invalid, ids)]
        with self.m.db() as db:
            db.executemany("UPDATE runs SET codex_probe=? WHERE id=?", saved)
        for _ in range(2):
            restarted = Monitor(self.directory, probe_call=self.probe)
            stats = restarted.state('initial', include_prompts=True)['stats']
            self.assertEqual(stats['probe'], dict(ok=1, degraded=0, error=3, pending=0, rate=100))
            self.assertEqual((stats['success'], stats['errors']), (4, 0))
            items = {item['id']:item for item in restarted.gallery(include_account=True)['items']}
            for raw, rid in saved:
                self.assertEqual(items[rid]['probe']['overall'], 'error')
                self.assertNotIn('疑似降智', items[rid]['probe']['summary'])
                with restarted.db() as db:
                    self.assertEqual(db.execute("SELECT codex_probe FROM runs WHERE id=?", (rid,)).fetchone()[0], raw)
        self.assertEqual(self.probe.call_count, 4)
        restarted.delete_runs(ids)
        self.assertEqual(restarted.stats()['probe'], stats['probe'])

    def test_failure_keeps_schedule_usage_and_live_revision(self):
        self.probe.side_effect = self.delayed
        self.m.start_testing()
        self.m.schedule_once(now=time.time() + 1)
        self.assertTrue(self.entered.wait(2))
        before = self.m.state('initial')
        self.assertIsNotNone(before['settings']['next_run'])
        self.gate.set()
        self.wait()
        after = self.m.state(before['timeline_tag'])
        self.assertNotEqual(before['timeline_tag'], after['timeline_tag'])
        self.assertEqual(before['settings']['next_run'], after['settings']['next_run'])
        self.probe.side_effect = codex_probe.SafetyStop
        self.m.schedule_once(now=after['settings']['next_run'] + 1)
        self.wait()
        item = self.items()[0]
        self.assertEqual((item['status'], item['probe']['overall'], item['usage']), ('success', 'error', {}))
        self.assertTrue(self.m.settings()['enabled'])
        self.assertEqual(self.m.settings()['consecutive_failures'], 0)

    def test_cancel_before_finish_prevents_probe(self):
        def delayed_model(config, prompt):
            self.entered.set()
            self.gate.wait(5)
            return SVG, {}, 'drawing'
        self.model.side_effect = delayed_model
        rid = self.m.run_once()
        self.assertTrue(self.entered.wait(2))
        self.m.stop_run(rid)
        self.gate.set()
        self.wait()
        self.probe.assert_not_called()

    def test_migrate_old_runs_and_never_replay_on_restart(self):
        self.m.save(dict(probe_enabled=False))
        self.m.run_once()
        self.wait()
        with self.m.db() as db:
            db.execute("DROP INDEX pending_probes")
            self.remove_probe_ledger(db)
            db.execute("ALTER TABLE runs DROP COLUMN codex_probe")
        m = Monitor(self.directory, model_call=self.model, probe_call=self.probe)
        self.assertNotIn('probe', m.runs(include_account=True)[0])
        with m.db() as db:
            db.execute("UPDATE runs SET codex_probe='pending'")
        restarted = Monitor(self.directory, model_call=self.model, probe_call=self.probe)
        self.assertEqual(restarted.runs(include_account=True)[0]['probe']['overall'], 'error')
        self.assertEqual(restarted.stats()['probe']['error'], 1)
        self.probe.assert_not_called()


class ProbeHTTPTests(unittest.TestCase):
    @staticmethod
    def stream(top_p):
        events = [dict(type='response.created', response=dict(top_p=0.91)),
                  dict(type='response.output_text.delta', delta='example'),
                  dict(type='response.completed', response=dict(top_p=top_p))]
        return 200, ''.join('data: ' + json.dumps(event) + '\n\n' for event in events).encode()

    @contextmanager
    def offline(self, *replies):
        with (patch.object(codex_probe, 'load_auth', return_value=('fixture-bearer', 'fixture-id')),
              patch.object(codex_probe.http.client, 'HTTPSConnection') as sockets):
            fake = sockets.return_value
            responses = []
            for status, raw in replies:
                response = Mock(status=status, reason='fixture', headers={'Location': 'https://unused.invalid/'})
                response.read.return_value = raw
                response.__enter__ = Mock(return_value=response)
                response.__exit__ = Mock(return_value=False)
                responses.append(response)
            fake.getresponse.side_effect = responses
            yield fake
            self.assertEqual(sockets.call_count, len(replies))
            for call in sockets.call_args_list:
                self.assertEqual(call.args, ('chatgpt.com', 443))
                ctx = call.kwargs['context']
                self.assertTrue(ctx.check_hostname)
                self.assertEqual(ctx.verify_mode, ssl.CERT_REQUIRED)
                self.assertFalse(ctx.keylog_filename)

    def test_fixed_low_requests_audio_and_verdict(self):
        with self.offline(self.stream(1.0), self.stream(0.98)) as connection:
            result = codex_probe.run(lambda: True)
            self.assertEqual(result['overall'], 'degraded')
            self.assertEqual((result['text_top_p'], result['audio_top_p']), (1.0, 0.98))
            self.assertEqual(set(result), set(SUCCESS))
            calls = connection.request.call_args_list
            self.assertEqual(len(calls), 2)
            for call in calls:
                self.assertEqual(call.args, ('POST', '/backend-api/codex/responses'))
                self.assertEqual(call.kwargs['headers']['Authorization'], 'Bearer fixture-bearer')
                self.assertNotIn(b'fixture-', call.kwargs['body'])
                data = json.loads(call.kwargs['body'])
                self.assertEqual((data['model'], data['reasoning']['effort']), ('gpt-6.3-astra', 'low'))
            audio = data['input'][0]['content'][1]['audio_url']
            self.assertTrue(audio.startswith('data:audio/wav;base64,'))
            self.assertEqual(len(base64.b64decode(audio.split(',', 1)[1])), 16044)

    def test_block_redirects_echo_and_disable_between_requests(self):
        with self.offline((302, b'')), self.assertRaises(codex_probe.RedirectBlocked):
            codex_probe.run(lambda: True)
        with self.offline((200, self.stream(1.0)[1].replace(b'example', b'fixture-bearer'))), self.assertRaises(codex_probe.SafetyStop):
            codex_probe.run(lambda: True)
        with self.offline(self.stream(1.0)), self.assertRaises(codex_probe.SafetyStop):
            codex_probe.run(Mock(side_effect=[True, True, False]))

    def test_no_raw_error_in_results_or_output(self):
        output = io.StringIO()
        with (self.offline(self.stream(1.0), (403, b'input_audio private-detail fixture-bearer')),
              patch('sys.stdout', output), patch('sys.stderr', output)):
            result = codex_probe.run(lambda: True)
        self.assertEqual(result['overall'], 'error')
        self.assertEqual((result['text_top_p'], result['audio_top_p']), (1.0, None))
        self.assertEqual(output.getvalue(), '')
        self.assertNotIn('private-detail', str(result))
        self.assertNotIn('fixture-bearer', str(result))

    def test_abnormal_calls_never_count_as_top_p_deviation_or_normal(self):
        stream = self.stream(1.0)[1]
        missing = (200, stream.replace(b'"top_p"', b'"unused"'))
        partial = (200, stream.split(b'data: {"type": "response.completed"')[0])
        no_reply = (200, stream.replace(b'example', b''))
        image = (200, b'data: {"type":"response.image_generation_call.completed"}\n\n' + stream)
        failed = (200, stream + b'data: {"type":"response.failed"}\n\n')
        for bad in ((400, b'input_audio'), (500, b''), missing, partial, no_reply, image, failed):
            for pair in ((bad, self.stream(1.0)), (self.stream(0.98), bad)):
                with self.subTest(status=bad[0], text_failed=pair[0] is bad), self.offline(*pair):
                    self.assertEqual(codex_probe.run(lambda: True)['overall'], 'error')

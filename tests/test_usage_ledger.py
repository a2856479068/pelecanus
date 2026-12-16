from contextlib import closing
"""Exercise real ephemeral subprocess output without using a Codex account."""
import json
from pathlib import Path
import sqlite3
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'app'))
import codex_runner as runner
from server import perform_test

ACCOUNT = {'logged_in':True, 'checked_at':1234, 'identity_source':'manual_sync', 'account_fingerprint':'acct-aaaaaaaaaaaa', 'plan_type':'plus'}
USAGE = {'input_tokens':10000,'cached_input_tokens':8000,'output_tokens':1000}


class LedgerTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.path = self.root/'codex-usage.sqlite3'
        self.script = self.root/'fake.py'
        self.script.write_text('''import json, sys, time
from pathlib import Path
args=sys.argv[1:]
assert '--ephemeral' in args
assert not (Path.cwd()/'old.txt').exists()
(Path.cwd()/'old.txt').touch()
mode=sys.stdin.read()
print(json.dumps({'type':'thread.started','thread_id':mode}),flush=True)
if mode=='max':
 assert args[args.index('--model')+1]=='gpt-6.1-sol'
 assert 'model_reasoning_effort="max"' in args
if mode=='timeout': time.sleep(10)
if mode=='unsupported':
 print(json.dumps({'type':'turn.failed','error':{'message':'reasoning effort not supported'}}),flush=True)
 sys.exit(1)
if mode=='failure': sys.exit(1)
event={'type':'turn.completed','usage':{'input_tokens':10000,'cached_input_tokens':8000,'output_tokens':1000}}
print(json.dumps(event),flush=True)
print(json.dumps(event),flush=True)
Path(args[args.index('--output-last-message')+1]).write_text('<svg/>')
''',encoding='utf-8')
        self.config = dict(model='gpt-6-astra',effort='ultra',timeout_seconds=3,
                           _codex_account_fingerprint=ACCOUNT['account_fingerprint'], _codex_account=dict(ACCOUNT),
                           _usage_run_id=5,_usage_run_started=100,_usage_ledger_path=str(self.path))
        for name,value in [('codex_command',[sys.executable,str(self.script)])]:
            patcher=patch.object(runner,name,return_value=value)
            patcher.start(); self.addCleanup(patcher.stop)

    def rows(self):
        with closing(sqlite3.connect(self.path)) as db, db:
            db.row_factory=sqlite3.Row
            return [dict(row) for row in db.execute('SELECT * FROM attempts ORDER BY started')]

    def test_success_records_cache_and_identity_once_without_transcripts(self):
        output,usage,_ = runner.call_codex(self.config,'success')
        rows=self.rows()
        self.assertEqual(output,'<svg/>')
        self.assertEqual(usage,USAGE)
        self.assertEqual(len(rows),1)
        self.assertEqual(json.loads(rows[0]['usage']),USAGE)
        self.assertEqual((rows[0]['model'],rows[0]['effort'],rows[0]['identity_verified']),('gpt-6-astra','ultra',0))
        self.assertEqual(rows[0]['identity_source'],'manual_sync')
        self.assertEqual(rows[0]['account_synced_at'],1234)
        self.assertEqual(rows[0]['thread_id'],'success')
        self.assertNotIn('<svg',json.dumps(rows))
        self.assertNotIn('prompt',rows[0])

    def test_startup_sync_keeps_its_source_without_claiming_per_request_verification(self):
        config = dict(self.config, _codex_account=dict(ACCOUNT, identity_source='auto_sync'))
        runner.call_codex(config, 'success')
        row = self.rows()[0]
        self.assertEqual(row['identity_source'], 'auto_sync')
        self.assertEqual(row['identity_verified'], 0)
        self.assertEqual(row['account_synced_at'], 1234)

    def test_retry_has_separate_attempt_and_failure_is_unknown_not_zero(self):
        with self.assertRaises(ValueError): runner.call_codex(self.config,'failure')
        runner.call_codex(self.config,'success')
        rows=self.rows()
        self.assertEqual([r['state'] for r in rows],['unknown','completed'])
        self.assertNotEqual(rows[0]['id'],rows[1]['id'])
        self.assertEqual(json.loads(rows[0]['usage']),{})

    def test_timeout_preserves_gap_after_temp_files_are_removed(self):
        config=dict(self.config,model='gpt-6.1-sol',effort='max',timeout_seconds=.2)
        with self.assertRaisesRegex(ValueError,r'Codex 生成超时：gpt-6\.1-sol / max.*0\.2 秒'):
            runner.call_codex(config,'timeout')
        row=self.rows()[0]
        self.assertEqual(row['state'],'unknown')
        self.assertEqual(row['identity_verified'],0)
        self.assertIsNotNone(row['finished'])

    def test_max_effort_is_sent_unchanged_and_timeout_is_not_model_rejection(self):
        config=dict(self.config,model='gpt-6.1-sol',effort='max',timeout_seconds=.2)
        output,_,_=runner.call_codex(dict(config,timeout_seconds=3),'max')
        self.assertEqual(output,'<svg/>')
        result=perform_test(config,'timeout',runner.call_codex)
        self.assertEqual(result['status'],'error')
        self.assertFalse(result['account_failure'])
        self.assertIn('0.2 秒',result['error'])
        self.assertNotIn('不支持',result['error'])
        with self.assertRaisesRegex(ValueError,'不支持当前模型或思考强度'):
            runner.call_codex(dict(config,timeout_seconds=3),'unsupported')
        self.assertEqual([r['state'] for r in self.rows()],['completed','unknown','unknown'])

    def test_generation_and_completion_never_query_account_or_models(self):
        with patch.object(runner,'login_status',side_effect=AssertionError('account query')), \
             patch.object(runner,'verify_account',side_effect=AssertionError('verification')), \
             patch.object(runner,'available_models',side_effect=AssertionError('model query')):
            runner.call_codex(self.config,'success')
            with self.assertRaises(ValueError): runner.call_codex(self.config,'failure')
        self.assertTrue(all(row['identity_verified']==0 for row in self.rows()))
        self.assertTrue(all(row['account_id']==ACCOUNT['account_fingerprint'] for row in self.rows()))

    def test_gallery_usage_keeps_cache_tokens_and_request_status(self):
        result=perform_test(self.config,'success',runner.call_codex)
        self.assertEqual(result['status'],'success')
        self.assertEqual(result['usage'],USAGE)


if __name__=='__main__': unittest.main()

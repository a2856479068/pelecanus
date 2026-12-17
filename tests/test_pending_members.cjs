const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {once} = require('node:events');
const {createInterface} = require('node:readline');
const path = require('node:path');

const fixture = `
import json, tempfile, threading, sys, time
from server import Handler, Monitor, ThreadingHTTPServer
release = threading.Event()
def generate(config, prompt):
    release.wait(60)
    return '<svg/>', {}, config['model']
with tempfile.TemporaryDirectory() as folder, ThreadingHTTPServer(('127.0.0.1', 0), Handler) as http:
    http.personal_mode = True
    m = http.monitor = Monitor(folder, model_call=generate)
    models = ['gpt-6.3-astra', 'gpt-6.2-astra', 'gpt-6.2-sol']
    m.save_group(dict(name='骑行组', interval_seconds=150,
         pairs=[dict(model=name,effort='ultra') for name in models[:2]]), 1)
    with m.db() as db:
        account = dict(installed=True,logged_in=True,account_fingerprint='acct-aaaaaaaaaaaa',
                       account_label='模拟账号',identity_source='auto_sync',checked_at=time.time())
        catalog = [dict(model=name,name=name,efforts=['high','ultra']) for name in models]
        db.execute("UPDATE codex_sync SET account=?,models=?", (json.dumps(account),json.dumps(catalog)))
    m.start_testing()
    first = m.schedule_once()
    threading.Thread(target=http.serve_forever, args=(.03,), daemon=True).start()
    print(http.server_port, flush=True)
    try:
        for command in sys.stdin:
            if command.strip() != 'advance': continue
            release.set()
            until = time.monotonic() + 4
            while m.run_cancellations and time.monotonic() < until:
                time.sleep(.01)
            release.clear()
            m.schedule_once(m.settings()['next_run'] + 1)
    finally:
        release.set()
        http.shutdown()
        m.shutdown()
`;

(async () => {
  const server = spawn(process.env.PYTHON || 'python', ['-B','-c',fixture], {
    cwd:path.resolve(__dirname, '../app'), windowsHide:true, stdio:['pipe','pipe','inherit']
  });
  const exited = once(server, 'exit');
  let browser;
  try {
    const lines = createInterface({input:server.stdout});
    const [port] = await Promise.race([once(lines,'line'), exited.then(()=>{throw Error('Fixture stopped early');})]);
    assert.match(port,/^\d+$/);
    const base = 'http://127.0.0.1:' + port;
    browser = await chromium.launch({headless:true,executablePath:process.env.PELICAN_TEST_BROWSER || undefined});
    const errors = [], changes = [];
    async function open(width, height) {
      const page = await browser.newPage({viewport:{width,height},isMobile:width<600,hasTouch:width<600});
      page.setDefaultTimeout(6000);
      page.on('pageerror', e => errors.push(e.message));
      page.on('console', message => { if (message.type()==='error') errors.push(message.text()); });
      page.on('response', response => {
        if (response.status() >= 400) errors.push(response.url());
        if (response.request().method()==='POST') changes.push(new URL(response.url()).pathname);
      });
      await page.goto(base);
      await page.click('#settings-toggle');
      await page.locator('.pair-current .pair-state').filter({hasText:'生成中'}).waitFor();
      await page.waitForFunction(()=>document.querySelectorAll('[data-group-model] option').length >= 8);
      return page;
    }
    const page = await open(1440,900), mobile = await open(390,844);
    const second = p => p.locator('.group-pair-row').nth(1);
    for (const p of [page,mobile]) {
      for (const field of ['#loop-group-name','#loop-group-interval','#loop-group-enabled',
        '#gallery-current-group','[data-toggle-group]','[data-delete-group]',
        '.pair-current [data-group-model]','.pair-current [data-group-effort]',
        '.pair-current [data-group-repeat]','.pair-current [data-remove-pair]']) {
        assert.ok(await p.locator(field).isDisabled(), field);
      }
      assert.equal(await second(p).locator('.pair-state').innerText(),'待执行');
      assert.ok(await second(p).locator('[data-group-model]').isEnabled());
      assert.ok(await p.locator('#save-loop-group').isDisabled());
      assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    }
    await second(mobile).locator('[data-group-repeat]').fill('7');
    await second(page).locator('[data-group-model]').selectOption('gpt-6.2-sol');
    await second(page).locator('[data-group-effort]').selectOption('high');
    await second(page).locator('[data-group-repeat]').fill('3');
    await page.click('#add-group-pair');
    await page.locator('[data-group-model]').last().selectOption('gpt-6.3-astra');
    await page.locator('[data-group-effort]').last().selectOption('ultra');
    assert.ok(await page.locator('#save-loop-group').isDisabled());
    await page.locator('[data-remove-pair]').last().click();
    assert.equal(await page.innerText('#save-loop-group'),'保存待执行项');
    await page.click('#save-loop-group');
    await page.locator('#group-result').filter({hasText:'待执行项已保存'}).waitFor();
    await mobile.locator('#reload-group').waitFor();
    assert.equal(await second(mobile).locator('[data-group-repeat]').inputValue(),'7');
    assert.ok(await mobile.locator('#save-loop-group').isDisabled());
    mobile.once('dialog', d=>d.accept());
    await mobile.click('#reload-group');
    assert.equal(await second(mobile).locator('[data-group-repeat]').inputValue(),'3');
    const snapshot = async () => (await page.request.get(base + '/api/state')).json();
    const active = await snapshot();
    assert.deepEqual(active.queued_nodes,['gpt-6.2-sol · high ×3']);
    assert.equal(active.running,1);
    assert.equal(active.settings.enabled,true);
    assert.equal(active.timeline[0].model,'gpt-6.3-astra');
    assert.equal(active.settings.interval_seconds,150);
    if (process.env.PELICAN_TEST_OUTPUT) {
      for (const [p,file] of [[page,'pending-desktop'],[mobile,'pending-phone']]) {
        await p.locator('#gallery-testing-controls').screenshot({path:path.join(process.env.PELICAN_TEST_OUTPUT,file+'.png')});
      }
    }
    await second(mobile).locator('[data-group-repeat]').fill('2');
    await mobile.click('#save-loop-group');
    await mobile.locator('#group-result').filter({hasText:'已保存'}).waitFor();
    await page.waitForFunction(()=>document.querySelectorAll('[data-group-repeat]')[1].value==='2');
    await second(page).locator('[data-group-repeat]').fill('4');
    server.stdin.write('advance\n');
    await page.locator('#group-selection-summary').filter({hasText:'编辑时任务已开始'}).waitFor();
    assert.equal(await second(page).locator('.pair-state').innerText(),'草稿');
    assert.equal(await second(page).locator('[data-group-repeat]').inputValue(),'4');
    await second(mobile).locator('.pair-state').filter({hasText:'生成中'}).waitFor();
    assert.equal(await second(mobile).locator('[data-group-repeat]').inputValue(),'2');
    assert.ok(await page.locator('#save-loop-group').isDisabled());
    assert.ok(await second(page).locator('[data-group-repeat]').isDisabled());
    const next = await snapshot();
    assert.equal(next.running,2);
    assert.equal(next.timeline[0].model,'gpt-6.2-sol');
    assert.equal(next.timeline[0].effort,'high');
    assert.equal(next.timeline[1].status,'success');
    assert.equal(next.queued_runs,1);
    assert.deepEqual(changes.filter(p=>!p.includes('/page/')),['/api/admin/groups/1','/api/admin/groups/1']);
    assert.deepEqual(errors,[]);
    console.log('PASS live group edits in desktop/mobile, stale draft protection and actual next dispatch');
  } finally {
    await browser?.close();
    server.stdin.end();
    const [code] = await exited;
    assert.equal(code,0);
  }
})().catch(error=>{console.error(error); process.exitCode=1;});

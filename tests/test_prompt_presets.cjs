const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const path = require('node:path');
const {once} = require('node:events');
const {createInterface} = require('node:readline');

const fixture = `
import tempfile, threading, sys
from server import Handler, Monitor, ThreadingHTTPServer
def fake(config, prompt):
    return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 10 10"><circle r="3"/></svg>', {}, 'fixture'
with tempfile.TemporaryDirectory() as folder, ThreadingHTTPServer(('127.0.0.1', 0), Handler) as http:
    http.personal_mode = True
    http.monitor = Monitor(folder, model_call=fake)
    http.monitor.save(dict(protocol='chat', api_key='fixture', base_url='https://example.org/v1', model='demo'))
    threading.Thread(target=http.serve_forever, args=(.03,), daemon=True).start()
    print(http.server_port, flush=True)
    sys.stdin.read()
    http.shutdown()
    http.monitor.shutdown()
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
    const origin = 'http://127.0.0.1:' + port;
    browser = await chromium.launch({headless:true,executablePath:process.env.PELICAN_TEST_BROWSER || undefined});
    const context = await browser.newContext({viewport:{width:1440,height:1000}});
    const errors = [], settings = [];
    context.on('request', req => {
      const url = new URL(req.url());
      if (url.origin !== origin) errors.push('Unexpected external request');
      if (url.pathname === '/api/admin/settings' && req.method() === 'POST') settings.push(req.postDataJSON());
    });
    const a = await context.newPage(), b = await context.newPage();
    const q = id => a.locator('#' + id);
    const showEditor = async page => {
      page.setDefaultTimeout(7000);
      page.on('pageerror', err => errors.push(err.message));
      await page.goto(origin);
      await page.click('#settings-toggle');
      await page.click('#prompt-options');
      await page.waitForSelector('#prompt-list button');
    };
    await showEditor(a);
    await showEditor(b);
    const original = await q('task-prompt-editor').inputValue();
    assert.ok(original);
    assert.equal(await q('prompt-name').isEditable(), false);
    await b.click('#request-options');
    await b.fill('#timeout','123');
    await q('new-prompt').click();
    const title = '骑行 <样例> & ' + '长'.repeat(44);
    const body = '  海岸骑行🚲\n保留空格  ';
    await q('prompt-name').fill(title);
    await q('task-prompt-editor').fill(body);
    assert.equal(await q('prompt-length').innerText(),Array.from(body).length + ' / 4000');
    await q('admin-save').click();
    await q('save-message').filter({hasText:'已保存'}).waitFor();
    await q('select-prompt').click();
    await b.waitForFunction(() => document.querySelector('#gallery-current-prompt').value === '2');
    await b.click('#save-parameters');
    await b.locator('#parameter-message').filter({hasText:'已保存'}).waitFor();
    assert.equal(settings.length,1);
    assert.equal(settings[0].timeout_seconds,123);
    assert.equal('task_prompt' in settings[0],false);
    assert.equal((await (await context.request.get(origin+'/api/state')).json()).task_prompt,body);

    for (const width of [320,390,600,601,901,940,941,990,991,1440]) {
      await a.setViewportSize({width,height:900});
      const overflow = await a.evaluate(() => {
        const selectors = ['html','.runbar','#admin-form','.prompt-tools','#prompt-list'];
        return selectors.filter(selector => [...document.querySelectorAll(selector)].some(el => el.scrollWidth > el.clientWidth + 1));
      });
      assert.deepEqual(overflow,[], 'horizontal overflow at ' + width + ': ' + overflow);
      if (process.env.PELICAN_TEST_OUTPUT && [390,1440].includes(width))
        await q('settings-panel').screenshot({path:path.join(process.env.PELICAN_TEST_OUTPUT, 'presets-' + width + '.png')});
    }
    await a.mouse.click(18,160);
    await q('settings-panel').waitFor({state:'hidden'});
    await q('gallery-once').click();
    await q('group-filter').selectOption('prompt');
    await a.locator('.gallery-group-title').filter({hasText:title}).waitFor();
    await a.locator('.run-card .badge.success').waitFor();
    await a.click('#gallery [data-run]');
    await a.locator('#detail-dialog[open] .detail-meta').filter({hasText:title}).waitFor();
    assert.equal(await a.locator('#detail-body details').filter({hasText:'本轮实际提示词'}).locator('pre').textContent(),body);
    await a.keyboard.press('Escape');
    await q('settings-toggle').click();
    await b.click('#prompt-options');
    await q('task-prompt-editor').fill('未保存的草稿');
    await b.locator('#prompt-list button').filter({hasText:title}).click();
    await b.fill('#task-prompt-editor','其他页面保存');
    await b.click('#admin-save');
    await q('save-message').filter({hasText:'草稿已保留'}).waitFor();
    assert.equal(await q('task-prompt-editor').inputValue(),'未保存的草稿');
    assert.ok(await q('admin-save').isDisabled());
    await q('copy-prompt').click();
    await q('prompt-name').fill('我的副本');
    await q('admin-save').click();
    await q('save-message').filter({hasText:'已保存'}).waitFor();
    assert.equal(await q('task-prompt-editor').inputValue(),'未保存的草稿');
    await q('close-settings').click();
    await q('gallery-current-prompt').selectOption('1');
    await q('settings-toggle').click();
    await a.waitForFunction(() => document.querySelector('#prompt-name').readOnly);
    await q('task-prompt-editor').fill('修改内置正文');
    await q('admin-save').click();
    await q('save-message').filter({hasText:'已保存'}).waitFor();
    a.once('dialog', d => d.accept());
    await q('reset-prompt').click();
    await q('save-message').filter({hasText:'已恢复默认'}).waitFor();
    assert.equal(await q('task-prompt-editor').inputValue(),original);
    await a.locator('#prompt-list button').filter({hasText:title}).click();
    a.once('dialog', d => d.accept());
    await q('delete-prompt').click();
    await q('save-message').filter({hasText:'已删除'}).waitFor();
    await q('close-settings').click();
    await q('show-history').click();
    await a.locator('#admin-run-history tr td.record-source').filter({hasText:title}).waitFor();
    await a.click('[aria-controls="history-extra"]');
    const filtered = a.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === '/api/admin/runs' && url.searchParams.get('prompt') === title;
    });
    await q('history-prompt').selectOption(title);
    assert.equal((await (await filtered).json()).total,1);
    await a.click('[aria-controls="history-extra"]');
    await a.locator('#records-content .filter-chips').filter({hasText:title}).waitFor();
    assert.equal(await a.locator('#admin-run-history tbody tr').count(),1);
    assert.deepEqual(errors,[]);
    console.log('PASS preset lifecycle, two tabs, stale draft, parameter isolation, history and 10 viewport widths');
  } finally {
    await browser?.close();
    server.stdin.end();
    await exited;
  }
})().catch(error => {console.error(error); process.exitCode=1;});

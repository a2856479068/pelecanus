// Offline, controllable API fixture. No real account, model or persistent data.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '../app/web');
const origin = 'http://workspace.test';
const makeRun = id => ({
  id, model:'demo-' + id, protocol:'codex', effort:'low', source:'manual',
  started:1800000000 + id, finished:1800000010 + id, favorite:false,
  has_html:id !== 3, has_svg:id !== 3, status:id === 3 ? 'error' : 'success',
  error:id === 3 ? '示例超时' : '', account_label:'示例账号', prompt_name:'示例预设',
  group_name:'示例循环组', filename:'demo.svg', output:'<html>sample</html>'
});

(async () => {
  const browser = await chromium.launch({headless:true, executablePath:process.env.PELICAN_TEST_BROWSER || undefined});
  const context = await browser.newContext({isMobile:true, hasTouch:true, viewport:{width:390,height:844}});
  const page = await context.newPage();
  const q = selector => page.locator(selector);
  page.setDefaultTimeout(6500);
  const errors = [], posts = [], guestReads = [], pending = [];
  let rows = [makeRun(5),makeRun(4),makeRun(3)], version = 1, historyFailures = 0;
  let holdDetail = false, holdSearch = false;
  let offset = 0, enabled = false, offline = false;
  const slow = () => new Promise(resolve => pending.push(resolve));
  const notify = () => page.evaluate(() => PelicanLive.invalidate(false));
  page.on('pageerror', error => errors.push(error.message));
  await context.route('**/*', async route => {
    const req = route.request();
    const {origin:host, pathname:key, searchParams:params} = new URL(req.url());
    if (host !== origin) { errors.push('Unexpected external request'); return route.abort(); }
    const send = (data, status=200) => route.fulfill({status, json:data}).catch(() => {});
    if (!key.startsWith('/api/')) {
      const file = key === '/' ? 'index.html' : path.basename(key);
      const mime = {'.js':'text/javascript','.html':'text/html','.css':'text/css','.svg':'image/svg+xml'};
      return route.fulfill({contentType:mime[path.extname(file)],body:fs.readFileSync(path.join(root,file))});
    }
    if (req.method() === 'POST') posts.push(key);
    if (key === '/api/state' && offline) return send({error:'状态暂不可用'},503);
    if (key === '/api/admin/testing/stop') {
      enabled = false;
      return send({enabled});
    }
    if (key === '/api/state') return send({
      server_time:1800000100+version+offset, timeline_tag:'v'+version, timeline:rows,
      authenticated:true, personal_mode:true, settings:{guest_enabled:true, interval_seconds:30,enabled},
      stats:{total:3,success:2,errors:1,completed:3,rate:66.7}, groups:[], queued_nodes:[]
    });
    if (key === '/api/admin/codex/account') return send({logged_in:false,error_code:'not_synced'});
    if (key === '/api/runs' || key === '/api/admin/runs') {
      const term = params.get('search');
      const status = params.get('status');
      if (term === 'slow' && holdSearch) await slow();
      if (term === 'missing' && historyFailures) {
        historyFailures--;
        return send({error:'模拟暂时中断'},503);
      }
      const items = term === 'missing' ? [] : rows.filter(row => status === 'all' || row.status === status);
      return send({items,page:1,pages:1,total:items.length,groups:[],models:[],accounts:[]});
    }
    const item = key.match(/^\/api\/runs\/(\d+)$/);
    if (item) {
      const id = Number(item[1]);
      if (holdDetail && id === 4) await slow();
      return send(rows.find(r => r.id === id));
    }
    if (key.endsWith('/html')) return route.fulfill({contentType:'text/html',body:'<p>fixture</p>'});
    if (key === '/api/admin/runs/5/favorite') {
      const row = rows.find(r => r.id === 5);
      row.favorite = req.postDataJSON().favorite;
      version++;
      return send({favorite:row.favorite});
    }
    if (key.startsWith('/api/guest/results')) {
      guestReads.push(key);
      const job = {id:'abc',model:'guest',started:1800000001,finished:1800000011,status:'success',has_html:true};
      if (key.endsWith('/abc')) return send({...job,output:'访客样例输出'});
      assert.equal(params.get('summary'),'1');
      return send([job]);
    }
    errors.push(key);
    return send({},404);
  });

  try {
    await page.goto(origin, {waitUntil:'domcontentloaded'});
    await q('#gallery [data-favorite-run="5"]').waitFor();
    assert.equal(guestReads.length, 0);
    const menu = q('.run-card').first().locator('.dropdown summary').first();
    await menu.focus();
    await menu.press('Enter');
    const firstFrame = await q('[data-run="5"] iframe').elementHandle();
    rows[1].favorite = true;
    version++;
    await notify();
    await q('#gallery [data-favorite-run="4"][aria-pressed=true]').waitFor();
    assert.ok(await menu.evaluate(e => e.parentElement.open && document.activeElement === e));
    assert.ok(await firstFrame.evaluate(e => e.isConnected));
    await page.keyboard.press('Escape');
    console.log('PASS unchanged cards retain keyboard focus, menus and previews');

    await q('[data-run="5"]').click();
    await q('#detail-body iframe').waitFor();
    const detail = await q('#detail-body iframe').elementHandle();
    await q('#detail-body details summary').first().click();
    await q('#detail-body [data-favorite-run]').click();
    await q('#detail-body [data-favorite-run][aria-pressed=true]').waitFor();
    assert.ok(await detail.evaluate(e => e.isConnected));
    assert.equal(await q('#detail-body details[open]').count(),1);
    assert.equal(await q('#delete-detail').isDisabled(),true);
    rows.unshift(makeRun(6));
    version++;
    await notify();
    await q('[data-run="6"]').waitFor();
    holdDetail = true;
    const waiting = page.waitForRequest(r => r.url().endsWith('/api/runs/4'));
    await page.keyboard.press('ArrowRight');
    await waiting;
    await q('#detail-next').click();
    await q('#detail-body .detail-error').waitFor();
    holdDetail = false;
    pending.shift()();
    assert.match(await q('#detail-title').textContent(), /#3/);
    assert.equal(await q('#detail-position').innerText(),'3 / 3');
    assert.equal(await q('#detail-next').isDisabled(),true);
    await page.keyboard.press('ArrowLeft');
    await q('#detail-body iframe').waitFor();
    assert.match(await q('#detail-title').textContent(), /#4/);
    await page.keyboard.press('Escape');
    await q('#detail-body iframe').waitFor({state:'detached'});
    assert.equal(await page.evaluate(() => document.activeElement.dataset.run),'5');
    console.log('PASS page-local detail order, stale reads, favorites, playback and teardown');

    await q('#show-history').click();
    await q('#history-rows tr').first().waitFor();
    const expand = q('[aria-controls="meta-6"]');
    await q('.record-error summary').click();
    await expand.click();
    await expand.focus();
    rows[2].favorite = false;
    version++;
    await notify();
    await q('#history-rows [data-favorite-run="4"][aria-pressed=false]').waitFor();
    assert.ok(await expand.evaluate(e => e.getAttribute('aria-expanded')==='true' && document.activeElement===e));
    assert.ok(await q('#meta-6').isVisible());
    assert.ok(await q('.record-error').evaluate(e => e.open));
    console.log('PASS live record updates preserve expanded information and failure reasons');

    await q('#history-batch').click();
    await q('[data-select-history="6"]').check();
    holdSearch = true;
    const searching = page.waitForRequest(r => r.url().includes('search=slow'));
    await q('#history-search').fill('slow');
    await searching;
    assert.ok(await q('#admin-run-history').isHidden());
    assert.ok(await q('#history-delete').isDisabled());
    historyFailures = 1;
    await q('#history-search').fill('missing');
    await q('#history-refresh-status').filter({hasText:'自动重试'}).waitFor();
    pending.shift()();
    await q('#history-empty').waitFor();
    assert.equal(await q('#history-rows tr').count(),0);
    assert.ok(await q('#history-refresh-status').isHidden());
    await q('#history-empty button').click();
    await q('[data-history-detail="6"]').waitFor();
    assert.equal(await q('#history-search').inputValue(),'');
    assert.match(await q('#history-selection').innerText(), /已选 0 项/);
    console.log('PASS superseded queries, stale selection guard, recovery without a revision change and reset');

    await q('#guest-open').click();
    await q('#guest-results iframe').waitFor();
    assert.deepEqual(guestReads,['/api/guest/results']);
    await q('#guest-results details summary').click();
    await q('#guest-results pre').filter({hasText:'访客样例输出'}).waitFor();
    await page.keyboard.press('Escape');
    await q('#guest-results iframe').waitFor({state:'detached'});
    assert.deepEqual(guestReads,['/api/guest/results','/api/guest/results/abc']);
    assert.deepEqual(posts,['/api/admin/runs/5/favorite']);
    assert.deepEqual(errors, []);
    console.log('PASS guest results read only on demand, detail loaded once and iframe released on close');

    enabled = true;
    offset = -1800;
    await notify();
    await q('#gallery-stop').waitFor();
    offline = true;
    await notify();
    await q('#connection.offline').waitFor();
    assert.ok(await q('#gallery-once').isDisabled());
    assert.ok(await q('#gallery-stop').isEnabled());
    await q('#gallery-stop').click();
    await q('#operation-message').filter({hasText:'已收到暂停请求'}).waitFor();
    offline = false;
    await notify();
    await q('#gallery-stop').waitFor({state:'hidden'});
    assert.deepEqual(posts,['/api/admin/runs/5/favorite','/api/admin/testing/stop']);
    assert.deepEqual(errors, []);
    console.log('PASS a clock correction cannot freeze the previous state and a failed poll does not disable pause');
  } finally {
    pending.forEach(resolve => resolve());
    await browser.close();
  }
})().catch(error => {console.error(error); process.exitCode = 1;});

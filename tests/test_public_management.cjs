// Real pages, shared local API fixtures; no accounts or generation are touched.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '../app/web');
const gate = () => { let release; const promise = new Promise(resolve => {release=resolve;}); return {promise,release}; };
(async () => {
  const browser = await chromium.launch({headless:true, ...(process.env.PELICAN_TEST_BROWSER ? {executablePath:process.env.PELICAN_TEST_BROWSER} : {})});
  const releases = [], errors = [];
  try {
    const context = await browser.newContext({viewport:{width:1440,height:1000}});
    const config = {protocol:'codex',model:'fixture',effort:'low',has_key:true,schedule_mode:'groups',active_group_id:1,
      active_group_name:'测试循环组',group_ready:true,group_requires_codex:true,group_schedule_version:2,interval_seconds:3,
      task_prompt:'fixture',timeout_seconds:600,retry_count:0,max_output_tokens:16000,enabled:false,guest_enabled:false,next_run:null,pause_reason:''};
    const groups = [{id:1,name:'测试循环组',enabled:true,interval_seconds:3,members:[{model:'fixture',effort:'low',repeat_count:1}]}];
    let identity='', nextIdentity='a', accountReads=0, modelReads=0, accountGate, modelGate, authenticated=true, cleanupCalls=0;
    let modelError=false;
    let probe={ok:0,degraded:0,error:1,pending:1,rate:null}, failedCalls=0;
    const makeRun = (id, changes={}) => ({id,started:Date.now()/1000-10,finished:Date.now()/1000,status:'error',source:'scheduled',model:'fixture',effort:'low',protocol:'codex',has_html:false,has_svg:false,favorite:false,...changes});
    let runs = [makeRun(4,{account_fingerprint:'acct-bbbbbbbbbbbb'}), makeRun(3), makeRun(2,{favorite:true,has_html:true}), makeRun(1,{status:'success',has_html:true})];
    await context.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url());
      assert.equal(url.origin, 'http://pelican.test');
      const reply = (data, status=200) => route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)}).catch(()=>{});
      if (!url.pathname.startsWith('/api/')) {
        const file = ({'/':'index.html','/admin':'admin.html'})[url.pathname] || url.pathname.slice(1);
        assert.ok(!file.includes('..'));
        return route.fulfill({contentType:({'.js':'text/javascript','.html':'text/html','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)],body:fs.readFileSync(path.join(root,file))});
      }
      if (url.pathname==='/api/auth/status') return reply({authenticated,configured:true});
      if (url.pathname==='/api/state') return reply({server_time:Date.now()/1000,authenticated,account_sync_required:!identity,settings:config,groups,
        stats:{total:3,success:1,completed:3,errors:2,rate:33.3,probe},task_prompt:'fixture',timeline:runs,running:null,preparing:false,stopping:false,queued_nodes:[]});
      if (url.pathname==='/api/admin/settings') return reply(config);
      if (url.pathname==='/api/admin/groups') return reply(groups);
      if (url.pathname==='/api/admin/nodes' || url.pathname==='/api/guest/results') return reply([]);
      if (url.pathname==='/api/runs') return reply({items:runs,page:1,pages:1,total:runs.length,accounts:[{value:'acct-aaaaaaaaaaaa',label:'账号 A',count:3}]});
      if (url.pathname==='/api/admin/runs') return reply({items:runs,page:1,pages:1,total:runs.length,accounts:[],groups:[],models:[]});
      if (/\/api\/runs\/\d+\/html/.test(url.pathname)) return route.fulfill({contentType:'text/html',body:'<!doctype html><html><body>HTML 动画预览</body></html>'});
      if (url.pathname==='/api/admin/codex/sync' || url.pathname==='/api/admin/codex/account') {
        if (req.method()==='POST') { accountReads++; if (accountGate) await accountGate.promise; identity=nextIdentity; }
        return reply(identity ? {installed:true,logged_in:true,account_fingerprint:'acct-'+identity.repeat(12),account_label:'账号 '+identity,checked_at:Date.now()/1000}
          : {logged_in:false,message:'尚未同步账号',error_code:'not_synced'});
      }
      if (url.pathname==='/api/admin/codex/models') {
        if (req.method()==='POST') { modelReads++; if (modelGate) await modelGate.promise; if(modelError) return reply({error:'模型读取失败'},400); }
        return reply({account_fingerprint:'acct-'+identity.repeat(12),models:[{model:'fixture',name:'Fixture',efforts:['low']}],combinations:[{model:'fixture',effort:'low'}]});
      }
      if (url.pathname==='/api/admin/runs/cleanup-failed') {
        const ids=runs.filter(r=>r.status==='error' && !r.favorite).map(r=>r.id);
        if (req.method()==='GET') return reply({count:ids.length,favorites:0,snapshot:'failures'});
        assert.equal(req.method(),'POST');
        assert.deepEqual(req.postDataJSON(),{expected:1,snapshot:'failures'});
        if (++failedCalls===1) return reply({error:'数量变化，请重新确认'},400);
        runs=runs.filter(r=>!ids.includes(r.id));
        return reply({deleted:ids.length,ids});
      }
      if (url.pathname==='/api/admin/runs/cleanup') {
        if (req.method()==='GET') return reply({count:2,favorites:1,snapshot:'empty'});
        cleanupCalls++;
        assert.equal(req.method(),'POST');
        assert.deepEqual(req.postDataJSON(), {expected:2,snapshot:'empty'});
        runs=runs.filter(run=>![3,4].includes(run.id));
        return reply({deleted:2,ids:[3,4]});
      }
      errors.push('Unexpected API '+url.pathname); return reply({},404);
    });
    const page = await context.newPage(), admin = await context.newPage();
    for (const tab of [page,admin]) { tab.setDefaultTimeout(8000); tab.on('pageerror', e=>errors.push(e.message)); }
    await admin.goto('http://pelican.test/admin');
    await admin.waitForFunction(()=>document.querySelector('#gallery-account-status').textContent.includes('尚未同步'));
    await page.goto('http://pelican.test/');
    await page.waitForFunction(()=>!document.querySelector('#gallery-sync-account').disabled);
    assert.equal(await page.locator('#gallery-start').isDisabled(),true);
    assert.deepEqual([accountReads,modelReads],[0,0]);
    modelGate=gate(); releases.push(modelGate);
    await page.locator('#gallery-sync-account').click();
    await page.waitForFunction(()=>document.querySelector('#gallery-account-status').textContent.includes('账号 a'));
    assert.equal(await page.locator('#gallery-start').isDisabled(),true,'no start halfway through sync');
    modelGate.release(); modelGate=null;
    const ready=()=>page.waitForFunction(()=>document.querySelector('#gallery-account-status').textContent.includes('1 个模型') && !document.querySelector('#gallery-start').disabled);
    await ready();
    await admin.waitForFunction(()=>document.querySelector('#gallery-account-status').textContent.includes('账号 a'));
    assert.equal(config.enabled,false);
    assert.deepEqual([accountReads,modelReads],[1,1],'admin uses stored metadata after public sync');
    await page.waitForTimeout(2300);
    await page.evaluate(()=>{dispatchEvent(new Event('focus'));document.dispatchEvent(new Event('visibilitychange'));});
    assert.deepEqual([accountReads,modelReads],[1,1],'no account scans on polling/focus');
    accountGate=gate(); releases.push(accountGate);
    await page.locator('#gallery-sync-account').click();
    await page.waitForFunction(()=>document.querySelector('#gallery-account-status').textContent.includes('正在手动'));
    await page.locator('#gallery-sync-account').click();
    await page.waitForFunction(()=>document.querySelector('#gallery-account-status').textContent.includes('已取消'));
    accountGate.release(); accountGate=null;
    await page.waitForTimeout(100);
    assert.equal(modelReads,1,'cancelled account request cannot continue into models');
    nextIdentity='b'; modelError=true;
    await page.locator('#gallery-sync-account').click();
    await page.waitForFunction(()=>document.querySelector('#gallery-account-status').textContent.includes('模型读取失败'));
    modelError=false;
    await page.locator('#gallery-sync-account').click(); await ready();
    await admin.waitForFunction(()=>document.querySelector('#gallery-account-status').textContent.includes('账号 b'));
    const resultsY = () => page.locator('#gallery').evaluate(el=>Math.round(el.getBoundingClientRect().top + scrollY));
    const y = await resultsY();
    await page.locator('[aria-controls="extra-filters"]').click();
    assert.equal(await resultsY(), y, 'desktop filter must not move results');
    await page.keyboard.press('Escape');
    await page.locator('#extra-filters').waitFor({state:'hidden'});
    assert.equal(await page.evaluate(()=>document.activeElement.getAttribute('aria-controls')), 'extra-filters');
    await page.click('[aria-controls="extra-filters"]');
    await page.locator('#account-filter').selectOption('acct-aaaaaaaaaaaa');
    await page.waitForFunction(()=>!document.querySelector('#account-filter').disabled);
    await page.locator('#batch-mode').click();
    await page.locator('[data-select-run="3"]').check();
    await page.locator('details.maintenance summary').click();
    await page.locator('#cleanup-empty-runs').click();
    await page.locator('#confirm-action[open]').waitFor();
    assert.match(await page.innerText('#confirm-description'), /2 条无画面记录，其中 1 条已收藏/);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'confirm-cancel');
    await page.keyboard.press('Escape');
    assert.equal(cleanupCalls,0,'Cancelling cleanup must leave all accounts untouched');
    await page.locator('#cleanup-empty-runs').click();
    await page.locator('#confirm-action[open]').waitFor();
    assert.match(await page.innerText('#confirm-description'), /所有账号/);
    await page.click('#confirm-accept');
    await page.waitForFunction(()=>document.querySelector('#operation-message').textContent.includes('已清理 2 条'));
    assert.equal(await page.locator('[data-select-run="3"]').count(),0);
    assert.equal(await page.locator('[data-select-run="4"]').count(),0);
    assert.match(await page.locator('#gallery').innerText(),/#2/);
    assert.match(await page.locator('#gallery').innerText(),/#1/);
    assert.match(await page.locator('#selected-run-count').innerText(),/已选 0 项/);
    assert.equal(cleanupCalls,1);
    const probeRate=page.locator('#probe-summary-rate');
    assert.equal(await page.isVisible('#monitor-more'),false);
    assert.equal(await probeRate.innerText(),'—');
    assert.equal(await page.locator('#probe-rate-meter').evaluate(el=>el.style.width),'0%');
    probe={ok:2,degraded:1,error:1,pending:0,rate:66.7};
    runs.unshift(makeRun(5));
    await page.evaluate(()=>PelicanLive.invalidate(false));
    await probeRate.filter({hasText:'66.7%'}).waitFor();
    assert.equal(await page.locator('#probe-rate-meter').evaluate(el=>el.style.width),'66.7%');
    for (const width of [1440,960,601,390,320]) {
      await page.setViewportSize({width,height:844});
      const success=await page.locator('#rate').boundingBox(), normal=await probeRate.boundingBox();
      assert.ok(success && normal && success.y===normal.y && normal.x>=success.x+success.width-1,
        'Both rates share a row with details collapsed at '+width);
      assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
    }
    await page.setViewportSize({width:1440,height:1000});
    await page.click('.monitor-toggle');
    await page.locator('#probe-rate').filter({hasText:'66.7%'}).waitFor();
    assert.equal(await probeRate.textContent(),await page.textContent('#probe-rate'));
    assert.deepEqual(await page.locator('#probe-counts dd').allTextContents(),['2','1','1','0']);
    await page.locator('[data-select-run="5"]').check();
    await page.click('#show-history');
    await page.click('#history-batch');
    await page.locator('[data-select-history="5"]').check();
    await page.locator('[data-select-history="1"]').check();
    const clear = page.locator('#cleanup-failed-runs');
    await clear.click();
    await page.locator('#confirm-action[open]').waitFor();
    assert.match(await page.innerText('#confirm-description'), /所有账号、全部日期的 1 条未收藏/);
    assert.equal(await page.evaluate(()=>document.activeElement.id),'confirm-cancel');
    await page.keyboard.press('Escape');
    assert.equal(failedCalls,0);
    await clear.click();
    await page.click('#confirm-accept');
    await page.locator('#cleanup-notice').filter({hasText:'重新确认'}).waitFor();
    assert.equal(await page.locator('[data-select-history="5"]').isChecked(),true);
    await clear.click();
    await page.click('#confirm-accept');
    await page.locator('#cleanup-notice').filter({hasText:'已清理 1 条失败记录'}).waitFor();
    await page.locator('[data-select-history="5"]').waitFor({state:'detached'});
    assert.match(await page.innerText('#history-selection'),/已选 1 项/);
    assert.equal(await page.locator('[data-select-history="1"]').isChecked(),true);
    assert.equal(await page.locator('[data-select-history="2"]').count(),1);
    await page.click('#show-gallery');
    assert.match(await page.innerText('#selected-run-count'),/已选 0 项/);
    assert.equal(await page.textContent('#errors'),'2次');
    assert.equal(await page.innerText('#probe-rate'),'66.7%');
    await page.click('.maintenance [data-cleanup="failed"]');
    await page.locator('#maintenance-notice').filter({hasText:'没有可清理'}).waitFor();
    assert.equal(failedCalls,2);
    assert.equal(cleanupCalls,1);
    const output=path.join(process.env.PELICAN_TEST_OUTPUT || fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pelican-')), 'public-management');fs.mkdirSync(output,{recursive:true});
    await page.screenshot({path:path.join(output,'desktop.png'),fullPage:true});
    await page.setViewportSize({width:390,height:844});
    await page.screenshot({path:path.join(output,'mobile.png'),fullPage:true});
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),'mobile page fits viewport');
    authenticated=false;
    await page.evaluate(()=>PelicanLive.invalidate(false));
    await page.waitForFunction(()=>document.querySelector('#cleanup-empty-runs').hidden);
    assert.equal(await page.locator('#gallery-testing-controls').isVisible(),false);
    assert.equal(await clear.isVisible(),false);
    assert.equal(await page.locator('#probe-stats').isVisible(),false);
    assert.equal(await probeRate.isVisible(),false);
    assert.equal(await probeRate.textContent(),'—');
    assert.equal(await page.locator('#probe-counts').textContent(),'');
    assert.deepEqual(errors,[]);
    console.log('PASS: public sync, cancel/retry, failure, no scanning, admin sync, cross-account cleanup, refresh, auth and mobile layout.');
  } finally { releases.forEach(g=>g.release()); await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});

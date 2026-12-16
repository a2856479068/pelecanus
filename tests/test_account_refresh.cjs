// Requires Playwright. All pages and API responses are local fixtures; no login or generation.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '../app/web');
const gate = () => { let release; const promise = new Promise(resolve => {release=resolve;}); return {promise,release}; };
(async () => {
  const browser = await chromium.launch({headless:true, ...(process.env.PELICAN_TEST_BROWSER ? {executablePath:process.env.PELICAN_TEST_BROWSER} : {})});
  const errors = [];
  const releases = [];
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      const original = window.setTimeout;
      window.setTimeout = (fn, ms, ...args) => original(fn, window.shortenAccountTimeout && (ms===30000 || ms===35000) ? 100 : ms, ...args);
    });
    const groups = [{id:1,name:'Fixture',enabled:true,interval_seconds:300,members:[{model:'fixture',effort:'low'}]}];
    const config = {protocol:'codex',model:'fixture',effort:'low',has_key:true,schedule_mode:'groups',active_group_id:1,active_group_name:'Fixture',group_ready:true,group_requires_codex:true,group_schedule_version:1,interval_seconds:300,task_prompt:'fixture',timeout_seconds:60,retry_count:0,max_output_tokens:1024,enabled:false,guest_enabled:false,next_run:null,pause_reason:'',measure_usd:true};
    const stats = {total:0,success:0,completed:0,errors:0,cancelled:0,running:0,rate:null};
    let identity='a', savedIdentity='a', accountReads=0, modelReads=0, stateReads=0, preparing=false, accountGate, modelGate, generationGate, stops=0, staleAuthOnce=false;
    let legacyRun, queued=0, autoPhase=null, snapshots=0;
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://pelican.test') { errors.push('Unexpected external request'); return route.abort(); }
      if (!url.pathname.startsWith('/api/')) {
        const file = ({'/admin':'admin.html','/':'index.html','/admin/records':'records.html'})[url.pathname] || url.pathname.slice(1);
        assert.ok(!file.includes('..'));
        const mime = {'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml'}[path.extname(file)];
        return route.fulfill({status:200,contentType:mime || 'application/octet-stream',body:fs.readFileSync(path.join(root,file))});
      }
      let data, status=200;
      if (url.pathname === '/api/auth/status') data = {authenticated:true,configured:true};
      else if (url.pathname === '/api/admin/settings') data = config;
      else if (url.pathname === '/api/admin/groups') data = groups;
      else if (url.pathname === '/api/admin/nodes' || url.pathname === '/api/guest/results') data = [];
      else if (url.pathname === '/api/state') { stateReads++; data = {server_time:Date.now()/1000,authenticated:!staleAuthOnce,auto_sync:autoPhase,auto_sync_id:'instance-1',account_sync_required:!savedIdentity || autoPhase==='pending',settings:config,groups,task_prompt:'fixture',timeline:[],stats,running:null,preparing,stopping:false,queued_runs:queued,queued_nodes:queued ? ['A ×2','B ×2'] : []}; staleAuthOnce=false; }
      else if (url.pathname === '/api/admin/codex/account' || url.pathname === '/api/admin/codex/sync') {
        if (url.pathname.endsWith('/sync')) {
          assert.equal(route.request().method(), 'POST');
          accountReads++; autoPhase=null;
          if (accountGate) await accountGate.promise;
          savedIdentity=identity;
        } else assert.equal(route.request().method(), 'GET');
        data = savedIdentity ? {installed:true,logged_in:true,account_fingerprint:'acct-'+savedIdentity.repeat(12),account_label:'Account '+savedIdentity,message:'已读取账号',checked_at:Date.now()/1000}
          : {logged_in:false,installed:null,error_code:'not_synced',message:'尚未同步账号，请点击同步账号与模型'};
        if (autoPhase) {
          snapshots++;
          Object.assign(data,{identity_source:'auto_sync',models:autoPhase==='ready' ? [{model:'fixture',efforts:['low']}] : []});
          if (autoPhase==='failed') Object.assign(data,{error_code:'models_unavailable',message:'模型读取失败，请重新同步'});
        }
      } else if (url.pathname === '/api/admin/codex/models') {
        const manual=route.request().method()==='POST';
        if (manual) modelReads++;
        data = {account_fingerprint:manual ? route.request().postDataJSON().account : url.searchParams.get('account'),models:[{model:'fixture',name:'Fixture',efforts:['low']}],combinations:[{model:'fixture',effort:'low'}]};
        if (manual && modelGate) await modelGate.promise;
      } else if (url.pathname === '/api/runs' || url.pathname === '/api/admin/runs') data = {items:legacyRun ? [legacyRun] : [],page:1,pages:1,total:legacyRun ? 1 : 0,accounts:[],models:[],groups:[],facets:{}};
      else if (url.pathname === '/api/admin/run') { preparing=true; generationGate=gate(); releases.push(generationGate); await generationGate.promise; data={error:'已手动停止生成'}; status=400; }
      else if (url.pathname === '/api/admin/testing/stop') { stops++; preparing=false; generationGate?.release(); data={ok:true}; }
      else { errors.push('Unexpected API '+url.pathname); return route.fulfill({status:404,body:'{}'}); }
      await route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)}).catch(() => {});
    });
    const ready = () => page.waitForFunction(() => document.querySelector('#gallery-sync-account').textContent === '同步账号');
    await page.goto('http://pelican.test/admin');
    await page.waitForFunction(() => document.querySelector('#gallery-account-status').textContent.includes('1 个模型'));
    assert.equal(await page.locator('#measure-usd').count(),0,'retired setting does not create an admin switch');
    assert.equal(accountReads,0,'Opening settings only loads the saved snapshot');
    assert.equal(modelReads,0,'Opening admin does not scan model catalog');
    assert.match(await page.locator('#gallery-account-status').textContent(), /Account a.*手动同步/);
    identity='b'; modelGate=gate(); releases.push(modelGate);
    await page.locator('#gallery-sync-account').click();
    await page.waitForFunction(() => document.querySelector('#gallery-account-status').textContent.includes('Account b') && document.querySelector('#gallery-account-status').textContent.includes('正在同步模型'));
    assert.equal(await page.locator('#gallery-sync-account').isEnabled(),true);
    await page.locator('#gallery-sync-account').click();
    await ready();
    assert.match(await page.locator('#gallery-account-status').textContent(), /Account b.*取消/);
    const oldModelGate = modelGate; modelGate=null; identity='c';
    await page.locator('#gallery-sync-account').click(); await ready();
    oldModelGate.release();
    assert.match(await page.locator('#gallery-account-status').textContent(), /Account c.*1 个模型/);
    const beforeIdle=accountReads;
    await page.waitForTimeout(5500);
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForTimeout(200);
    assert.equal(accountReads,beforeIdle,'Idle and focus must not scan accounts');
    assert.ok(stateReads>5);
    const beforeResync=accountReads;
    staleAuthOnce=true;
    await page.evaluate(()=>PelicanLive.invalidate(false));
    await page.locator('#login-button').waitFor();
    assert.equal(await page.locator('#settings-panel').isHidden(),true);
    assert.equal(await page.locator('#gallery-account-status').textContent(),'');
    await page.locator('#settings-toggle').waitFor();
    assert.equal(accountReads,beforeResync,'Re-entering admin after auth synchronization must not reread the account');
    await page.evaluate(() => {window.shortenAccountTimeout=true;});
    accountGate=gate(); releases.push(accountGate);
    await page.locator('#gallery-sync-account').click();
    await page.waitForFunction(() => document.querySelector('#gallery-account-status').textContent.includes('超时'));
    await ready();
    const oldAccountGate=accountGate; accountGate=null; identity='d';
    await page.locator('#gallery-sync-account').click(); await ready(); oldAccountGate.release();
    assert.match(await page.locator('#gallery-account-status').textContent(), /Account d.*1 个模型/);
    await page.locator('#gallery-once').click();
    await page.waitForFunction(() => document.querySelector('#gallery-test-state').textContent.includes('准备生成'));
    assert.equal(await page.locator('#gallery-stop').isEnabled(),true);
    await page.locator('#gallery-stop').click();
    await page.waitForFunction(() => !document.querySelector('#gallery-once').disabled);
    assert.equal(stops,1);
    await page.goto('http://pelican.test/');
    await page.waitForFunction(() => !document.querySelector('#gallery-once').disabled);
    await page.locator('#gallery-once').click();
    await page.waitForFunction(() => document.querySelector('#gallery-test-state').textContent.includes('准备生成'));
    assert.equal(await page.locator('#gallery-stop').isEnabled(),true);
    await page.locator('#gallery-stop').click();
    await page.waitForFunction(() => !document.querySelector('#gallery-once').disabled);
    assert.equal(stops,2);
    const beforeRecords=accountReads;
    queued=4;
    await page.goto('http://pelican.test/admin/records');
    await page.locator('#records-content').waitFor();
    assert.equal(page.url(),'http://pelican.test/');
    await page.locator('#queue-status').filter({hasText:'排队 4 项'}).waitFor();
    queued=0;
    await page.waitForFunction(() => document.querySelector('#gallery-account-status').textContent.includes('Account d') && !document.querySelector('#history-refresh').disabled);
    assert.equal(accountReads,beforeRecords,'Opening records must not scan the account');
    const previous=accountReads;
    await page.locator('#history-refresh').click();
    await page.waitForFunction(() => !document.querySelector('#history-refresh').disabled);
    assert.equal(accountReads,previous,'Refreshing records must not read the account');
    await page.waitForTimeout(5500);
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await page.waitForTimeout(200);
    assert.equal(accountReads,previous,'Records polling and visibility changes must not read the account');
    identity='e';
    await page.locator('#gallery-sync-account').click();
    await page.waitForFunction(() => document.querySelector('#gallery-account-status').textContent.includes('Account e') && !document.querySelector('#gallery-sync-account').disabled);
    assert.equal(accountReads,previous+1,'Only the explicit account button queries the account');
    legacyRun={id:196,started:Date.now()/1000-300,finished:Date.now()/1000,status:'success',source:'manual',model:'fixture',effort:'low',protocol:'codex',node_name:'fixture',has_html:false,has_svg:false,usd_test:{enabled:true,status:'insufficient',single_usd:.59063,windows:[]}};
    await page.locator('#history-refresh').click();
    await page.waitForFunction(()=>document.querySelector('#admin-run-history').textContent.includes('#196'));
    assert.doesNotMatch(await page.locator('#admin-run-history').innerText(),/美元|0\.5906/);
    await page.setViewportSize({width:390,height:844});
    await page.locator('.record-expand').first().click();
    assert.ok(await page.locator('.mobile-meta').first().isVisible());
    await page.locator('#history-batch').click();
    await page.locator('#history-select-page').check();
    assert.match(await page.locator('#history-selection').innerText(),/已选 1 项/);
    await page.locator('#history-batch').click();
    assert.equal(await page.locator('#history-delete').isDisabled(),true);
    await page.locator('#history-search').fill('fixture');
    await page.getByRole('button',{name:'清除全部'}).click();
    assert.equal(await page.locator('#history-search').inputValue(),'');
    await page.setViewportSize({width:1440,height:900});
    await page.goto('http://pelican.test/');
    await page.waitForFunction(()=>document.querySelector('#gallery').textContent.includes('#196'));
    assert.equal(await page.locator('#gallery-measure-usd').count(),0);
    assert.doesNotMatch(await page.locator('#gallery').innerText(),/美元|0\.5906/);
    const beforeEmpty = [accountReads, modelReads];
    savedIdentity=null;
    await page.evaluate(()=>PelicanLive.invalidate(false));
    await page.waitForFunction(()=>document.querySelector('#gallery-start').disabled && document.querySelector('#gallery-once').disabled);
    assert.match(await page.locator('#gallery-start').getAttribute('title'),/手动同步/);
    await page.goto('http://pelican.test/admin');
    await page.waitForFunction(() => document.querySelector('#gallery-account-status').textContent.includes('尚未同步账号'));
    assert.doesNotMatch(await page.locator('#gallery-account-status').textContent(), /未找到/);
    assert.deepEqual([accountReads, modelReads], beforeEmpty, 'First entry must ask for manual sync instead of reading Codex');
    assert.equal(await page.locator('#gallery-start').isDisabled(),true);
    assert.equal(await page.locator('#gallery-once').isDisabled(),true);
    await page.locator('#gallery-sync-account').click(); await ready();
    assert.match(await page.locator('#gallery-account-status').textContent(), /Account e.*1 个模型/);
    assert.deepEqual([accountReads, modelReads], [beforeEmpty[0]+1, beforeEmpty[1]+1]);
    await page.waitForFunction(()=>!document.querySelector('#gallery-start').disabled);
    assert.equal(config.enabled,false,'syncing the account never starts the schedule');
    const beforeAuto=[accountReads,modelReads];
    autoPhase='pending';
    await page.goto('http://pelican.test/');
    await page.locator('#gallery-account-status').filter({hasText:'正在同步 Codex'}).waitFor();
    assert.equal(await page.locator('#gallery-sync-account').isDisabled(),true);
    assert.equal(await page.locator('#gallery-start').isDisabled(),true);
    await page.locator('#settings-toggle').click();
    await page.locator('#loop-group-name').waitFor();
    assert.equal(snapshots,0);
    autoPhase='ready';
    await page.evaluate(()=>PelicanLive.invalidate(false));
    await page.locator('#gallery-account-status').filter({hasText:/自动同步.*1 个模型/}).waitFor();
    await page.locator('[data-group-model] option[value="fixture"]').waitFor({state:'attached'});
    assert.equal(await page.locator('#gallery-start').isEnabled(),true);
    await page.evaluate(()=>PelicanLive.invalidate(false));
    await page.waitForTimeout(1250);
    assert.equal(snapshots,1,'one cached result per tab, no repeated reads on polling');
    assert.deepEqual([accountReads,modelReads],beforeAuto);
    autoPhase='failed';
    await page.evaluate(()=>PelicanLive.invalidate(false));
    await page.locator('#gallery-account-status').filter({hasText:'模型读取失败'}).waitFor();
    assert.equal(await page.locator('#gallery-sync-account').innerText(),'重试同步');
    assert.deepEqual([accountReads,modelReads],beforeAuto);
    await page.locator('#gallery-sync-account').click();
    await page.locator('#gallery-account-status').filter({hasText:/手动同步.*1 个模型/}).waitFor();
    assert.deepEqual([accountReads,modelReads],[beforeAuto[0]+1,beforeAuto[1]+1]);
    assert.equal(config.enabled,false);
    assert.deepEqual(errors,[]);
    console.log('PASS: startup sync, stored catalog, failure recovery, account shown before models, cancel/retry, late response isolation, timeout recovery, no account polling or auth-resync reads, live sync, preflight stop with open and closed settings, separate records/account refresh.');
  } finally { releases.forEach(item => item.release()); await browser.close(); }
})().catch(error => {console.error(error);process.exitCode=1;});

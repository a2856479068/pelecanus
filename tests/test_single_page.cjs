// One document and one live connection, even when switching between authenticated tools.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const web = path.resolve(__dirname, '../app/web');
const origin = 'http://pelican.test';

(async () => {
  const browser = await chromium.launch({
    headless:true,
    ...(process.env.PELICAN_TEST_BROWSER ? {executablePath:process.env.PELICAN_TEST_BROWSER} : {})
  });
  try {
    const context = await browser.newContext({viewport:{width:390,height:844}, isMobile:true, hasTouch:true});
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const errors = [], writes = [], documents = [], privateReads = [], connections = [];
    let authenticated = false, configured = false, hasFavorite = false, personalMode = false;
    const authCalls = [];
    let releaseRead;
    const gate = new Promise(resolve => { releaseRead = resolve; });
    let delay = false;
    const group = {id:1,name:'测试组',enabled:true,interval_seconds:600,members:[{model:'demo',effort:'low'}]};
    const settings = {protocol:'codex',model:'demo',effort:'low',enabled:false,guest_enabled:false,task_prompt:'样例',
      probe_available:true,probe_enabled:true,
      active_group_id:1,active_group_name:group.name,group_ready:true,group_requires_codex:true,group_schedule_version:2,
      timeout_seconds:60,max_output_tokens:16000,retry_count:0,interval_seconds:600};
    const prompt = {id:1, name:'内置', is_builtin:true, active:true, content:settings.task_prompt, revision:1};
    const started = Date.now()/1000 - 35;
    const run = {id:71,started,finished:started+20,status:'success',protocol:'codex',model:'demo',effort:'low',
      group_id:1,group_name:group.name,source:'manual',has_html:true,has_svg:false};
    page.on('pageerror', err=>errors.push(err.message));
    page.on('console', msg=>{ if (msg.type()==='error') errors.push(msg.text()); });
    await context.route('**/*', async route => {
      const req = route.request(), url = new URL(req.url()), key = url.pathname;
      if (url.origin !== origin) { errors.push('external request'); return route.abort(); }
      if (req.isNavigationRequest() && req.frame() === page.mainFrame()) documents.push(key);
      const send = data => route.fulfill({contentType:'application/json',body:JSON.stringify(data)}).catch(()=>{});
      if (!key.startsWith('/api/')) {
        const file = ({'/':'index.html','/admin':'admin.html','/admin/records':'records.html'})[key] || key.slice(1);
        assert.ok(!file.includes('..'));
        const mime = {'.html':'text/html','.css':'text/css','.js':'text/javascript','.svg':'image/svg+xml'};
        return route.fulfill({contentType:mime[path.extname(file)],body:fs.readFileSync(path.join(web,file))});
      }
      if (req.method()==='POST') writes.push(key);
      if (key.startsWith('/api/auth/')) authCalls.push(key);
      if (key==='/api/auth/status') return send({configured,authenticated,setup_allowed:true});
      if (key==='/api/auth/setup') { configured=true; return send({configured}); }
      if (key==='/api/auth/login') { authenticated=true;return send({ok:true}); }
      if (key==='/api/auth/logout') { authenticated=false; return send({ok:true}); }
      const item = {...run, favorite:hasFavorite, ...(authenticated ? {account_label:'测试身份',
        probe:{overall:'degraded',text_top_p:1,audio_top_p:0.98,summary:'疑似降智：top_p 偏离 1.0 (1.0 / 0.98)'}} : {})};
      if (key==='/api/state') return send({server_time:Date.now()/1000,settings,authenticated,personal_mode:personalMode,account_sync_required:true,
        ...(authenticated ? {active_prompt_id:1,prompts:[{id:1,name:prompt.name,revision:prompt.revision}]} : {}),
        page_presence_required:true,page_presence_transport:'stream',groups:[group],task_prompt:settings.task_prompt,
        stats:{total:1,success:1,errors:0,completed:1,rate:100},timeline:[item],queued_nodes:[]});
      if (key==='/api/runs') return send({items:[item],page:1,pages:1,total:1,...(authenticated?{accounts:[]}:{})});
      if (key==='/api/runs/71') return send(item);
      if (key==='/api/runs/71/html') return route.fulfill({contentType:'text/html',body:'<!doctype html><p>预览</p>'});
      if (!authenticated) errors.push('private request without login: '+key);
      if (key==='/api/admin/page/events') {
        connections.push(url.searchParams.get('page_id'));
        return route.fulfill({contentType:'text/event-stream',body:'retry: 300000\ndata: alive\n\n'});
      }
      if (req.method()==='GET') privateReads.push(key);
      if (key==='/api/admin/codex/account') return send({logged_in:false,error_code:'not_synced'});
      if (key==='/api/admin/prompts') return send([prompt]);
      if (key==='/api/admin/prompts/1') {
        const data=req.postDataJSON();
        assert.equal(data.revision,prompt.revision);
        settings.task_prompt=prompt.content=data.content;
        prompt.revision++;
        return send(prompt);
      }
      if (key==='/api/admin/settings') {
        if (req.method()==='POST') Object.assign(settings,req.postDataJSON());
        return send(settings);
      }
      if (key==='/api/admin/groups') return send([group]);
      if (key==='/api/admin/runs/71/favorite') {
        hasFavorite=req.postDataJSON().favorite; return send({favorite:hasFavorite});
      }
      if (key==='/api/admin/runs') {
        if (delay) await gate;
        return send({items:[item],page:1,pages:1,total:1,groups:[],models:[],accounts:[]});
      }
      errors.push('unexpected endpoint '+key);
      return send({});
    });

    const q=selector=>page.locator(selector).first();
    const tap=selector=>q(selector).tap();
    const wait=selector=>q(selector).waitFor();
    await page.goto(origin+'/');
    await wait('.run-card');
    await wait('#connection.online');
    assert.equal(await page.locator('a[href^="/admin"]').count(),0);
    assert.equal(await q('#settings-toggle').isVisible(),false);
    assert.equal(await q('#show-history').isVisible(),false);
    assert.deepEqual(privateReads,[]);
    assert.equal(await page.evaluate(()=>new Set([...document.querySelectorAll('[id]')].map(el=>el.id)).size===document.querySelectorAll('[id]').length),true);
    await tap('#login-button');
    await wait('#confirm-password');
    await q('#admin-token').fill('sample-login');
    await q('#confirm-password').fill('no-match');
    await tap('#auth-submit');
    assert.match(await q('#auth-error').innerText(),/不一致/);
    assert.deepEqual(writes,[]);
    await q('#confirm-password').fill('sample-login');
    await tap('#auth-submit');
    await wait('#settings-toggle');
    assert.deepEqual(writes,['/api/auth/setup','/api/auth/login']);
    assert.deepEqual(privateReads,[]);
    const anchor = () => page.evaluate(()=>{
      const r=document.querySelector('#workspace').getBoundingClientRect();
      return [r.x, r.y + scrollY];
    });
    const before = await anchor();
    const frame = await q('#gallery iframe').elementHandle();
    await tap('#settings-toggle');
    await wait('#loop-group-name');
    assert.ok(await q('#settings-panel').evaluate(d=>d.matches(':modal')));
    assert.equal(await page.evaluate(()=>document.activeElement.id),'close-settings');
    assert.deepEqual(await anchor(),before);
    await page.keyboard.press('Tab');
    assert.equal(await page.evaluate(()=>document.activeElement.id),'group-options');
    await page.keyboard.press('ArrowRight');
    assert.equal(await q('#prompt-options').getAttribute('aria-selected'),'true');
    await q('#task-prompt-editor').fill('草稿');
    await page.keyboard.press('Escape');
    await q('#settings-panel').waitFor({state:'hidden'});
    assert.equal(await page.evaluate(()=>document.activeElement.id),'settings-toggle');
    assert.deepEqual(await anchor(),before);
    assert.ok(await frame.evaluate(f=>f.isConnected));
    assert.equal(await q('#draft-dot').isVisible(),true);
    await page.waitForFunction(()=>!document.querySelector('#filter').disabled);
    await q('#filter').selectOption('success');
    await page.waitForFunction(()=>!document.querySelector('#filter').disabled);
    const preview=await q('#gallery iframe').elementHandle();
    await tap('#batch-mode');
    await q('[data-select-run="71"]').check();
    await tap('#show-history');
    await wait('tbody tr');
    await tap('#history-batch');
    await q('#history-select-page').check();
    assert.match(await q('#history-selection').innerText(),/已选 1 项/);
    await tap('#history-batch');
    await tap('[data-history-detail="71"]');
    await wait('#detail-dialog[open] iframe');
    assert.match(await q('#detail-body .probe-line').innerText(), /偏离 1\.0/);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(()=>document.activeElement.dataset.historyDetail),'71');
    await q('#history-search').fill('demo');
    await page.waitForFunction(()=>!document.querySelector('#history-refresh').disabled);
    await tap('#show-gallery');
    await wait('.run-card');
    assert.equal(await q('#filter').inputValue(),'success');
    assert.equal(await q('[data-select-run="71"]').isChecked(),true);
    assert.equal(await preview.evaluate(frame=>frame.isConnected),true);
    await tap('#settings-toggle');
    assert.equal(await q('#task-prompt-editor').inputValue(),'草稿');
    await tap('#admin-save');
    await q('#save-message').filter({hasText:'已保存'}).waitFor();
    assert.equal(settings.task_prompt,'草稿');
    await tap('#request-options');
    assert.equal(await q('#probe-enabled').isChecked(),true);
    await tap('label[for="probe-enabled"]');
    await tap('#save-parameters');
    await q('#parameter-message').filter({hasText:'已保存'}).waitFor();
    assert.equal(settings.probe_enabled,false);
    await tap('#close-settings');
    await tap('#show-history');
    assert.equal(await q('#history-search').inputValue(),'demo');
    await tap('#records-content [data-favorite-run="71"]');
    await wait('#records-content [data-favorite-run="71"][aria-pressed=true]');
    await tap('#show-gallery');
    await wait('#gallery [data-favorite-run="71"][aria-pressed=true]');
    assert.equal(await q('[data-select-run="71"]').isDisabled(),true);
    assert.equal(await q('[data-select-run="71"]').isChecked(),false);
    assert.equal(connections.length,1,'switching sections keeps the same live channel');
    assert.deepEqual(documents,['/']);
    assert.deepEqual(writes,['/api/auth/setup','/api/auth/login','/api/admin/prompts/1','/api/admin/settings','/api/admin/runs/71/favorite']);
    const probe = await q('#gallery .probe-line').innerText();
    assert.ok(probe.includes('1.0') && probe.includes('0.98') && probe.includes('疑似降智'));

    delay=true;
    const read=page.waitForRequest(r=>r.url().includes('/api/admin/runs?'));
    await tap('#show-history');
    await read;
    await tap('#gallery-logout');
    await wait('#login-button');
    releaseRead();
    await page.waitForTimeout(250);
    assert.equal(await page.locator('tbody tr').count(),0,'a late response must not restore private records');
    assert.equal(await q('#history-search').inputValue(),'');
    assert.equal(await q('#show-history').isVisible(),false);
    assert.equal(await q('#task-prompt-editor').inputValue(),'');
    assert.equal(await q('#gallery').innerText().then(t=>t.includes('测试身份')),false);
    assert.equal(await page.locator('#gallery .probe-line').count(),0);
    assert.deepEqual(documents,['/']);
    await page.goto(origin+'/admin/records');
    await wait('#auth-dialog[open]');
    await q('#admin-token').fill('sample-login');
    await tap('#auth-submit');
    await wait('tbody tr');
    assert.equal(page.url(),origin+'/');
    assert.equal(await q('#records-content').isVisible(),true);
    await page.goto(origin+'/admin');
    await wait('#loop-group-name');
    assert.equal(page.url(),origin+'/');
    assert.equal(await q('#settings-panel').isVisible(),true);
    personalMode = true;
    authCalls.length = 0;
    await page.addInitScript(() => {
      window.authWasShown = false;
      new MutationObserver(() => {
        if (document.querySelector('#login-button:not([hidden]), #gallery-logout:not([hidden]), #auth-dialog[open]')) {
          window.authWasShown = true;
        }
      }).observe(document, {subtree:true, attributes:true, childList:true});
    });
    for (const path of ['/', '/admin', '/admin/records']) {
      await page.goto(origin+path);
      await wait('#settings-toggle');
      if (path==='/admin') await wait('#loop-group-name');
      if (path==='/admin/records') await wait('tbody tr');
      assert.equal(await q('#login-button').isVisible(),false);
      assert.equal(await q('#gallery-logout').isVisible(),false);
      assert.equal(await page.evaluate(()=>window.authWasShown),false);
      assert.ok(await q('#gallery-start').isDisabled(),'manual account sync is still required');
    }
    assert.deepEqual(authCalls,[], 'personal use needs no login request');
    assert.deepEqual(errors,[]);
    console.log('PASS single-page login, draft, settings, records, playback, selection isolation, logout, old bookmarks');
  } finally { await browser.close(); }
})().catch(error=>{ console.error(error);process.exitCode=1; });

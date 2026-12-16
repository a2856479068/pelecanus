// Real gallery + live scripts, simulated HTTP only. Never starts a model request.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '../app/web');
const gate = () => { let release; const promise = new Promise(resolve => { release=resolve; }); return {promise,release}; };
const run = (id, status='running') => ({id,status,model:'fixture',effort:'low',protocol:'codex',source:'manual',node_id:1,group_id:1,
  started:Date.now()/1000-30,finished:status==='success' ? Date.now()/1000 : null,has_html:status==='success',has_svg:false,favorite:false});

(async () => {
  const browser = await chromium.launch({headless:true, ...(process.env.PELICAN_TEST_BROWSER ? {executablePath:process.env.PELICAN_TEST_BROWSER} : {})});
  const releases = [];
  try {
    async function fixture(options={}) {
      const page = await browser.newPage();
      page.setDefaultTimeout(4500);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message));
      const f = {page,errors,items:[run(405)],failures:0,reads:0,stops:0,active:0,maxActive:0,guests:null,hold:null,auth:null,...options};
      await page.addInitScript(() => {
        const timeout = window.setTimeout;
        // Keep polling and retry real; shorten only read deadlines in timeout tests.
        window.setTimeout = (fn, ms, ...args) => timeout(fn, window.shortReadTimeout && ms===10000 ? 300 : ms, ...args);
      });
      await page.route('**/*', async route => {
        const url = new URL(route.request().url());
        assert.equal(url.origin,'http://pelican.test','No external services');
        if (!url.pathname.startsWith('/api/')) {
          const file = url.pathname==='/' ? 'index.html' : url.pathname.slice(1);
          assert.ok(!file.includes('..'));
          return route.fulfill({contentType:({'.js':'text/javascript','.css':'text/css','.html':'text/html','.svg':'image/svg+xml'})[path.extname(file)],body:fs.readFileSync(path.join(root,file))});
        }
        const reply = (data,status=200) => route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)}).catch(()=>{});
        if (url.pathname==='/api/state') return reply({server_time:Date.now()/1000,authenticated:true,
          settings:{protocol:'codex',model:'fixture',effort:'low',enabled:true,guest_enabled:true,interval_seconds:30,active_node_id:1,active_group_id:1,active_group_name:'Fixture',group_ready:true,group_requires_codex:true,group_schedule_version:1},
          groups:[{id:1,name:'Fixture',enabled:true,interval_seconds:30,members:[{model:'fixture',effort:'low'}]}],
          stats:{total:0,success:0,completed:0,errors:0,rate:null},timeline:f.items,running:f.items.find(r=>r.status==='running')?.id,queued_nodes:[]});
        if (url.pathname==='/api/runs/405') return reply(f.items.find(item=>item.id===405));
        if (url.pathname==='/api/auth/status') { if(f.auth) await f.auth.promise; return reply({authenticated:true}); }
        if (url.pathname==='/api/guest/results') {
          if(f.guests) await f.guests.promise;
          return reply(f.job ? [f.job] : []);
        }
        if (url.pathname==='/api/guest/run') {
          f.job={id:'test-job',status:'queued',model:'fixture',protocol:'chat',submitted:Date.now()/1000};
          return reply(f.job);
        }
        if (url.pathname==='/api/guest/results/test-job') {
          f.job={...f.job,status:'success',output:'completed fixture',started:f.job.submitted,finished:Date.now()/1000};
          return reply(f.job);
        }
        if (url.pathname==='/api/runs') {
          f.reads++; f.active++; f.maxActive=Math.max(f.maxActive,f.active);
          const items=structuredClone(f.items).filter(run=>run.status!=='cancelled'), hold=f.hold;
          if(hold) { f.hold=null; await hold.promise; }
          try {
            if(f.failures>0) { f.failures--; return await reply({error:'fixture read failure'},503); }
            return await reply({items,page:Number(url.searchParams.get('page')),pages:3,total:25,accounts:[]});
          } finally { f.active--; }
        }
        if (/^\/api\/runs\/\d+\/html$/.test(url.pathname)) return route.fulfill({contentType:'text/html',body:'<!doctype html><p>completed preview</p>'});
        if (url.pathname==='/api/admin/testing/stop') { f.stops++; return reply({ok:true}); }
        errors.push('Unexpected API '+url.pathname);
        return reply({},404);
      });
      await page.goto('http://pelican.test/',{waitUntil:'domcontentloaded'});
      return f;
    }
    async function check(f, label) {
      assert.equal(f.stops,0,'Refreshing must not pause generation');
      assert.deepEqual(f.errors,[]);
      console.log('PASS '+label);
      await f.page.close();
    }
    const waitRunning = page => page.locator('[data-run="405"] .no-preview.running').waitFor();
    const waitFinished = page => page.locator('[data-run="405"] iframe').waitFor();

    // A rolling day can intersect 49 half-hours. Keep the latest bucket
    // visible even when no horizontal scrollbar is available on the device.
    const narrow=await fixture({items:[run(405),{...run(404,'success'),started:Date.now()/1000-86400}]});
    await narrow.page.setViewportSize({width:390,height:844});
    await narrow.page.locator('#timeline button.running').waitFor();
    const strip=narrow.page.locator('#timeline');
    assert.ok(await strip.evaluate(el=>el.scrollWidth<=el.clientWidth));
    assert.ok(await strip.locator('button').count()>=48);
    assert.equal(await strip.locator('[tabindex="0"]').count(),1);
    await strip.locator('[tabindex="0"]').focus();
    await narrow.page.keyboard.press('Home');
    assert.equal(await narrow.page.locator('#slot-picker').inputValue(),'0');
    await narrow.page.keyboard.press('ArrowRight');
    assert.equal(await narrow.page.locator('#slot-picker').inputValue(),'1');
    await narrow.page.keyboard.press('End');
    assert.ok(await strip.locator('button').last().evaluate(e=>document.activeElement===e));
    await narrow.page.locator('.monitor-toggle').click();
    await narrow.page.locator('#slot-prev').click();
    await narrow.page.locator('#slot-latest').click();
    assert.ok(await narrow.page.locator('#slot-next').isDisabled());
    await narrow.page.locator('.monitor-toggle').click();
    await narrow.page.locator('[aria-controls="extra-filters"]').click();
    assert.ok(await narrow.page.locator('#extra-filters').evaluate(el=>el.matches(':modal')));
    await narrow.page.locator('#favorite-filter').selectOption('yes');
    await narrow.page.locator('#extra-filters [data-close]').click();
    await narrow.page.getByRole('button',{name:'清除全部'}).click();
    assert.equal(await narrow.page.locator('#favorite-filter').inputValue(),'all');
    assert.ok(await narrow.page.locator('#settings-toggle').isVisible());
    assert.ok(await narrow.page.locator('#gallery-current-group').isVisible());
    await check(narrow,'touch layout fits the full timeline and supports keyboard and picker navigation');

    // One unrelated response held open must not block the gallery or its later updates.
    const guestGate=gate(), authGate=gate(); releases.push(guestGate,authGate);
    let f=await fixture({guests:guestGate,auth:authGate});
    await waitRunning(f.page);
    f.items=[run(405,'success')];
    await waitFinished(f.page);
    await check(f,'completion appears while guest and login-status reads are stalled');
    guestGate.release(); authGate.release();

    f=await fixture({items:[run(405,'success')]});
    await waitFinished(f.page);
    const preview=await f.page.locator('[data-run="405"] iframe').elementHandle();
    f.items.unshift(run(406));
    await f.page.locator('[data-run="406"]').waitFor();
    assert.ok(await preview.evaluate(frame=>frame.isConnected),'existing preview remains mounted after insert');
    f.items[1].favorite=true;
    await f.page.locator('[data-favorite-run="405"][aria-pressed="true"]').waitFor();
    assert.ok(await preview.evaluate(frame=>frame.isConnected),'favorite changes cannot restart another animation');
    await f.page.locator('#guest-open').click();
    await f.page.locator('#base-url').fill('https://example.com/v1');
    await f.page.locator('#api-key').fill('fixture');
    await f.page.locator('#run').click();
    await f.page.locator('#guest-results .badge.success').waitFor();
    assert.match(await f.page.locator('#guest-results pre').textContent(),/completed fixture/);
    await check(f,'stable previews and prompt guest completion without refreshing the gallery');

    f=await fixture(); await waitRunning(f.page);
    const slot=f.page.locator('#timeline button.running');
    await slot.focus();
    await Promise.all([f.page.waitForResponse(response=>response.url().endsWith('/api/state')),
      f.page.evaluate(()=>PelicanLive.invalidate(false))]);
    await f.page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.ok(await slot.evaluate(e=>document.activeElement===e),'idle sync preserves timeline focus');
    await slot.click();
    await f.page.locator('#detail-body .badge.running').waitFor();
    f.items=[run(405,'success')];
    await f.page.locator('#detail-body iframe').waitFor();
    await f.page.locator('#detail-body .badge.success').waitFor();
    await check(f,'open running detail follows completion without reopening the dialog');

    f=await fixture(); await waitRunning(f.page);
    assert.equal(await f.page.locator('#filter option[value="cancelled"]').count(),0);
    f.items=[run(405,'cancelled')];
    await f.page.waitForFunction(()=>document.getElementById('model-status').textContent==='手动取消');
    await f.page.locator('#gallery [data-run="405"]').waitFor({state:'detached'});
    await check(f,'manually cancelled card disappears automatically while timeline retains status');

    f=await fixture(); await waitRunning(f.page);
    f.failures=1; f.items=[run(405,'success')];
    await f.page.locator('#gallery-refresh-status').filter({hasText:'重试'}).waitFor();
    await waitFinished(f.page);
    assert.equal(await f.page.locator('#gallery-refresh-status').isHidden(),true);
    await check(f,'failed completion refresh retries without pausing or waiting 15 seconds');

    f=await fixture(); await waitRunning(f.page);
    await f.page.waitForFunction(()=>!document.getElementById('refresh').disabled);
    const slow=gate(); releases.push(slow); f.hold=slow;
    await f.page.locator('#refresh').click();
    await f.page.waitForTimeout(100);
    f.items=[run(405,'success')];
    await f.page.waitForFunction(()=>document.getElementById('model-status').textContent==='请求成功');
    slow.release();
    await waitFinished(f.page);
    assert.equal(f.maxActive,1,'Gallery requests must remain sequential');
    await check(f,'completion during an older read is fetched after that read finishes');

    f=await fixture(); await waitRunning(f.page);
    await f.page.waitForFunction(()=>!document.getElementById('refresh').disabled);
    const stuck=gate(); releases.push(stuck); f.hold=stuck;
    await f.page.evaluate(()=>{window.shortReadTimeout=true;});
    f.items=[run(405,'success')];
    await f.page.locator('#gallery-refresh-status').filter({hasText:'超时'}).waitFor();
    await waitFinished(f.page);
    stuck.release();
    await check(f,'stalled gallery read times out and recovers automatically');

    f=await fixture({items:[run(404,'success'),run(405)]});
    await waitRunning(f.page);
    await f.page.waitForFunction(()=>!document.getElementById('refresh').disabled);
    await f.page.locator('#filter').selectOption('success');
    await f.page.waitForFunction(()=>!document.getElementById('refresh').disabled);
    await f.page.locator('#next-page').click();
    await f.page.waitForFunction(()=>!document.getElementById('refresh').disabled);
    await f.page.locator('#batch-mode').click();
    await f.page.locator('[data-select-run="404"]').check();
    f.items=[run(404,'success'),run(405,'success')];
    await waitFinished(f.page);
    assert.equal(await f.page.locator('#filter').inputValue(),'success');
    assert.match(await f.page.locator('#gallery-page').textContent(),/第 2 \/ 3 页/);
    assert.equal(await f.page.locator('[data-select-run="404"]').isChecked(),true);
    await check(f,'automatic update preserves filters, current page and selection');
  } finally {
    releases.forEach(g=>g.release());
    await browser.close();
  }
})().catch(error => {console.error(error);process.exitCode=1;});

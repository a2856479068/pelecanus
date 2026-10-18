// Render real pages in different OS/browser timezones, with local API fixtures.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '../app/web');
(async () => {
  const browser = await chromium.launch({headless:true, ...(process.env.PELICAN_TEST_BROWSER ? {executablePath:process.env.PELICAN_TEST_BROWSER} : {})});
  try {
    for (const [timezoneId, instant, expected, next] of [
      ['America/Los_Angeles','2026-10-17T20:08:00Z','10/17 13:08','10/17 13:11'],
      ['America/Los_Angeles','2026-01-18T04:08:00Z','01/17 20:08','01/17 20:11'],
      ['Asia/Shanghai','2026-10-17T20:08:00Z','10/18 04:08','10/18 04:11'],
      ['UTC','2026-10-17T20:08:00Z','10/17 20:08','10/17 20:11'],
    ]) {
      const context = await browser.newContext({timezoneId});
      const errors = [], started = Date.parse(instant)/1000;
      const config = {protocol:'codex',model:'fixture',effort:'low',has_key:true,schedule_mode:'groups',active_group_id:1,
        active_group_name:'测试组',group_ready:true,group_requires_codex:true,group_schedule_version:2,interval_seconds:79,
        task_prompt:'fixture',timeout_seconds:600,retry_count:0,max_output_tokens:16000,enabled:true,guest_enabled:false,next_run:started+180,pause_reason:''};
      const groups = [{id:1,name:'测试组',enabled:true,interval_seconds:79,members:[{model:'fixture',effort:'low',repeat_count:1}]}];
      const run = {id:1589,group_id:1,started,finished:started+101,status:'success',source:'scheduled',model:'fixture',
        base_url:'',effort:'low',protocol:'codex',has_html:false,has_svg:false,favorite:false};
      const stats = {total:1,success:1,completed:1,failed:0,errors:0,cancelled:0,running:0,rate:100};
      await context.route('**/*', async route => {
        const url = new URL(route.request().url());
        assert.equal(url.origin,'http://pelican.test');
        const reply=data=>route.fulfill({contentType:'application/json',body:JSON.stringify(data)});
        if (!url.pathname.startsWith('/api/')) {
          const file = ({'/':'index.html','/admin':'admin.html','/admin/records':'records.html'})[url.pathname] || url.pathname.slice(1);
          assert.ok(!file.includes('..'));
          return route.fulfill({contentType:({'.js':'text/javascript','.html':'text/html','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)],body:fs.readFileSync(path.join(root,file))});
        }
        if(route.request().method()!=='GET') {errors.push('Unexpected mutation: '+url.pathname);return reply({});}
        if(url.pathname==='/api/auth/status') return reply({authenticated:true,configured:true});
        if(url.pathname==='/api/state') return reply({server_time:started+101,authenticated:true,account_sync_required:false,settings:config,groups,
          stats,task_prompt:'fixture',timeline:[run],running:null,preparing:false,stopping:false,queued_nodes:[]});
        if(url.pathname==='/api/admin/settings') return reply(config);
        if(url.pathname==='/api/admin/groups') return reply(groups);
        if(url.pathname==='/api/admin/nodes' || url.pathname==='/api/guest/results') return reply([]);
        if(url.pathname==='/api/runs' || url.pathname==='/api/admin/runs') return reply({items:[run],page:1,pages:1,total:1,accounts:[],models:[],groups:[],stats});
        if(url.pathname==='/api/admin/codex/account') return reply({logged_in:false,message:'fixture',error_code:'not_synced'});
        errors.push('Unexpected API '+url.pathname); return reply({});
      });
      const page = await context.newPage();
      page.setDefaultTimeout(8000);
      page.on('pageerror', e=>errors.push(e.message));
      await page.goto('http://pelican.test/');
      await page.waitForFunction(()=>document.querySelector('#last-run').textContent!=='待同步');
      await page.locator('#gallery .run-card').waitFor();
      assert.match(await page.locator('#gallery').innerText(),new RegExp(expected));
      assert.equal(await page.locator('#last-run').innerText(),expected);
      assert.equal(await page.locator('#next-run').innerText(),next);
      assert.equal(await page.locator('#last-duration').innerText(),'耗时 1 分 41 秒');
      assert.equal(await page.locator('#countdown').innerText(),'01 : 19');
      assert.equal(await page.locator('.timezone').innerText(),'电脑本地时间');
      await page.goto('http://pelican.test/admin');
      await page.waitForFunction(()=>document.querySelector('#admin-next').textContent.includes('剩余'));
      assert.equal(await page.locator('#admin-next').innerText(),`${next} · 剩余 79 秒`);
      await page.goto('http://pelican.test/admin/records');
      await page.locator('#admin-run-history time').waitFor();
      assert.equal(await page.locator('#admin-run-history time').innerText(),expected);
      assert.deepEqual(errors,[]);
      await context.close();
      console.log(`PASS local time: ${timezoneId} / ${instant} -> ${expected}; duration/countdown unchanged`);
    }
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

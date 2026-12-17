// Exercise the real admin/gallery scripts against a shared local API fixture.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const root = path.join(__dirname, '../app/web');
const output = path.join(process.env.PELICAN_TEST_OUTPUT || fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'pelican-')), 'group-scheduling');

(async () => {
  const browser = await chromium.launch({headless:true, ...(process.env.PELICAN_TEST_BROWSER ? {executablePath:process.env.PELICAN_TEST_BROWSER} : {})});
  try {
    const context = await browser.newContext({viewport:{width:1440,height:1000}});
    const errors = [], mutations = [];
    const groups = [
      {id:1,name:'快速测试',enabled:true,interval_seconds:3,members:[{model:'gpt-6-astra',effort:'ultra'}]},
      {id:2,name:'模型对比',enabled:true,interval_seconds:45,members:[{model:'gpt-6-astra',effort:'ultra'},{model:'gpt-6.1-sol',effort:'max'}]},
    ];
    const config = {protocol:'codex',model:'gpt-6-astra',effort:'ultra',has_key:true,schedule_mode:'groups',active_group_id:1,
      active_group_name:'快速测试',group_ready:true,group_requires_codex:true,group_schedule_version:2,interval_seconds:3,
      task_prompt:'创建一个鹈鹕骑自行车的 SVG 动画。',timeout_seconds:600,retry_count:0,max_output_tokens:16000,
      enabled:false,guest_enabled:false,next_run:null,pause_reason:''};
    let finishInitialRead;
    const firstGroups = new Promise(resolve => { finishInitialRead = resolve; });
    let preparing=false, stopping=false, running=null, accountReads=0;
    const models = [
      {model:'gpt-6-astra',name:'GPT-6 Astra',efforts:['high','ultra']},
      {model:'gpt-6.1-sol',name:'GPT-6.1 Sol',efforts:['high','max','ultra']},
    ];
    const applyGroup = group => Object.assign(config,{active_group_id:group.id,active_group_name:group.name,
      interval_seconds:group.interval_seconds,group_ready:group.enabled && Boolean(group.members.length)});
    await context.route('**/*', async route => {
      const req=route.request(), url=new URL(req.url());
      assert.equal(url.origin,'http://pelican.test','Only local fixture requests');
      if (!url.pathname.startsWith('/api/')) {
        const file=({'/':'index.html','/admin':'admin.html'})[url.pathname] || url.pathname.slice(1);
        assert.ok(!file.includes('..'));
        return route.fulfill({contentType:({'.js':'text/javascript','.html':'text/html','.css':'text/css','.svg':'image/svg+xml'})[path.extname(file)],body:fs.readFileSync(path.join(root,file))});
      }
      const reply=(data,status=200)=>route.fulfill({status,contentType:'application/json',body:JSON.stringify(data)}).catch(()=>{});
      if (req.method()==='POST') mutations.push(url.pathname);
      if (url.pathname==='/api/auth/status') return reply({authenticated:true,configured:true});
      if (url.pathname==='/api/state') return reply({server_time:Date.now()/1000,authenticated:true,account_sync_required:false,
        active_prompt_id:1,prompts:[{id:1,name:'内置',revision:1}],
        settings:config,groups,task_prompt:config.task_prompt,stats:{total:0,success:0,completed:0,errors:0,rate:null},
        timeline:[],running,preparing,stopping,queued_nodes:[]});
      if (url.pathname==='/api/admin/prompts') return reply([{id:1,name:'内置',active:true,is_builtin:true,content:config.task_prompt,revision:1}]);
      if (url.pathname==='/api/admin/settings') {
        if (req.method()==='POST') Object.assign(config,req.postDataJSON());
        return reply(config);
      }
      if (url.pathname==='/api/admin/groups' && req.method()==='GET') {
        await firstGroups;
        return reply(groups);
      }
      if (url.pathname==='/api/admin/groups' && req.method()==='POST') {
        const data=req.postDataJSON(), group={id:groups.length+1,...data,members:data.pairs};
        delete group.pairs; groups.push(group); return reply(group);
      }
      const match=url.pathname.match(/^\/api\/admin\/groups\/(\d+)(\/select)?$/);
      if (match) {
        const group=groups.find(g=>g.id===Number(match[1]));
        assert.ok(group);
        if (match[2] && (config.enabled || running || preparing || stopping)) return reply({error:'请先暂停生成，等待当前任务结束'},400);
        if (match[2]) { applyGroup(group); return reply(config); }
        const data=req.postDataJSON();
        Object.assign(group,{name:data.name,interval_seconds:data.interval_seconds,enabled:data.enabled,members:data.pairs});
        if (group.id===config.active_group_id) applyGroup(group);
        return reply(group);
      }
      if (url.pathname==='/api/admin/testing/start') { config.enabled=true; config.pause_reason=''; return reply(config); }
      if (url.pathname==='/api/admin/testing/stop') { config.enabled=false; running=null; preparing=false; stopping=true; return reply(config); }
      if (url.pathname==='/api/admin/codex/account') return reply({installed:true,logged_in:true,account_fingerprint:'acct-aaaaaaaaaaaa',account_label:'测试账号',checked_at:Date.now()/1000});
      if (url.pathname==='/api/admin/codex/models') return reply({account_fingerprint:'acct-aaaaaaaaaaaa',models,combinations:models.flatMap(m=>m.efforts.map(effort=>({model:m.model,effort})))});
      if (url.pathname==='/api/admin/codex/sync') { accountReads++; return reply({}); }
      if (url.pathname==='/api/admin/nodes' || url.pathname==='/api/guest/results') return reply([]);
      if (url.pathname==='/api/runs') return reply({items:[],page:1,pages:1,total:0,accounts:[]});
      errors.push('Unexpected API '+url.pathname); return reply({},404);
    });
    const admin=await context.newPage(), gallery=await context.newPage();
    for (const page of [admin,gallery]) {
      page.setDefaultTimeout(5000);
      page.on('pageerror',error=>errors.push(error.message));
      page.on('console',message=>{if(message.type()==='error') errors.push(message.text());});
    }
    const loading = admin.waitForRequest(req=>req.url().endsWith('/api/admin/groups'));
    await admin.goto('http://pelican.test/admin');
    await admin.waitForURL('http://pelican.test/');
    await loading;
    assert.equal(await admin.locator('#settings-toggle').getAttribute('aria-expanded'),'true');
    assert.equal(await admin.locator('#new-loop-group').isVisible(),false,'late group data cannot overwrite a new draft');
    finishInitialRead();
    await gallery.goto('http://pelican.test/');
    await admin.waitForFunction(()=>!document.querySelector('#gallery-current-group').disabled);
    await gallery.waitForFunction(()=>!document.querySelector('#gallery-current-group').disabled);
    await admin.waitForFunction(()=>document.querySelector('#loop-group-name').value==='快速测试');
    assert.equal(await admin.locator('.loop-group-card.is-editing').getAttribute('data-group-id'),'1');
    assert.equal(await admin.evaluate(()=>document.querySelector('#task-prompt-editor').form.id),'admin-form');
    assert.equal(await admin.evaluate(()=>document.querySelector('#loop-group-name').form.id),'loop-group-form');
    assert.equal(await admin.locator('#schedule-mode').count(),0);
    assert.equal(await admin.locator('#primary-model').count(),0);
    assert.match(await gallery.locator('#gallery-group-hint').innerText(),/3 秒/);

    // Each group owns its interval; saving a group cannot touch the prompt or other group.
    await admin.click('#group-picker');
    await admin.locator('[data-edit-group="1"]').click();
    assert.equal(await admin.locator('#loop-group-interval').inputValue(),'3');
    assert.equal(await admin.locator('[data-group-repeat]').inputValue(),'1','Existing members default to one');
    await admin.locator('[data-group-repeat]').fill('0');
    assert.equal(await admin.locator('#save-loop-group').isDisabled(),true);
    await admin.locator('[data-group-repeat]').fill('3');
    assert.match(await admin.locator('#group-selection-summary').innerText(),/每轮共 3 次/);
    await admin.locator('#loop-group-interval').fill('12');
    await admin.locator('#save-loop-group').click();
    await admin.locator('#group-result').filter({hasText:'12 秒'}).waitFor();
    assert.equal(groups[1].interval_seconds,45);
    assert.equal(groups[0].members[0].repeat_count,3);
    await admin.click('#group-picker');
    await admin.locator('[data-edit-group="1"]').click();
    assert.equal(await admin.locator('[data-group-repeat]').inputValue(),'3','Editing preserves saved count');
    await gallery.locator('#gallery-group-hint').filter({hasText:'12 秒'}).waitFor();
    await gallery.locator('#site-name').filter({hasText:'ultra ×3'}).waitFor();
    assert.ok(!mutations.includes('/api/admin/settings'));

    await admin.locator('#prompt-options').click();
    await admin.locator('#task-prompt-editor').fill('尚未保存的提示词');
    await gallery.locator('#gallery-current-group').selectOption('2');
    await admin.waitForFunction(()=>document.querySelector('#gallery-current-group').value==='2');
    assert.equal(await admin.locator('#task-prompt-editor').inputValue(),'尚未保存的提示词');
    assert.equal(config.enabled,false);
    assert.equal(config.interval_seconds,45);
    await gallery.waitForFunction(()=>document.querySelector('#gallery-current-group').selectedOptions[0]?.textContent==='模型对比');
    assert.match(await gallery.locator('#frequency').innerText(),/45 秒/);
    await admin.locator('#group-options').click();
    await admin.click('#group-picker');
    assert.match(await admin.locator('.loop-group-card').filter({hasText:'模型对比'}).innerText(),/当前组/);
    await admin.locator('#close-settings').click();
    await admin.locator('#gallery-current-group').selectOption('1');
    await admin.locator('#settings-toggle').click();
    await gallery.waitForFunction(()=>document.querySelector('#gallery-current-group').value==='1');
    assert.equal(await admin.locator('#task-prompt-editor').inputValue(),'尚未保存的提示词');
    assert.equal(config.enabled,false);

    // Selection remains blocked until cancellation has actually unwound on the server.
    await gallery.locator('#gallery-start').click();
    await admin.waitForFunction(()=>document.querySelector('#gallery-current-group').disabled);
    assert.equal(await gallery.locator('#gallery-current-group').isDisabled(),true);
    await admin.click('#group-picker');
    await admin.locator('[data-edit-group="2"]').click();
    await admin.locator('[data-group-repeat]').last().fill('2');
    await admin.locator('#save-loop-group').click();
    await admin.locator('#group-result').filter({hasText:'已保存'}).waitFor();
    assert.equal(groups[1].members[1].repeat_count,2);
    assert.equal(config.active_group_id,1);
    assert.equal(config.enabled,true);
    await gallery.locator('#gallery-stop').click();
    await gallery.locator('#gallery-test-state').filter({hasText:'正在暂停'}).waitFor();
    assert.equal(await gallery.locator('#gallery-current-group').isDisabled(),true);
    assert.equal(await admin.locator('#gallery-current-group').isDisabled(),true);
    stopping=false;
    await gallery.waitForFunction(()=>!document.querySelector('#gallery-current-group').disabled);
    await gallery.locator('#gallery-current-group').selectOption('2');
    await admin.waitForFunction(()=>document.querySelector('#gallery-current-group').value==='2');
    assert.equal(config.enabled,false,'Switching after pause must not restart');

    // A new one-model group uses the same editor and selection path.
    await admin.locator('#new-loop-group').click();
    assert.equal(await admin.locator('[data-group-repeat]').inputValue(),'1','New members default to one');
    await admin.locator('#loop-group-name').fill('单模型测试组');
    await admin.click('#group-picker');
    await admin.locator('#group-search').fill('模型对比');
    assert.equal(await admin.locator('.loop-group-card:visible').count(),1);
    admin.once('dialog', dialog => dialog.dismiss());
    await admin.locator('[data-edit-group="2"]').click();
    assert.equal(await admin.locator('#loop-group-name').inputValue(),'单模型测试组','Dismiss preserves the draft');
    await admin.locator('#group-search').fill('');
    await admin.click('#group-picker');
    await admin.locator('#loop-group-interval').fill('8');
    await admin.locator('[data-group-model]').selectOption('gpt-6-astra');
    await admin.locator('[data-group-effort]').selectOption('high');
    await admin.locator('#save-loop-group').click();
    await admin.locator('#group-result').filter({hasText:'单模型测试组'}).waitFor();
    assert.equal(groups[2].members.length,1);
    assert.equal(groups[2].interval_seconds,8);
    assert.equal(groups[2].members[0].repeat_count,1);
    await gallery.locator('#gallery-current-group option[value="3"]').waitFor({state:'attached'});
    await gallery.locator('#gallery-current-group').selectOption('3');
    await admin.waitForFunction(()=>document.querySelector('#gallery-current-group').value==='3');
    assert.equal(config.enabled,false);
    assert.equal(accountReads,0,'Selection and group edits never query account');
    assert.equal(mutations.filter(p=>p==='/api/admin/testing/start').length,1);
    assert.ok(!mutations.includes('/api/admin/run'));

    // An automatic server stop reaches both open pages without a click/refresh.
    config.enabled=true;
    await gallery.waitForFunction(()=>document.querySelector('#gallery-start').disabled);
    await admin.waitForFunction(()=>document.querySelector('#gallery-start').disabled);
    config.enabled=false;
    config.next_run=null;
    config.pause_reason='连续请求失败 2 次，循环已自动暂停；检查失败原因后可手动开始';
    await gallery.locator('#gallery-test-state').filter({hasText:'连续请求失败 2 次'}).waitFor();
    await admin.locator('#gallery-test-state').filter({hasText:'连续请求失败 2 次'}).waitFor();
    assert.equal(await gallery.locator('#gallery-start').isEnabled(),true);
    assert.equal(await admin.locator('#gallery-start').isEnabled(),true);
    assert.equal(await gallery.locator('#gallery-stop').isDisabled(),true);
    assert.equal(await admin.locator('#gallery-start').isHidden(),false);
    assert.equal(mutations.filter(p=>p==='/api/admin/testing/start').length,1,'Automatic pause must not trigger a restart');
    await gallery.locator('#gallery-start').click();
    await admin.waitForFunction(()=>document.querySelector('#gallery-start').hidden && !document.querySelector('#gallery-stop').hidden);
    assert.equal(config.pause_reason,'');
    config.enabled=false;
    config.pause_reason='连续请求失败 2 次，循环已自动暂停；检查失败原因后可手动开始';
    await gallery.locator('#gallery-test-state').filter({hasText:'连续请求失败 2 次'}).waitFor();

    fs.mkdirSync(output,{recursive:true});
    await gallery.bringToFront();
    await gallery.locator('#gallery-testing-controls').first().screenshot({path:path.join(output,'public-controls.png')});
    await admin.bringToFront();
    await admin.click('#group-picker');
    await admin.locator('[data-edit-group="2"]').click();
    assert.equal(await admin.locator('#gallery-current-group').inputValue(),'3','Editing another group does not select it to run');
    assert.equal(await admin.locator('.loop-group-card.is-editing').getAttribute('data-group-id'),'2');
    assert.deepEqual(await admin.locator('.group-pair-number').allTextContents(),['01','02']);
    assert.equal(await admin.locator('#group-editor-mode').innerText(),'编辑中');
    await admin.locator('.combo-panel').screenshot({path:path.join(output,'group-editor.png'),timeout:15000});
    await admin.screenshot({path:path.join(output,'admin-desktop.png'),fullPage:true});
    // Static layout handoff: no scripts, credentials, backend calls or generation.
    const preview=path.join(output,'preview'); fs.mkdirSync(preview,{recursive:true});
    const html=await admin.evaluate(()=>{
      const copy=document.documentElement.cloneNode(true);
      copy.querySelectorAll('script,dialog').forEach(el=>el.remove());
      document.querySelectorAll('input,textarea,select').forEach(el=>{
        const clone=el.id ? copy.querySelector('#'+CSS.escape(el.id)) : null;
        if(!clone) return;
        if(el.tagName==='TEXTAREA') clone.textContent=el.value;
        else if(el.tagName==='SELECT') [...clone.options].forEach(option=>option.toggleAttribute('selected',option.value===el.value));
        else { clone.setAttribute('value',el.type==='password' ? '' : el.value); clone.toggleAttribute('checked',el.checked); }
      });
      [...copy.querySelectorAll('.group-pair-row')].forEach((row,i)=>{
        const original=document.querySelectorAll('.group-pair-row')[i];
        row.querySelectorAll('select').forEach((select,j)=>[...select.options].forEach(option=>option.toggleAttribute('selected',option.value===original.querySelectorAll('select')[j].value)));
        row.querySelector('input').setAttribute('value',original.querySelector('input').value);
      });
      copy.querySelectorAll('button').forEach(button=>button.type='button');
      copy.querySelectorAll('form').forEach(form=>form.setAttribute('onsubmit','return false'));
      copy.querySelectorAll('a').forEach(link=>link.removeAttribute('href'));
      copy.querySelector('#gallery-account-status').textContent='布局预览 · 示例数据，不读取账号或执行生成';
      copy.querySelector('title').textContent='循环组设置 · 布局预览';
      return '<!doctype html>'+copy.outerHTML;
    });
    fs.writeFileSync(path.join(preview,'index.html'),html);
    for(const name of ['style.css','ui.css','gallery.css','favicon.svg']) fs.copyFileSync(path.join(root,name),path.join(preview,name));
    await admin.setViewportSize({width:390,height:844});
    await admin.locator('#loop-group-form').screenshot({path:path.join(output,'mobile-editor.png'),timeout:15000});
    assert.equal(await admin.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'No editor mobile overflow');
    await admin.setViewportSize({width:320,height:740});
    assert.ok(await admin.evaluate(()=>document.documentElement.scrollWidth<=document.documentElement.clientWidth),
      'Admin navigation fits a narrow phone without horizontal scrolling');
    await gallery.bringToFront();
    await gallery.setViewportSize({width:390,height:844});
    await gallery.locator('#gallery-testing-controls').first().screenshot({path:path.join(output,'mobile-controls.png')});
    assert.equal(await gallery.evaluate(()=>document.documentElement.scrollWidth<=innerWidth),true,'No mobile overflow');
    delete config.group_schedule_version;
    await gallery.locator('#gallery-group-hint').filter({hasText:'重启程序'}).waitFor();
    assert.equal(await gallery.locator('#gallery-start').isDisabled(),true,'New controls require the updated server');
    assert.deepEqual(errors,[]);
    console.log('PASS: group controls/counts, automatic failure pause on both tabs, explicit resume, no automatic account reads or generation, desktop/mobile layouts.');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});

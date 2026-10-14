// Browser download UI checks; all responses are fixtures, no generation or accounts.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
(async () => {
  const browser = await chromium.launch({headless:true, ...(process.env.PELICAN_TEST_BROWSER ? {executablePath:process.env.PELICAN_TEST_BROWSER} : {})});
  try {
    const page = await browser.newPage({viewport:{width:390,height:844},hasTouch:true,isMobile:true,acceptDownloads:true});
    let posts=0, failure=false;
    const errors=[];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const pathname=new URL(route.request().url()).pathname;
      if(pathname==='/') return route.fulfill({contentType:'text/html; charset=utf-8',body:'<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/style.css"><button class="button secondary" data-gif-run="7">下载 GIF（微信）↓</button><script src="/gif-export.js"></script>'});
      if(pathname==='/gif-export.js' || pathname==='/style.css') return route.fulfill({contentType:pathname.endsWith('.js')?'text/javascript; charset=utf-8':'text/css; charset=utf-8',body:fs.readFileSync(path.join(__dirname,'../app/web',pathname.slice(1)))});
      assert.equal(pathname,'/api/admin/runs/7/gif');
      assert.equal(route.request().method(),'POST');
      assert.equal(route.request().postData(),'{}');
      posts++;
      if(failure) return route.fulfill({status:503,contentType:'application/json',body:JSON.stringify({error:'渲染浏览器不可用'})});
      return route.fulfill({status:200,contentType:'image/gif',headers:{'Content-Disposition':'attachment; filename="fixture-0929-120000.gif"'},body:Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7','base64')});
    });
    await page.goto('http://pelican.test/');
    const download=page.waitForEvent('download', {timeout:10000}).catch(async error => {
      console.error({url:page.url(),posts,errors,body:await page.locator('body').innerText()});
      throw error;
    });
    await page.locator('[data-gif-run]').click();
    const downloaded=await download;
    assert.equal(downloaded.suggestedFilename(),'fixture-0929-120000.gif');
    assert.equal(await downloaded.failure(),null,'Closing the dialog must not interrupt the download');
    await page.waitForFunction(()=>!document.querySelector('dialog'));
    failure=true;
    await page.locator('[data-gif-run]').click();
    await page.waitForFunction(()=>document.querySelector('[role=status]').textContent==='渲染浏览器不可用');
    const rect=await page.locator('dialog[open]').boundingBox();
    assert.ok(rect.x>=0 && rect.x+rect.width<=390,'Error dialog must stay open and fit a phone-sized viewport');
    await page.getByRole('button',{name:'关闭',exact:true}).click();
    assert.equal(posts,2);
    assert.deepEqual(errors,[]);
    console.log('PASS: GIF download completes with automatic dialog dismissal; errors stay visible and retry remains available.');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});

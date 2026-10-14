// Exercise the real preview bridge in isolated frames; no accounts or generation.
const {chromium} = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const web = path.join(__dirname, '../app/web');

(async () => {
  const browser = await chromium.launch({headless:true, ...(process.env.PELICAN_TEST_BROWSER ? {executablePath:process.env.PELICAN_TEST_BROWSER} : {})});
  try {
    const page = await browser.newPage({viewport:{width:1000,height:800}});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      assert.equal(url.origin, 'http://preview.test');
      if (url.pathname === '/previews.js') return route.fulfill({contentType:'text/javascript',body:fs.readFileSync(path.join(web, 'previews.js'))});
      const documents = {
        '/nested': `<!doctype html><style>
          body{margin:0;min-height:100svh;display:grid;place-items:center}
          main{width:min(100%,1100px)} svg{display:block;width:100%;height:auto;overflow:visible}
          </style><main><svg id="scene" viewBox="0 0 960 570">
            <rect width="960" height="570" fill="beige"/>
            <svg x="65" y="460" width="830" height="85" viewBox="65 460 830 85">
              <g><path d="M0 500h3000" stroke="green"/>
                <animateTransform attributeName="transform" type="translate" from="0 0" to="-960 0" dur="6s" repeatCount="indefinite"/>
              </g>
            </svg>
          </svg><footer>footer</footer></main>`,
        '/fixed': `<!doctype html><style>body{margin:0;overflow:hidden}</style>
          <main><svg id="scene" width="1600" height="900" viewBox="0 0 1600 900">
            <rect width="1600" height="900" fill="beige"/>
          </svg><footer>footer</footer></main>`,
      };
      if (documents[url.pathname]) return route.fulfill({contentType:'text/html',body:documents[url.pathname]+'<script>'+fs.readFileSync(path.join(web,'preview-bridge.js'),'utf8')+'</script>'});
      return route.fulfill({contentType:'text/html',body:`<!doctype html><style>
        .html-preview{position:relative;overflow:hidden;width:340px;height:215px}
        iframe{position:absolute;left:0;top:0;border:0;transform-origin:top left}
        </style><div class="html-preview"><iframe id="nested" data-fit-preview sandbox="allow-scripts" src="/nested"></iframe></div>
        <div class="html-preview"><iframe id="fixed" data-fit-preview sandbox="allow-scripts" src="/fixed"></iframe></div>
        <script>window.sizes=[];addEventListener('message',e=>sizes.push(e.data))</script><script src="/previews.js"></script>`});
    });
    await page.goto('http://preview.test/');
    await page.waitForFunction(() => window.sizes.length >= 2);
    // Allow resize feedback and several moving-road animation frames.
    await page.waitForTimeout(500);
    async function dimensions(id) {
      return page.locator('#'+id).evaluate(e=>({width:parseFloat(e.style.width),height:parseFloat(e.style.height),scale:new DOMMatrix(getComputedStyle(e).transform).a}));
    }
    const nested = await dimensions('nested');
    assert.equal(nested.width,1000,'Nested SVG animation bounds must not enlarge the document viewport');
    assert.ok(nested.scale > .27,'The whole document should fit at its natural scale');
    const child = page.frames().find(frame=>frame.url().endsWith('/nested'));
    const before = await child.evaluate(()=>document.querySelector('#scene').getCurrentTime());
    await page.waitForTimeout(200);
    assert.ok(await child.evaluate(()=>document.querySelector('#scene').getCurrentTime()) > before,'Preview must keep animating');
    assert.equal((await dimensions('nested')).width,nested.width,'Animation must not cause further zoom-out');
    const fixed = await dimensions('fixed');
    assert.equal(fixed.width,1600,'A truly large outer SVG must still fit in full');
    assert.ok(fixed.height >= 918,'The footer under large artwork must remain visible');
    await page.evaluate(()=>{
      document.querySelectorAll('.html-preview').forEach(e=>{e.style.width='220px';e.style.height='140px';});
      window.postMessage({type:'pelican:preview-size',width:8000,height:8000},'*');
    });
    await page.waitForTimeout(100);
    assert.equal((await dimensions('nested')).width,1000,'Unrelated messages cannot resize another frame');
    assert.ok((await dimensions('nested')).scale < nested.scale,'Host resize must update thumbnail scale');
    assert.deepEqual(errors,[]);
    console.log('PASS: nested SVG bounds, animation, fixed artwork and footer, responsive fit, message isolation');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});

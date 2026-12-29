// Deterministic tests of the real synchronization module; no server or model calls.
const {test} = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const source = fs.readFileSync(path.join(__dirname,'../app/web/live.js'),'utf8');

function harness({managed=false,beacon=true,stream=false,serverStream=stream}={}) {
  let now=0, serial=0;
  const timers=new Map(), requests=[], states=[], errors=[], log=[];
  const handlers={}, posts=[], beacons=[], streams=[];
  const context = {window:{}, performance:{now:()=>now}, AbortController,
    Blob, navigator:{sendBeacon:(url,body)=>{if(beacon)beacons.push({url,body});return beacon;}},
    addEventListener:(name,fn)=>{handlers[name]=fn;}, document:{hidden:false}, console:{error:(...args)=>log.push(args)},
    setTimeout:(fn,delay)=>{const id=++serial;timers.set(id,{fn,at:now+delay});return id;},
    clearTimeout:id=>timers.delete(id),
    fetch:(url,options)=>{
      if(url!=='/api/state') {
        posts.push({url,options,body:JSON.parse(options.body)});
        return Promise.resolve({ok:true,json:async()=>({ok:true})});
      }
      return new Promise((resolve,reject)=>{
      assert.equal(url,'/api/state'); assert.equal(options.cache,'no-store');
      const request={headers:options.headers,resolve:(extra={})=>resolve({ok:true,json:async()=>({server_time:now/1000,settings:{},...extra,authenticated:managed,page_presence_required:managed,page_presence_transport:serverStream?'stream':undefined})}),reject,signal:options.signal};
      requests.push(request);
      options.signal.addEventListener('abort',()=>reject(new Error('aborted')),{once:true});
    });}};
  if(stream) context.EventSource=class {
    constructor(url){this.url=url;this.readyState=0;streams.push(this);}
    close(){this.readyState=2;this.closed=true;}
  };
  vm.runInNewContext(source,context);
  const live=context.window.PelicanLive;
  const flush=async()=>{for(let i=0;i<12;i++) await Promise.resolve();};
  async function advance(ms) {
    const target=now+ms;
    while (true) {
      const next=[...timers.entries()].filter(([,t])=>t.at<=target).sort((a,b)=>a[1].at-b[1].at)[0];
      if (!next) break;
      now=next[1].at; timers.delete(next[0]); next[1].fn(); await flush();
    }
    now=target; await flush();
  }
  const start=(listener=value=>states.push(value))=>live.start(listener,error=>errors.push(error.kind));
  return {live,start,requests,states,errors,log,flush,advance,handlers,posts,beacons,streams,context};
}

test('calendar labels come only from the server, including cached history and later corrections',()=>{
  const {live}=harness();
  const stamp=1792316640.123;
  assert.equal(live.date(stamp),'时间待同步');
  const value={items:[{started:stamp,local_times:{1792316640:'2026/10/18 02:44:00'}}]};
  assert.equal(live.rememberTimes(value),value);
  assert.equal(live.date(stamp),'10/18 02:44');
  assert.equal(live.date(stamp,true),'2026/10/18 02:44:00');
  live.rememberTimes({local_times:{1792316640:'bad label',1:'2026/01/17 20:08:00'}});
  assert.equal(live.date(stamp),'10/18 02:44');
  live.rememberTimes({local_times:{1792316640:'2026/10/18 03:44:00'}});
  assert.equal(live.date(stamp),'10/18 03:44');
  assert.equal(live.date(null),'—');
});

test('persistent presence connection survives background timers and native reconnects',async()=>{
  const h=harness({managed:true,stream:true});h.start();h.requests[0].resolve();await h.flush();
  assert.equal(h.streams.length,1);assert.equal(h.posts.length,0);
  assert.match(h.streams[0].url,/^\/api\/admin\/page\/events\?page_id=.+&sequence=1$/);
  h.streams[0].readyState=1;h.context.document.hidden=true;h.handlers.visibilitychange();
  for(let i=0;i<65;i++){await h.advance(1000);h.requests.at(-1).resolve();await h.flush();}
  assert.equal(h.streams.length,1);assert.equal(h.beacons.length,0);assert.equal(h.posts.length,0);
  h.streams[0].readyState=0;await h.advance(1000);h.requests.at(-1).resolve();await h.flush();
  assert.equal(h.streams.length,1,'native EventSource retries use the existing connection');
  h.handlers.pagehide();await h.flush();
  assert.equal(h.streams[0].closed,true);
  const leave=JSON.parse(await h.beacons[0].body.text());assert.equal(leave.sequence,2);
  h.handlers.pageshow();h.requests.at(-1).resolve();await h.flush();
  assert.equal(h.streams.length,2);assert.match(h.streams[1].url,/&sequence=3$/);
});

test('new frontend retains heartbeat when the running server has not enabled streaming',async()=>{
  const h=harness({managed:true,stream:true,serverStream:false});
  h.start();h.requests[0].resolve();await h.flush();
  assert.equal(h.streams.length,0);assert.equal(h.posts.length,1);
  assert.equal(h.posts[0].url,'/api/admin/page/presence');
});

test('authenticated page heartbeats are bounded and never read account interfaces',async()=>{
  const h=harness({managed:true});h.start();h.requests[0].resolve();await h.flush();
  assert.equal(h.posts.length,1);assert.equal(h.posts[0].url,'/api/admin/page/presence');
  assert.equal(h.posts[0].options.credentials,'same-origin');
  for(let i=0;i<11;i++){await h.advance(1000);h.requests.at(-1).resolve();await h.flush();}
  assert.equal(h.posts.length,2,'presence interval is ten seconds');
  assert.equal(h.posts[1].body.sequence,2);
  assert.equal(h.posts[0].body.page_id,h.posts[1].body.page_id);
  assert.ok(h.posts.every(p=>p.url==='/api/admin/page/presence'));
  const other=harness({managed:true});other.start();other.requests[0].resolve();await other.flush();
  assert.notEqual(h.posts[0].body.page_id,other.posts[0].body.page_id,'each page owns a separate lease');
});

test('pagehide sends ordered close beacon; back-forward restoration registers again',async()=>{
  const h=harness({managed:true});h.start();h.requests[0].resolve();await h.flush();
  h.handlers.pagehide();await h.flush();
  assert.equal(h.beacons.length,1);assert.equal(h.beacons[0].url,'/api/admin/page/leave');
  assert.equal(h.beacons[0].body.type,'application/json');
  const leave=JSON.parse(await h.beacons[0].body.text());
  assert.equal(leave.sequence,2);assert.equal(leave.page_id,h.posts[0].body.page_id);
  const before=h.requests.length;await h.advance(20000);assert.equal(h.requests.length,before);
  h.handlers.pageshow();h.requests.at(-1).resolve();await h.flush();
  assert.equal(h.posts.at(-1).body.sequence,3);
});

test('failed beacon uses keepalive; anonymous pages send no presence or close',async()=>{
  const h=harness({managed:true,beacon:false});h.start();h.requests[0].resolve();await h.flush();
  h.handlers.pagehide();await h.flush();
  assert.equal(h.posts.at(-1).url,'/api/admin/page/leave');
  assert.equal(h.posts.at(-1).options.keepalive,true);
  const anonymous=harness();anonymous.start();anonymous.requests[0].resolve();await anonymous.flush();
  anonymous.handlers.pagehide();await anonymous.flush();
  assert.equal(anonymous.posts.length,0);assert.equal(anonymous.beacons.length,0);
});

test('switching to a background tab does not send a close notification',async()=>{
  const h=harness({managed:true});h.start();h.requests[0].resolve();await h.flush();
  h.context.document.hidden=true;h.handlers.visibilitychange();await h.flush();
  assert.equal(h.beacons.length,0);assert.equal(h.posts.length,1);
});

test('response slower than 3 seconds is accepted; old state is never advanced',async()=>{
  const h=harness();h.start();h.requests[0].resolve();await h.flush();
  assert.equal(h.live.fresh(),true);
  await h.advance(1000);
  assert.equal(h.requests.length,2);
  await h.advance(4000);
  assert.equal(h.requests[1].signal.aborted,false);
  assert.equal(h.live.fresh(),false);assert.equal(h.live.now(),null);
  assert.deepEqual(h.errors,['slow']);
  h.requests[1].resolve();await h.flush();
  assert.equal(h.live.fresh(),true);assert.equal(h.states.length,2);
});
test('first failure retries, repeated failure reports offline, success recovers',async()=>{
  const h=harness();h.start();h.requests[0].reject(new Error('network'));await h.flush();
  assert.deepEqual(h.errors,['retry']);
  await h.advance(1000);h.requests[1].reject(new Error('network'));await h.flush();
  assert.deepEqual(h.errors,['retry','offline']);assert.equal(h.live.now(),null);
  await h.advance(1000);h.requests[2].resolve();await h.flush();
  assert.equal(h.live.fresh(),true);
  await h.advance(1000);h.requests[3].reject(new Error('network'));await h.flush();
  assert.equal(h.errors.at(-1),'retry');
});
test('render exceptions are identified and do not stop subsequent polling',async()=>{
  const h=harness();let fail=true;
  h.start(value=>{if(fail) throw new Error('missing element');h.states.push(value);});
  h.requests[0].resolve();await h.flush();
  assert.deepEqual(h.errors,['render']);assert.equal(h.live.fresh(),false);
  assert.match(h.live.errorMessage({kind:'render'}),/页面状态更新失败/);
  fail=false;await h.advance(1000);h.requests[1].resolve();await h.flush();
  assert.equal(h.live.fresh(),true);assert.equal(h.states.length,1);
});
test('hung requests time out without overlapping; focus invalidation is not a disconnect',async()=>{
  const h=harness();h.start();await h.advance(9999);
  assert.equal(h.requests.length,1);assert.equal(h.requests[0].signal.aborted,false);
  await h.advance(1);assert.equal(h.requests[0].signal.aborted,true);
  assert.equal(h.errors.at(-1),'retry');
  await h.advance(1000);assert.equal(h.requests.length,2);
  const count=h.errors.length;h.live.invalidate(false);await h.flush();await h.advance(0);
  assert.equal(h.requests[1].signal.aborted,true);assert.equal(h.requests.length,3);
  h.requests[2].resolve();await h.flush();
  assert.equal(h.errors.length,count);assert.equal(h.live.fresh(),true);
});

test('invalidations share the next poll, even if the server clock moves back',async()=>{
  const h=harness();h.start();
  h.requests[0].resolve({server_time:100});await h.flush();
  await h.advance(1000);
  const a=h.live.invalidate(false), b=h.live.invalidate(false);
  await h.flush();
  assert.equal(h.requests[1].signal.aborted,true);
  assert.equal(h.requests.length,3);
  h.requests[2].resolve({server_time:90});
  await Promise.all([a,b]);
  assert.equal(h.live.now(),90);
  assert.equal(h.states.length,2);
  assert.deepEqual(h.errors,[]);
  await h.advance(1000);
  assert.equal(h.requests.length,4);
  h.handlers.pagehide();await h.flush();
  assert.equal(h.requests[3].signal.aborted,true);
  await h.advance(20000);
  assert.equal(h.requests.length,4);
  assert.deepEqual(h.errors,[]);
});

test('polls reuse only the timeline confirmed by the server and still apply live progress',async()=>{
  const h=harness(); h.start();
  h.handlers.pageshow();
  assert.equal(h.requests.length,1);
  assert.equal(h.requests[0].headers['X-Pelican-Timeline'],'initial');
  const timeline=[{id:4,started:100,status:'running',local_times:{100:'2026/01/01 12:00:00'}}];
  h.requests[0].resolve({timeline_tag:'v1',timeline,queued_runs:5});await h.flush();
  await h.advance(1000);
  assert.equal(h.requests[1].headers['X-Pelican-Timeline'],'v1');
  h.requests[1].resolve({timeline_tag:'v1',queued_runs:4});await h.flush();
  assert.equal(h.states[1].timeline,timeline);
  assert.equal(h.states[1].queued_runs,4);
  assert.equal(h.live.date(100),'01/01 12:00');
  await h.advance(1000);
  h.requests[2].resolve({timeline_tag:'v2'});await h.flush();
  assert.deepEqual(h.errors,['retry']);
  assert.equal(h.states.length,2);
  await h.advance(1000);
  assert.equal(h.requests[3].headers['X-Pelican-Timeline'],'v1');
  h.requests[3].resolve({timeline_tag:'v2',timeline:[]});await h.flush();
  assert.equal(h.states[2].timeline.length,0);
  await h.advance(1000);
  h.requests[4].resolve({timeline});await h.flush();
  assert.equal(h.states[3].timeline,timeline,'older servers still supply a complete snapshot');
});

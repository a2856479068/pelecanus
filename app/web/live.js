// Both pages render fresh server snapshots. Cross-tab messages only invalidate;
// they never carry a guessed state or replace a response from the server.
window.PelicanLive = (() => {
  const localTimes = new Map();
  function rememberTimes(value) {
    if (!value || typeof value !== 'object') return value;
    for (const [key, label] of Object.entries(value.local_times || {})) {
      if (/^\d+$/.test(key) && typeof label === 'string' && /^\d{4}\/\d{2}\/\d{2} \d{2}:\d{2}:\d{2}$/.test(label)) {
        localTimes.delete(key);
        localTimes.set(key, label);
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (key !== 'local_times') rememberTimes(child);
    }
    // Bound memory when paging through years of history in a long-lived tab.
    while (localTimes.size > 20000) localTimes.delete(localTimes.keys().next().value);
    return value;
  }
  function date(seconds, full = false) {
    if (!seconds) return '—';
    const label = localTimes.get(String(Math.trunc(Number(seconds))));
    // Never silently use a browser timezone when talking to an older server.
    return label ? (full ? label : label.slice(5, 16)) : '时间待同步';
  }
  let snapshot, connected = false, receivedAt = 0, revision = 0;
  let pending, controller, timer, channel;
  let failures = 0;
  const pageId = globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}-page`;
  let presenceSequence=0, lastPresence=-Infinity, presencePending=false, pageLeaving=false, pageStream;
  async function presence() {
    if (!snapshot?.authenticated || !snapshot?.page_presence_required) {
      pageStream?.close(); pageStream=null;
      return;
    }
    if (pageLeaving) return;
    // The server confirms a held connection without waiting for JS timers in
    // background tabs. Native EventSource reconnects do not resume generation.
    if (snapshot.page_presence_transport === 'stream' && typeof globalThis.EventSource === 'function') {
      if (pageStream?.readyState === 2) { pageStream.close(); pageStream=null; }
      if (!pageStream) {
        try {
          pageStream=new EventSource(`/api/admin/page/events?page_id=${encodeURIComponent(pageId)}&sequence=${++presenceSequence}`);
        } catch {}
      }
      if (pageStream) return;
    }
    // Legacy browsers retain a bounded heartbeat with a longer server grace.
    if (presencePending || performance.now()-lastPresence < 10000) return;
    presencePending=true; lastPresence=performance.now();
    const timeoutController=new AbortController();
    const timeout=setTimeout(()=>timeoutController.abort(),5000);
    try {
      await fetch('/api/admin/page/presence', {method:'POST',credentials:'same-origin',cache:'no-store',
        headers:{'Content-Type':'application/json'}, signal:timeoutController.signal,
        body:JSON.stringify({page_id:pageId,sequence:++presenceSequence})});
    } catch {} finally { clearTimeout(timeout); presencePending=false; }
  }
  function leavePage() {
    pageLeaving=true;
    revision++;
    clearTimeout(timer);
    controller?.abort();
    pageStream?.close(); pageStream=null;
    if (!snapshot?.authenticated || !snapshot?.page_presence_required) return;
    const body=JSON.stringify({page_id:pageId,sequence:++presenceSequence});
    // pagehide covers closing, navigating away and the back/forward cache.
    // A short server grace period lets refresh/navigation register a new page.
    try {
      if (globalThis.navigator?.sendBeacon?.('/api/admin/page/leave',new Blob([body],{type:'application/json'}))) return;
    } catch {}
    void fetch('/api/admin/page/leave',{method:'POST',credentials:'same-origin',keepalive:true,
      headers:{'Content-Type':'application/json'},body}).catch(()=>{});
  }
  const listeners = [];
  try { channel = new BroadcastChannel('pelican-state-changed'); } catch {}
  const fresh = () => connected && performance.now() - receivedAt < 4000;
  function notifyError(error) {
    listeners.forEach(listener => {
      try { listener.error(error); } catch (failure) { console.error('Pelican status display failed', failure); }
    });
  }
  function errorMessage(error) {
    if (error?.kind === 'render') return '页面状态更新失败 · 请刷新页面';
    if (error?.kind === 'slow') return '状态同步稍慢 · 正在等待服务响应';
    if (error?.kind === 'retry') return '状态同步失败 · 正在自动重试';
    return '服务连接中断 · 正在自动重连';
  }
  function timelineKey(value) {
    return value.timeline_tag ?? JSON.stringify(value.timeline.map(r => [r.id,r.started,r.status,r.finished,r.favorite]));
  }
  async function readState(signal) {
    const previous = snapshot;
    const headers = {'X-Pelican-Timeline':previous?.timeline_tag || 'initial'};
    const response = await fetch('/api/state', {cache:'no-store', credentials:'same-origin', headers, signal});
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const value = await response.json();
    if (!Number.isFinite(value.server_time) || !value.settings) throw new Error('无效状态');
    // Only reuse a timeline explicitly confirmed by this response. No persisted state.
    const reuse = value.timeline_tag && !Array.isArray(value.timeline);
    if (reuse && (value.timeline_tag !== previous?.timeline_tag || !Array.isArray(previous.timeline))) {
      throw new Error('时间线版本不匹配');
    }
    signal?.throwIfAborted();
    rememberTimes(value);
    if (reuse) value.timeline = previous.timeline;
    return value;
  }
  async function refresh() {
    if (pageLeaving || pending || !listeners.length) return pending;
    clearTimeout(timer);
    const version = revision;
    const requestController = new AbortController();
    controller = requestController;
    // Mark old state as unconfirmed without declaring a slow response dead.
    const stale = setTimeout(() => {
      if (version === revision && !fresh()) notifyError({kind:'slow'});
    }, 4000);
    const abort = setTimeout(() => requestController.abort(), 10000);
    pending = (async () => {
      try {
        const value = await readState(requestController.signal);
        if (version !== revision) return;
        snapshot = value; connected = true; receivedAt = performance.now(); failures = 0;
        void presence();
        // A broken rendering callback is not a network disconnection.
        for (const listener of listeners) {
          try { listener.state(value); }
          catch (error) {
            console.error('Pelican state rendering failed', error);
            connected = false;
            notifyError({kind:'render'});
          }
        }
      } catch (error) {
        if (version === revision) {
          connected = false;
          failures++;
          notifyError({kind:failures === 1 ? 'retry' : 'offline', cause:error});
        }
      } finally {
        clearTimeout(abort);
        clearTimeout(stale);
        pending = null;
        if (!pageLeaving && version === revision) timer = setTimeout(refresh, 1000);
      }
    })();
    return pending;
  }
  async function invalidate(broadcast = true) {
    revision++;
    controller?.abort();
    if (broadcast) channel?.postMessage('refresh');
    // Wait for the superseded request's cleanup before taking the shared
    // polling slot. Concurrent invalidations can await the same new snapshot.
    if (pending) await pending;
    return refresh();
  }
  function accountChanged(broadcast = true) {
    if (broadcast) channel?.postMessage('account-changed');
    dispatchEvent(new Event('pelican-account-changed'));
    invalidate(false);
  }
  if (channel) channel.onmessage = event => event.data === 'account-changed' ? accountChanged(false) : invalidate(false);
  addEventListener('focus', () => invalidate(false));
  addEventListener('pagehide', leavePage);
  addEventListener('pageshow', () => {
    if (!pageLeaving) return;
    pageLeaving=false; lastPresence=-Infinity; invalidate(false);
  });
  addEventListener('visibilitychange', () => { if (!document.hidden) invalidate(false); });
  return {
    date,
    rememberTimes,
    timelineKey,
    start(state, error) { listeners.push({state, error}); void refresh(); },
    invalidate,
    accountChanged,
    fresh,
    errorMessage,
    // Live elapsed times use the time actually returned by the server. Never
    // keep advancing a fictional running timer after the connection is lost.
    now: () => fresh() ? snapshot.server_time : null,
    interval(seconds) {
      return seconds >= 60 && seconds % 60 === 0 ? `${seconds / 60} 分钟（${seconds} 秒）` : `${seconds} 秒`;
    }
  };
})();

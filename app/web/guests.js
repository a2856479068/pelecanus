window.PelicanGuests = (() => {
  const dialog = $('guest-dialog'), list = $('guest-results'), submit = $('run');
  const status = $('guest-refresh-status');
  let enabled = false, submitting = false, session;
  privacy.bind(document);

  function message(text, error = false) {
    $('form-message').textContent = text;
    $('form-message').classList.toggle('error', error);
  }
  function update(available) {
    enabled = Boolean(available);
    $('guest-open').hidden = $('guest-panel').hidden = !enabled;
    if (!enabled && dialog.open) dialog.close();
    submit.disabled = submitting || !enabled;
  }
  function release() {
    session?.controller.abort();
    clearInterval(session?.timer);
    session = null;
    list.replaceChildren();
    privacy.clear($('api-key'));
  }
  dialog.addEventListener('close', () => { if (!dialog.open) release(); });
  $('guest-open').onclick = () => {
    if (!enabled || dialog.open) return;
    const view = {controller:new AbortController(), jobs:new Set()};
    session = view;
    dialog.showModal();
    $('guest-count').textContent = '—';
    $('guest-empty').hidden = true;
    status.hidden = false;
    status.textContent = '正在读取访客结果…';
    view.timer = setInterval(() => refresh(view), 15000);
    void refresh(view);
  };

  async function refresh(view) {
    if (!view || session !== view || !dialog.open) return;
    if (view.loading) { view.pending = true; return; }
    view.loading = true;
    try {
      const results = await api('/api/guest/results?summary=1', undefined, {signal:view.controller.signal});
      if (session !== view || !dialog.open) return;
      PelicanUI.reconcileRows(list, results, null, render, (_, fresh) => fresh);
      $('guest-count').textContent = results.length;
      $('guest-empty').hidden = results.length > 0;
      status.hidden = true;
    } catch (error) {
      if (session !== view) return;
      status.textContent = `访客记录更新失败，${error.message}。稍后自动重试。`;
      status.hidden = false;
    } finally {
      view.loading = false;
      if (view.pending) { view.pending = false; void refresh(view); }
    }
  }

  $('guest-form').addEventListener('submit', async event => {
    event.preventDefault();
    if (submitting || !enabled || !event.target.reportValidity()) return;
    const values = {base_url:privacy.read($('base-url')), api_key:privacy.read($('api-key')),
      model:$('model').value.trim(), effort:$('effort').value, protocol:$('protocol').value,
      retry_count:Number($('guest-retries').value)};
    if (!values.base_url || !values.api_key) return message('请填写你自己的 API 地址和 API Key。', true);
    submitting = submit.disabled = true;
    submit.textContent = '正在提交…';
    message('正在提交独立生成任务…');
    try {
      const result = await api('/api/guest/run', values);
      message(`生成任务 #${result.id} 已提交`);
      if (dialog.open) {
        $('form-message').scrollIntoView({block:'nearest'});
        void refresh(session);
        void follow(result, session);
      }
    } catch (error) { message(error.message, true); }
    finally {
      values.base_url = values.api_key = '';
      privacy.clear($('api-key'));
      submitting = false;
      submit.disabled = !enabled;
      submit.textContent = '▷ 生成一次';
    }
  });

  async function follow(job, view) {
    if (!view || view.jobs.has(job.id) || !['queued','running'].includes(job.status)) return;
    const id = job.id;
    view.jobs.add(id);
    try {
      while (session === view && ['queued','running'].includes(job.status)) {
        await new Promise(resolve => setTimeout(resolve, 1000));
        if (session !== view || !dialog.open) return;
        job = await api(`/api/guest/results/${encodeURIComponent(id)}?summary=1`, undefined, {signal:view.controller.signal});
      }
    } catch {
      // The history read below also recovers an interrupted progress request.
    } finally {
      view.jobs.delete(id);
      void refresh(view);
    }
  }

  function render(result) {
    const id = escapeHTML(result.id);
    const path = '/api/guest/results/' + encodeURIComponent(result.id);
    const filename = result.filename || 'model.svg';
    const timing = result.status === 'queued' ? `排队中 · 第 ${result.queue_position || 1} 位` : formatDuration(result);
    return `<article class="guest-result" data-guest="${id}">
      <div class="guest-result-head"><strong>访客 #${id}</strong>${badge(result.status)}</div>
      <p>${date(result.submitted || result.started)} · ${escapeHTML(result.model)} · ${escapeHTML(result.effort)}</p>
      <p>API · ${escapeHTML(result.api_masked || '未记录')} · ${escapeHTML(result.protocol || '')}</p>
      <p>${timing}</p>
      ${result.error ? `<p class="guest-error">${escapeHTML(result.error)}</p>` : ''}
      ${result.has_html ? `<div class="html-preview detail-html guest-html">
        <iframe data-fit-preview src="${path}/html?preview=1" loading="lazy" sandbox="allow-scripts" title="访客生成的 HTML 动画"></iframe>
        </div><a href="${path}/html" download="${escapeHTML(filename.replace(/\.svg$/, '.html'))}">下载 HTML ↓</a>` : ''}
      ${result.has_svg ? `<button class="guest-preview" aria-label="查看本次生成的 SVG">
        <img loading="lazy" alt="本次生成的 SVG" src="${path}/svg"></button>
        <a class="guest-download" title="脚本动画请用浏览器单独打开 SVG" href="${path}/svg?download=1" download="${escapeHTML(filename)}">下载 SVG ↓</a>` : ''}
      <details><summary>原始输出</summary><pre>${escapeHTML(result.output || '请求尚未返回内容')}</pre></details>
    </article>`;
  }
  async function readResult(card) {
    const path = '/api/guest/results/' + encodeURIComponent(card.dataset.guest);
    const result = await api(path, undefined, {signal:session.controller.signal});
    if (dialog.open && card.isConnected) return result;
  }
  list.addEventListener('toggle', async event => {
    const details = event.target;
    if (!details.open || details.dataset.loaded) return;
    const pre = details.querySelector('pre');
    pre.textContent = '正在读取…';
    try {
      const result = await readResult(details.closest('[data-guest]'));
      if (!result) return;
      pre.textContent = result.output || '请求尚未返回内容';
      if (result.output) details.dataset.loaded = 'true';
    } catch (error) { pre.textContent = error.message; }
  }, true);
  list.addEventListener('click', async event => {
    const preview = event.target.closest('.guest-preview');
    if (!preview) return;
    try {
      const result = await readResult(preview.closest('[data-guest]'));
      if (result) PelicanDetails.guest(result, preview.querySelector('img').src);
    } catch (error) { if (preview.isConnected) message(error.message, true); }
  });
  return {update};
})();

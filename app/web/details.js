window.PelicanDetails = (() => {
  const dialog = $('detail-dialog'), title = $('detail-title'), body = $('detail-body');
  const pager = dialog.querySelector('.detail-pager');
  const previous = $('detail-prev'), next = $('detail-next');
  let ids = [], current = null, controller, probeRequest;

  function clear() {
    controller?.abort();
    probeRequest?.abort();
    controller = probeRequest = current = null;
    delete body.dataset.runId;
    body.replaceChildren();
    body.removeAttribute('aria-busy');
    pager.hidden = true;
    dialog.scrollTop = 0;
  }
  function close() {
    if (dialog.open) dialog.close();
    clear();
    ids = [];
  }
  $('close-detail').onclick = close;
  dialog.addEventListener('close', () => { if (!dialog.open) close(); });

  function begin(label) {
    clear();
    title.textContent = label;
    if (!dialog.open) dialog.showModal();
  }
  function step(delta) {
    const index = ids.indexOf(Number(body.dataset.runId));
    if (index >= 0 && ids[index + delta]) void load(ids[index + delta]);
  }
  previous.onclick = () => step(-1);
  next.onclick = () => step(1);
  dialog.addEventListener('keydown', event => {
    if (pager.hidden || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
        event.shiftKey || event.isComposing || event.target.closest('pre, input, textarea, select')) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    step(event.key === 'ArrowLeft' ? -1 : 1);
  });

  function show(id, rows = []) {
    // Freeze the page order. A new run appearing at the top must not move the
    // reader's next/previous target while the detail dialog is open.
    ids = rows.map(row => row.id);
    return load(id);
  }
  async function load(id) {
    const focus = document.activeElement;
    begin('正在读取作品…');
    body.dataset.runId = String(id);
    body.setAttribute('aria-busy', 'true');
    const position = ids.indexOf(id);
    if (ids.length > 1 && position >= 0) {
      pager.hidden = false;
      previous.disabled = position === 0;
      next.disabled = position === ids.length - 1;
      $('detail-position').textContent = `${position + 1} / ${ids.length}`;
      if (focus === previous || focus === next) {
        (focus.disabled ? focus === previous ? next : previous : focus).focus({preventScroll:true});
      }
    }
    const request = new AbortController();
    controller = request;
    try {
      const run = await api(`/api/runs/${id}`, undefined, {signal:request.signal});
      if (controller !== request || !dialog.open) return;
      if (run.id !== id) throw new Error('作品编号不匹配');
      current = run;
      render(run);
    } catch (error) {
      if (controller !== request || !dialog.open) return;
      title.textContent = error.status === 404 ? '记录已不存在' : '无法读取记录';
      body.textContent = error.message;
      if (error.status !== 404) {
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'button';
        retry.textContent = '重新读取';
        retry.onclick = () => load(id);
        body.append(' ', retry);
      }
    } finally {
      if (controller === request) body.removeAttribute('aria-busy');
    }
  }

  function section(label, content) {
    const details = document.createElement('details');
    const summary = document.createElement('summary'), pre = document.createElement('pre');
    summary.textContent = label;
    pre.textContent = content;
    details.append(summary, pre);
    body.append(details);
  }

  function render(r) {
    const html = `/api/runs/${r.id}/html`;
    const source = {manual:'手动生成', retry:'失败重试', scheduled:'定时生成'}[r.source] || '历史记录';
    const protocol = r.protocol === 'codex' ? '本机 Codex' : r.protocol === 'responses' ? 'Responses' : 'Chat Completions';
    const label = r.account_label || (r.protocol === 'codex' ? '账号未记录' : 'API 节点');
    const filename = (r.filename || 'pelican.svg').replace(/\.svg$/, '.html');
    const preview = r.has_html
      ? `<div class="html-preview detail-html"><iframe data-fit-preview src="${html}?preview=1" sandbox="allow-scripts" title="模型生成的 HTML 动画"></iframe></div>`
      : r.has_svg ? `<img class="detail-image" id="detail-image" src="/api/runs/${r.id}/svg" alt="模型生成的 SVG 动画">` : '';
    title.textContent = `${preview ? '作品' : '记录'} #${r.id} · ${date(r.started)}`;
    body.innerHTML = `${preview}${probeLine(r.probe, true)}
      <div class="detail-meta">
        ${badge(r.status)}
        <span>提示词 · ${escapeHTML(r.prompt_name || '历史提示词')}</span>
        <span>${r.group_name ? '循环组' : '历史配置'} · ${escapeHTML(r.group_name || r.node_name || '历史记录')}</span>
        <span>${escapeHTML(r.model)} / ${escapeHTML(r.effort)}</span>
        <span>${protocol}</span>
        ${adminAuthenticated ? `<span>${escapeHTML(label)}</span>` : ''}
        <span data-live-duration="${r.id}">${formatDuration(r)}</span>
        <span>${source} #${r.id}</span>
      </div>
      ${r.error ? `<p class="detail-error">${escapeHTML(r.error)}</p>` : ''}
      <div class="detail-actions">
        ${r.has_html ? `<a class="button secondary" href="${html}" target="_blank" rel="noopener">打开原尺寸 HTML ↗</a>
          <a class="button secondary" href="${html}" download="${escapeHTML(filename)}">下载 HTML ↓</a>` : ''}
        ${svgDownload(r)}${favoriteButton(r)}
        <button class="button delete-run" id="delete-detail" ${adminAuthenticated ? '' : 'hidden'}
          type="button" ${!selectableRun(r) ? 'disabled' : ''}>${r.favorite ? '已收藏 · 不可删除' : '删除作品和记录'}</button>
      </div>
      <p class="form-message" id="detail-notice" role="status"></p>`;
    $('delete-detail').onclick = () => askDelete(r.id);
    section('原始输出', r.output || '请求尚未返回内容');
    section('本轮实际提示词', r.prompt || '');
    section('请求信息与用量', JSON.stringify({api:r.base_url, requested_model:r.model, returned_model:r.returned_model,
      effort:r.effort, protocol:r.protocol, usage:r.usage}, null, 2));
    if (r.has_svg) body.insertAdjacentHTML('beforeend',
      '<p class="field-note">下载的 SVG 如含脚本动画，请用浏览器单独打开。作为普通图片预览时可能不播放动画。</p>');
  }

  body.addEventListener('click', event => {
    const button = event.target.closest('[data-favorite-run]');
    if (button && current) void toggleFavorite(current.id, !current.favorite);
  });

  function favorite(id, value) {
    if (id !== current?.id || value === current.favorite || !adminAuthenticated) return;
    current.favorite = value;
    const button = body.querySelector('[data-favorite-run]');
    if (button) button.outerHTML = favoriteButton(current);
    $('delete-detail').disabled = !selectableRun(current);
    $('delete-detail').textContent = value ? '已收藏 · 不可删除' : '删除作品和记录';
  }

  function syncState(value) {
    if (!current || !dialog.open) return;
    const run = value.timeline.find(r => r.id === current.id);
    if (!run) return;
    if (run.status !== current.status && ['running','queued'].includes(current.status)) void load(current.id);
    else if (run.started === current.started && typeof run.favorite === 'boolean') favorite(run.id, run.favorite);
  }
  function updateProbe(run) {
    if (!current || current.id !== run.id || current.started !== run.started || run.probe?.overall === 'pending') return;
    const slot = body.querySelector('.probe-slot');
    if (slot) slot.outerHTML = probeLine(run.probe, true);
    current.probe = run.probe;
  }
  function syncList(rows) {
    if (!current || !dialog.open) return;
    const run = rows.find(row => row.id === current.id && row.started === current.started);
    if (typeof run?.favorite === 'boolean') favorite(run.id, run.favorite);
    if (!adminAuthenticated || current.probe?.overall !== 'pending') return;
    if (run) return updateProbe(run);
    if (probeRequest) return;
    const request = new AbortController();
    probeRequest = request;
    api(`/api/runs/${current.id}`, undefined, {signal:request.signal}).then(updateProbe).catch(() => {})
      .finally(() => { if (probeRequest === request) probeRequest = null; });
  }

  function slot(start, group) {
    if (group.length === 1) return show(group[0].id);
    begin(`${date(start)} · ${group.length} 次生成`);
    if (!group.length) {
      body.innerHTML = '<p class="empty-slot">这个时段没有生成记录。</p>';
      return;
    }
    for (const r of group) {
      const button = document.createElement('button');
      button.className = 'history-row';
      button.dataset.run = r.id;
      const source = r.source === 'manual' ? '手动' : r.source === 'retry' ? '重试' : '定时';
      button.innerHTML = `<span>${date(r.started)} · ${source} · ${escapeHTML(r.model)} · ${formatDuration(r)}</span>${badge(r.status)}`;
      button.onclick = () => show(r.id, group);
      body.append(button);
    }
  }
  function guest(result, url) {
    begin(`访客 #${result.id} · SVG`);
    body.innerHTML = `<img class="detail-image" src="${escapeHTML(url)}" alt="本次生成的 SVG">
      <p class="field-note">API · ${escapeHTML(result.api_masked || '未记录')}</p>`;
    section('原始输出', result.output || '');
    body.querySelector('details').open = true;
  }
  return {show, slot, guest, close, favorite, syncState, syncList};
})();

window.PelicanRecords = (() => {
  let busy = false, testingState = null, runHistory = [], liveSignature = '';
  let shownFilters = null, historyController, historyRetryTimer, renderedAccount;
  let historyPage = 1, historyPages = 1, historyTotal = 0, historyLoading = false, historySelecting = false, historySequence = 0, historySearchTimer;
  const selectedHistory = new Set();
  function updateDatabaseState() {
    $('database-reset').disabled = !PelicanLive.fresh() || busy || Boolean(testingState?.running || testingState?.preparing || testingState?.stopping);
  }
  async function action(fn) {
    if (busy) return;
    busy = true; updateHistorySelection(); updateDatabaseState();
    try { await fn(); }
    catch (error) { historyMessage(error.message, true); }
    finally { busy = false; updateHistorySelection(); updateDatabaseState(); }
  }
  const dateTime = value => PelicanLive.date(value);
  function historyQuery(page = historyPage) {
    return new URLSearchParams({page, status:$('history-status').value, account:$('history-account').value,
      model:$('history-model').value, group:$('history-group').value, prompt:$('history-prompt').value, period:$('history-period').value, favorite:$('history-favorite').value, search:$('history-search').value.trim()});
  }
  function historyMessage(text, error = false) {
    $('history-message').textContent = text;
    $('history-message').classList.toggle('error', error);
  }
  function readStatus(text = '', error = false) {
    const status = $('history-refresh-status');
    status.textContent = text;
    status.hidden = !text;
    status.classList.toggle('error', error);
  }
  function matchesFilters() {
    return shownFilters === historyQuery(1).toString();
  }
  function historyOptions(id, items) {
    const select = $(id), current = select.value;
    if (!items.some(item => item.value === current)) items.push({value:current, label:select.selectedOptions[0]?.textContent || current});
    const signature = JSON.stringify(items);
    if (select.dataset.signature === signature) return;
    select.dataset.signature = signature;
    select.replaceChildren(...items.map(item => new Option(item.label, item.value)));
    select.value = current;
  }
  function recordDuration(run) {
    if (!run.started || (!run.finished && run.status !== 'running')) return '—';
    const end = run.finished || PelicanLive.now();
    if (end == null) return '待同步';
    const seconds = Math.max(0, end - run.started);
    return seconds < 60 ? `${seconds.toFixed(1)} 秒` : `${Math.floor(seconds / 60)} 分 ${Math.floor(seconds % 60)} 秒`;
  }
  function updateHistorySelection() {
    const available = runHistory.filter(run => !run.favorite && !['running','queued'].includes(run.status));
    const here = available.filter(run => selectedHistory.has(run.id)).length;
    const matching = matchesFilters();
    const blocked = busy || !matching || historySelecting;
    $('admin-run-history').hidden = !matching;
    $('admin-run-history').setAttribute('aria-busy', String(historyLoading));
    $('history-select-page').checked = available.length > 0 && here === available.length;
    $('history-select-page').indeterminate = here > 0 && here < available.length;
    $('history-select-page').disabled = blocked || !available.length;
    $('history-select-all').disabled = blocked || !historyTotal;
    $('history-clear').disabled = blocked || !selectedHistory.size;
    $('history-delete').disabled = blocked || !selectedHistory.size;
    $('history-delete').textContent = selectedHistory.size ? `删除所选（${selectedHistory.size}）` : '删除所选';
    const elsewhere = selectedHistory.size - here;
    $('history-batch').disabled = blocked;
    $('history-selection').textContent = `已选 ${selectedHistory.size} 项${elsewhere > 0 ? `（其他页 ${elsewhere} 项）` : ''}`;
    $('history-total').textContent = matching ? historyTotal : '';
    $('records-content').querySelector('.gallery-pagination').hidden = !matching || historyPages <= 1;
    $('history-page').textContent = `第 ${historyPage} / ${historyPages} 页 · 共 ${historyTotal} 条`;
    $('history-previous').disabled = blocked || historyLoading || historyPage <= 1;
    $('history-next').disabled = blocked || historyLoading || historyPage >= historyPages;
    $('history-refresh').disabled = busy || historySelecting || historyLoading;
    $('records-content').querySelectorAll('[data-select-history]').forEach(input => {
      input.checked = selectedHistory.has(Number(input.dataset.selectHistory));
      input.disabled = blocked || !available.some(run => run.id === Number(input.dataset.selectHistory));
      input.closest('tr').classList.toggle('selected', input.checked);
    });
    document.querySelectorAll('#admin-run-history [data-delete-run], #admin-run-history [data-retry], #admin-run-history [data-favorite-run]').forEach(button => {
      button.disabled = blocked || (button.hasAttribute('data-delete-run') && Boolean(runHistory.find(run => run.id === Number(button.dataset.deleteRun))?.favorite)) || (button.hasAttribute('data-retry') && Boolean(testingState?.running || testingState?.preparing || testingState?.stopping));
    });
  }
  function renderHistoryRow(run) {
    const account = run.protocol !== 'codex' ? 'API 节点' : run.account_label || '账号未记录';
    const current = run.account_fingerprint && run.account_fingerprint === codexFingerprint;
    const inProgress = ['running','queued'].includes(run.status);
    const provider = run.protocol === 'codex' ? '本机 Codex' : run.protocol === 'responses' ? 'Responses' : 'Chat Completions';
    const source = ({manual:'手动测试', scheduled:'定时测试', retry:'失败重试'})[run.source] || '历史记录';
    const group = escapeHTML(run.group_name || '历史配置');
    const prompt = escapeHTML(run.prompt_name || '历史提示词');
    const identity = escapeHTML(account);
    const favorite = !inProgress ? `<button class="button favorite-button" data-favorite-run="${run.id}" aria-pressed="${Boolean(run.favorite)}" aria-label="${run.favorite ? '取消收藏' : '收藏'}记录 #${run.id}">${run.favorite ? '★' : '☆'}</button>` : '';
    const actions = inProgress ? '' : `<details class="dropdown">
      <summary class="button" aria-label="记录 #${run.id} 更多操作">•••</summary>
      <div data-menu>
        ${run.has_svg ? `<a class="button" href="/api/runs/${run.id}/svg?download=1" download="${escapeHTML(run.filename)}" title="脚本动画请用浏览器单独打开 SVG">下载 SVG</a>
        <button class="button" data-gif-run="${run.id}">下载 GIF（微信）</button>` : ''}
        <button class="button delete-art-button" data-delete-run="${run.id}" ${run.favorite ? 'disabled' : ''}>${run.favorite ? '已收藏 · 不可删除' : '删除记录'}</button>
      </div>
    </details>`;
    return `<tr>
      <td class="record-id"><label class="record-check"><input type="checkbox" data-select-history="${run.id}" aria-label="选择记录 #${run.id}" ${inProgress || run.favorite ? 'disabled' : ''}><b>#${run.id}</b></label><time>${dateTime(run.started)}</time></td>
      <td class="record-owner"><span title="${identity}">${identity}</span>${current ? '<small>已同步账号</small>' : ''}</td>
      <td class="record-model"><b title="${escapeHTML(run.model)}">${escapeHTML(run.model)}</b><small>${escapeHTML(run.effort)} · ${provider}</small></td>
      <td class="record-source"><span title="${group}">${group}</span><small title="${prompt}">${prompt}</small></td>
      <td class="record-result"><span class="badge ${escapeHTML(run.status)}">${escapeHTML(labels[run.status] || run.status)}</span>
        <small data-history-duration="${run.id}">${inProgress ? '已耗时' : '耗时'} ${recordDuration(run)}</small>
        ${run.error ? `<details class="record-error"><summary>失败原因</summary><p>${escapeHTML(run.error)}</p></details>` : ''}
      </td>
      <td class="record-tools"><div class="record-actions">
        <button class="button" data-history-detail="${run.id}">${run.has_html || run.has_svg ? '查看作品' : '查看记录'}</button>
        ${run.status === 'error' ? `<button class="button" data-retry="${run.id}" title="将发起一次新请求">重试</button>` : ''}
        ${favorite}${actions}
        <button class="button record-expand" aria-expanded="false" aria-controls="meta-${run.id}">展开信息</button>
      </div>
      <p class="mobile-meta" id="meta-${run.id}" hidden>账号 · ${identity}${current ? '（已同步）' : ''}<br>循环组 · ${group}<br>提示词 · ${prompt}<br>来源 · ${source} · ${escapeHTML(run.node_name || '历史节点')}</p></td>
    </tr>`;
  }
  function updateRow(old, fresh) {
    if (old.querySelector('.record-expand').getAttribute('aria-expanded') === 'true') {
      const button = fresh.querySelector('.record-expand');
      button.setAttribute('aria-expanded', 'true');
      button.textContent = '收起信息';
      fresh.querySelector('.mobile-meta').hidden = false;
    }
    if (old.querySelector('.record-error[open]')) fresh.querySelector('.record-error')?.setAttribute('open', '');
    return fresh;
  }
  function renderRows() {
    const table = $('history-rows').closest('table');
    const empty = $('history-empty');
    table.hidden = !runHistory.length;
    empty.hidden = Boolean(runHistory.length);
    if (!empty.hidden) {
      const filtered = Boolean($('records-content').querySelector('.filter-chips button'));
      empty.querySelector('span').textContent = filtered ? '没有符合筛选条件的生成记录。' : '暂无生成记录';
      empty.querySelector('button').hidden = !filtered;
    }
    PelicanUI.reconcileRows($('history-rows'), runHistory, codexFingerprint, renderHistoryRow, updateRow);
    renderedAccount = codexFingerprint;
    updateHistorySelection();
  }
  async function refreshRuns(page = historyPage) {
    if (!adminAuthenticated) return;
    clearTimeout(historyRetryTimer);
    historyRetryTimer = null;
    historyController?.abort();
    historyController = new AbortController();
    const sequence = ++historySequence;
    historyLoading = true; updateHistorySelection();
    if (!matchesFilters()) readStatus('正在读取生成记录…');
    try {
      const signature = testingState ? PelicanLive.timelineKey(testingState) : '';
      const fresh = await api(`/api/admin/runs?${historyQuery(page)}`, undefined, {signal:historyController.signal});
      if (sequence !== historySequence || !adminAuthenticated) return;
      if (![fresh.items, fresh.accounts, fresh.models, fresh.groups].every(Array.isArray)) throw new Error('记录数据格式无效');
      runHistory = fresh.items;
      historyPage = fresh.page; historyPages = fresh.pages; historyTotal = fresh.total;
      historyOptions('history-account', [{value:'all',label:'全部账号'}, ...fresh.accounts.map(account => ({value:account.value,label:`${account.label}（${account.count} 条）`})), {value:'unknown',label:'账号未记录'}, {value:'api',label:'API 节点'}]);
      historyOptions('history-model', [{value:'all',label:'全部模型'}, ...fresh.models.map(model => ({value:model,label:model}))]);
      historyOptions('history-prompt', [{value:'',label:'全部提示词'}, ...(fresh.prompts || []).map(name => ({value:name,label:name}))]);
      historyOptions('history-group', [{value:'all',label:'全部循环组'}, {value:'single',label:'未分组的历史记录'}, ...fresh.groups.map(group => ({value:group,label:group}))]);
      runHistory.filter(run => run.favorite || ['running','queued'].includes(run.status)).forEach(run => selectedHistory.delete(run.id));
      PelicanUI.renderFilters();
      shownFilters = historyQuery(1).toString();
      renderRows(); updateDatabaseState();
      PelicanDetails.syncList(runHistory);
      liveSignature = signature;
      readStatus();
    } catch (error) {
      if (sequence !== historySequence || !adminAuthenticated) return;
      const retained = matchesFilters() && runHistory.length ? '当前显示上次读取的记录。' : '';
      readStatus(`记录更新失败，${error.message}。${retained}正在自动重试。`, true);
      historyRetryTimer = setTimeout(() => {
        historyRetryTimer = null;
        if (sequence === historySequence && !$('records-content').hidden) void refreshRuns(page);
      }, 2000);
    } finally {
      if (sequence === historySequence) {
        historyController = null;
        historyLoading = false;
        updateHistorySelection();
      }
    }
  }
  async function deleteHistory(ids) {
    const account = $('history-account').value;
    if (busy || !ids.length || !await PelicanUI.confirmAction('删除所选记录？',
      `将永久移除选中的 ${ids.length} 条记录及其画廊作品，无法撤销。`, '确认删除')) return;
    if (account !== $('history-account').value) return;
    await action(async () => {
      let deleted = 0;
      try {
        await deleteBatches(ids, account, count => {
          deleted = count;
          historyMessage(`已删除 ${deleted} / ${ids.length} 项…`);
        });
        historyMessage(`已删除 ${deleted} 项作品及对应记录。`);
      } catch (error) {
        historyMessage(`已删除 ${deleted} 项。${error.message}。未删除的选择已保留。`, true);
      } finally { await refreshRuns(); }
    });
  }
  function applyHistoryFilters() {
    clearTimeout(historySearchTimer);
    selectedHistory.clear();
    historyPage = 1;
    historyMessage('');
    void refreshRuns(1);
  }
  ['history-status','history-account','history-model','history-group','history-prompt','history-period','history-favorite'].forEach(id => $(id).addEventListener('change', applyHistoryFilters));
  $('history-search').addEventListener('input', () => {
    clearTimeout(historySearchTimer);
    historySequence++;
    historyController?.abort();
    selectedHistory.clear();
    historyLoading = true; updateHistorySelection();
    if (!matchesFilters()) readStatus('正在搜索…');
    historySearchTimer = setTimeout(applyHistoryFilters, 300);
  });
  $('history-refresh').addEventListener('click', () => refreshRuns());
  async function turnPage(step) {
    const from = historyPage;
    await refreshRuns(from + step);
    if (historyPage !== from && matchesFilters()) PelicanUI.focusPage($('records-content'), '[data-history-detail]');
  }
  $('history-previous').onclick = () => turnPage(-1);
  $('history-next').onclick = () => turnPage(1);
  $('history-select-page').addEventListener('change', event => {
    runHistory.filter(run => !run.favorite && !['running','queued'].includes(run.status)).forEach(run => event.target.checked ? selectedHistory.add(run.id) : selectedHistory.delete(run.id));
    historyMessage('');
    updateHistorySelection();
  });
  $('admin-run-history').addEventListener('change', event => {
    const input = event.target.closest('[data-select-history]');
    if (!input || busy || !matchesFilters() || historySelecting) return;
    input.checked ? selectedHistory.add(Number(input.dataset.selectHistory)) : selectedHistory.delete(Number(input.dataset.selectHistory));
    historyMessage('');
    updateHistorySelection();
  });
  $('history-clear').addEventListener('click', () => { selectedHistory.clear(); historyMessage(''); updateHistorySelection(); });
  $('history-select-all').addEventListener('click', async () => {
    if (busy || historySelecting) return;
    historySelecting = true; updateHistorySelection();
    const query = historyQuery(1), signature = query.toString();
    const version = sessionVersion;
    query.set('selection', '1');
    try {
      const result = await api(`/api/admin/runs?${query}`);
      if (version !== sessionVersion || !adminAuthenticated) return;
      if (historyQuery(1).toString() !== signature) throw new Error('筛选已更改，请重新全选');
      selectedHistory.clear(); result.ids.forEach(id => selectedHistory.add(id));
      historyMessage(`已跨页选择 ${result.total} 项，跳过生成中和收藏作品。`);
    } catch (error) { historyMessage(error.message, true); }
    finally { historySelecting = false; updateHistorySelection(); }
  });
  $('history-delete').addEventListener('click', () => deleteHistory([...selectedHistory]));
  $('database-reset').addEventListener('click', async () => {
    if (busy || testingState?.running || testingState?.preparing || testingState?.stopping) return;
    if (!await PelicanUI.confirmAction('清空所有生成数据？',
      '永久清空所有账号的作品、原始输出、访客结果和统计，并暂停循环。保留配置与用量账本。', '确认清空')) return;
    if (busy || testingState?.running || testingState?.preparing || testingState?.stopping) return;
    busy = true;
    historySequence++;
    historyController?.abort();
    clearTimeout(historySearchTimer);
    clearTimeout(historyRetryTimer);
    historyRetryTimer = null;
    historyLoading = false;
    updateDatabaseState(); updateHistorySelection();
    $('database-message').textContent = '正在初始化生成数据…';
    $('database-message').classList.remove('error');
    try {
      const result = await api('/api/admin/database/reset', {confirm:'RESET_GENERATION_DATA'});
      selectedHistory.clear(); selectedRuns.clear(); historyPage = 1;
      await refresh(1);
      $('history-search').value = '';
      $('history-prompt').value = '';
      for (const id of ['history-status','history-account','history-model','history-group','history-period','history-favorite']) $(id).value = 'all';
      await refreshRuns(1);
      historyMessage('生成记录与统计已初始化。');
      $('database-message').textContent = `已清空 ${result.deleted_runs} 条生成记录、${result.deleted_images} 张图片、${result.deleted_guest_results} 条访客结果及 ${result.deleted_outcomes} 条请求统计。${result.compacted ? '数据库空间已整理。' : '数据库内容已清空，空间整理未完成。'}`;
    } catch (error) {
      $('database-message').textContent = error.message;
      $('database-message').classList.add('error');
    } finally {
      busy = false;
      updateDatabaseState(); updateHistorySelection();
    }
  });
  $('admin-run-history').addEventListener('click', async event => {
    const detail = event.target.closest('[data-history-detail]');
    if (detail) return PelicanDetails.show(Number(detail.dataset.historyDetail), runHistory);
    const favoriteButton = event.target.closest('[data-favorite-run]');
    if (favoriteButton) {
      if (busy || !matchesFilters() || historySelecting) return;
      const id = Number(favoriteButton.dataset.favoriteRun);
      const favorite = favoriteButton.getAttribute('aria-pressed') !== 'true';
      return action(async () => {
        await api(`/api/admin/runs/${id}/favorite`, {favorite});
        if (favorite) { selectedHistory.delete(id); selectedRuns.delete(id); }
        await refreshRuns();
        historyMessage(favorite ? '已收藏，取消收藏前不能删除。' : '已取消收藏，现在可以删除。');
      });
    }

    const deleteButton = event.target.closest('[data-delete-run]');
    if (deleteButton) return deleteHistory([Number(deleteButton.dataset.deleteRun)]);
    const button = event.target.closest('[data-retry]');
    if (!button || busy) return;
    if (!confirm(`重试 #${button.dataset.retry} 会发起新的生成请求并消耗额度，确认继续？`)) return;
    action(async () => {
      const result = await api(`/api/admin/runs/${button.dataset.retry}/retry`, {});
      await refreshRuns();
      historyMessage(`已创建失败请求重试 #${result.id}。`);
    });
  });


  function open() {
    if (!adminAuthenticated || $('records-content').hidden || historyLoading || historySelecting || busy) return;
    void refreshRuns();
  }
  function changed(removedIds = []) {
    for (const id of removedIds) selectedHistory.delete(id);
    liveSignature = '';
    open();
  }
  function update(value) {
    testingState = value;
    if (!adminAuthenticated) return;
    updateDatabaseState();
    if ($('records-content').hidden) return;
    if (PelicanLive.timelineKey(value) !== liveSignature && !historyRetryTimer) open();
    else if (renderedAccount !== codexFingerprint && matchesFilters()) renderRows();
    else updateHistorySelection();
    for (const element of $('records-content').querySelectorAll('[data-history-duration]')) {
      const id = Number(element.dataset.historyDuration);
      const run = value.timeline.find(r => r.id === id);
      if (run?.status === 'running') element.textContent = '已耗时 ' + recordDuration(run);
    }
  }
  function offline() {
    updateDatabaseState();
    for (const element of $('records-content').querySelectorAll('[data-history-duration]')) {
      if (testingState?.timeline.find(run => run.id === Number(element.dataset.historyDuration))?.status === 'running') element.textContent = '耗时待同步';
    }
  }
  function clear() {
    historySequence++;
    clearTimeout(historySearchTimer);
    clearTimeout(historyRetryTimer);
    historyRetryTimer = shownFilters = renderedAccount = null;
    historyController?.abort();
    readStatus();
    selectedHistory.clear();
    historyPage = historyPages = 1;
    historyTotal = 0;
    historyLoading = false;
    runHistory = [];
    liveSignature = '';
    const view = $('records-content');
    PelicanUI.setBatch(view, false);
    $('history-rows').replaceChildren();
    $('history-rows').closest('table').hidden = true;
    $('history-empty').hidden = true;
    $('history-total').textContent = '';
    $('history-search').value = '';
    for (const el of view.querySelectorAll('select')) {
      el.selectedIndex = 0;
      if (el.dataset.signature) {
        el.replaceChildren(el.options[0]);
        delete el.dataset.signature;
      }
    }
    historyMessage('');
    PelicanUI.renderFilters();
  }
  setInterval(() => {
    if (!testingState?.timeline_tag || $('history-period').value !== 'all') open();
  }, 5000);
  return {open, changed, update, offline, clear};
})();

let records = [], galleryPage = 1, galleryPages = 1, galleryTotal = 0, polling = false;
let liveRecordSignature = '', displayedRecordSignature = null, galleryRefreshPromise, queuedGalleryPage = null, galleryRetryTimer = null;
let timelineSignature;
const narrowPicker = matchMedia('(max-width:379px)');
narrowPicker.addEventListener('change', () => { if (state) renderTimeline(); });
function selectSlot(index, focus = false) {
  const buttons = $('timeline').children;
  if (!buttons.length) return;
  const selected = Math.max(0, Math.min(index, buttons.length - 1));
  Array.from(buttons).forEach((button, i) => {
    button.tabIndex = i === selected ? 0 : -1;
    button.setAttribute('aria-current', String(i === selected));
  });
  $('slot-picker').value = String(selected);
  $('slot-picker').title = buttons[selected].title;
  $('slot-open').setAttribute('aria-description', buttons[selected].title);
  $('slot-open').dataset.count = buttons[selected].dataset.count;
  $('slot-prev').disabled = selected === 0;
  $('slot-next').disabled = $('slot-latest').disabled = selected === buttons.length - 1;
  if (focus) buttons[selected].focus();
}
document.getElementById('timeline').addEventListener('keydown', event => {
  const current = Number(event.target.dataset.slot);
  const keys = {ArrowLeft:current-1, ArrowRight:current+1, Home:0, End:49};
  if (Object.hasOwn(keys, event.key)) { event.preventDefault(); selectSlot(keys[event.key], true); }
});
document.getElementById('slot-picker').onchange = event => selectSlot(Number(event.target.value));
document.getElementById('slot-prev').onclick = () => selectSlot(Number($('slot-picker').value) - 1);
document.getElementById('slot-next').onclick = () => selectSlot(Number($('slot-picker').value) + 1);
document.getElementById('slot-latest').onclick = () => selectSlot(49);
document.getElementById('slot-open').onclick = () => $('timeline').children[$('slot-picker').value]?.click();

function renderTimeline() {
  const minutes = 30;
  const interval = minutes * 60;
  const end = (Math.floor(state.server_time / interval) + 1) * interval;
  const signature = [end, narrowPicker.matches, PelicanLive.timelineKey(state)].join(':');
  if (signature === timelineSignature) return;
  const count = 86400 / interval + Number(state.timeline.some(r => r.started < end - 86400));
  const first = end - count * interval, buckets = Array.from({length:count}, () => []);
  for (const run of state.timeline) buckets[Math.floor((run.started-first) / interval)]?.push(run);
  $('timeline-summary').textContent = `共 ${count} 个时段`;
  $('timeline-interval').textContent = `每格 ${minutes} 分钟`;
  $('timeline').style.gridTemplateColumns = `repeat(${count}, minmax(0, 1fr))`;
  const prev = $('timeline').querySelector('button[tabindex="0"]');
  const hadFocus = prev && document.activeElement === prev;
  const follow = !prev || (!hadFocus && prev === $('timeline').lastElementChild);
  const fragments = document.createDocumentFragment(), options = [];
  for (let i = 0; i < count; i++) {
    const start = end - (count - i) * interval;
    const group = buckets[i];
    const status = ['running', 'error', 'cancelled', 'success'].find(s => group.some(r => r.status === s)) || 'empty';
    const button = document.createElement('button');
    button.className = status;
    button.title = `${date(start)} · ${group.length} 次请求 · ${labels[status] || '无记录'}`;
    button.setAttribute('aria-label', button.title + '，查看详情');
    button.dataset.slot = i;
    button.dataset.start = start;
    button.dataset.count = group.length + ' 次';
    const label = date(start);
    const option = new Option(narrowPicker.matches ? label : label + ' · ' + button.dataset.count, i);
    option.title = button.title;
    options.unshift(option);
    button.addEventListener('click', () => { selectSlot(i); PelicanDetails.slot(start, group); });
    fragments.append(button);
  }
  $('timeline').replaceChildren(fragments);
  $('slot-picker').replaceChildren(...options);
  selectSlot(follow ? count-1 : (Number(prev.dataset.start)-first)/interval, hadFocus);
  timelineSignature = signature;
}

const probeLabels = {ok:'正常', degraded:'疑似降智', error:'检测异常', pending:'检测中'};
function renderProbeStats(probe, enabled) {
  const panel = $('probe-stats');
  const visible = probe && (enabled || Object.keys(probeLabels).some(key => probe[key] > 0));
  const signature = visible ? JSON.stringify(probe) : '';
  if (panel.dataset.signature === signature) return;
  panel.hidden = $('probe-summary').hidden = !visible;
  panel.dataset.signature = signature;
  const rate = visible && Number.isFinite(probe.rate) ? probe.rate : null;
  $('probe-summary-rate').innerHTML = rate === null ? '—' : `${rate}<small>%</small>`;
  $('probe-rate-meter').style.width = `${rate ?? 0}%`;
  $('probe-rate').textContent = rate === null ? '—' : rate + '%';
  $('probe-counts').innerHTML = visible ? Object.entries(probeLabels).map(([key, label]) =>
    `<div><dt>${label}</dt><dd>${Number(probe[key] || 0)}</dd></div>`).join('') : '';
}

function probeLine(probe, detail = false) {
  if (!adminAuthenticated || !probe) return '';
  const status = Object.hasOwn(probeLabels, probe.overall) ? probe.overall : 'error';
  const label = status === 'pending' ? '检测中…' : probeLabels[status];
  const format = value => Number.isFinite(value) ? (Number.isInteger(value) ? value.toFixed(1) : String(value)) : '—';
  const title = 'gpt-6.3-astra · low · ' + (probe.summary || label);
  const conclusion = detail && probe.summary ? probe.summary : label;
  return `<div class="probe-slot"><div class="probe-line ${status}" title="${escapeHTML(title)}">
    <span>top_p</span>
    <span class="probe-values"><span>文本 <b>${format(probe.text_top_p)}</b></span><span>音频 <b>${format(probe.audio_top_p)}</b></span></span>
    <strong>${escapeHTML(conclusion)}</strong>
  </div>${detail ? '<small>探针模型 gpt-6.3-astra · low</small>' : ''}</div>`;
}

const cleanupButtons = document.querySelectorAll('[data-cleanup]');
for (const button of cleanupButtons) button.addEventListener('click', () => cleanupRuns(button));

async function cleanupRuns(button) {
  if (!adminAuthenticated || deleteBusy || selectionBusy || favoriteBusy.size) return;
  const failed = button.dataset.cleanup === 'failed';
  const endpoint = failed ? '/api/admin/runs/cleanup-failed' : '/api/admin/runs/cleanup';
  const label = failed ? '失败记录' : '无画面记录';
  const original = button.textContent, version = sessionVersion;
  function notify(message, error = false) {
    if (version !== sessionVersion) return;
    if (!failed) return operationMessage(message, error);
    const notice = button.closest('.maintenance') ? $('maintenance-notice') : $('cleanup-notice');
    notice.textContent = message;
    notice.classList.toggle('error', error);
  }
  deleteBusy = true;
  updateSelectionControls();
  notify('');
  try {
    button.textContent = '正在核对…';
    const {count, favorites, snapshot} = await api(endpoint + '?preview=1');
    if (version !== sessionVersion || !adminAuthenticated) return;
    if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(favorites) ||
        favorites < 0 || favorites > count || !snapshot) throw new Error('无法核对清理范围，请刷新后重试。');
    if (!count) return notify(failed ? '没有可清理的失败记录，已收藏的记录会保留。' : '没有可清理的无画面记录。');
    const scope = failed ? '未收藏的请求失败记录及其内容' : `无画面记录，其中 ${favorites} 条已收藏`;
    const description = `将永久删除所有账号、全部日期的 ${count} 条${scope}。当前筛选不影响范围。请求统计和连续失败次数保持不变。`;
    button.textContent = original;
    if (!await PelicanUI.confirmAction(`清理${label}？`, description, '确认清理')) return;
    button.textContent = '正在清理…';
    const result = await api(endpoint, {expected:count, snapshot});
    if (version !== sessionVersion) return;
    discardRuns(result.ids);
    await refresh(galleryPage);
    notify(result.deleted ? `已清理 ${result.deleted} 条${label}，请求统计保持不变。` : `没有可清理的${label}。`);
  } catch (error) {
    notify(error.message, true);
  } finally {
    deleteBusy = false;
    button.textContent = original;
    updateSelectionControls();
    if (document.activeElement === document.body) button.focus({preventScroll:true});
  }
}

function discardRuns(ids) {
  const removed = new Set(ids);
  for (const id of ids) selectedRuns.delete(id);
  pendingDeleteIds = pendingDeleteIds.filter(id => !removed.has(id));
  PelicanRecords.changed(ids);
  if (removed.has(Number($('detail-body').dataset.runId))) PelicanDetails.close();
  const url = new URL(location.href);
  if (removed.has(Number(url.searchParams.get('run')))) {
    url.searchParams.delete('run');
    history.replaceState(null, '', url.pathname + url.search + url.hash);
  }
  updateSelectionControls();
}

let gallerySignature, shownGalleryFilters;
function galleryMatches() {
  return shownGalleryFilters === galleryQuery(1).toString();
}

function renderGallery() {
  const visible = records;
  records.filter(run => !selectableRun(run)).forEach(run => selectedRuns.delete(run.id));
  updateSelectionControls();
  const filtered = ['filter', 'protocol-filter', 'source-filter', 'effort-filter', 'svg-filter', 'account-filter', 'favorite-filter']
    .some(id => $(id).value !== 'all');
  const matching = galleryMatches();
  $('gallery').hidden = !matching;
  $('gallery-count').textContent = matching ? galleryTotal : '—';
  $('gallery-content').querySelector('.gallery-pagination').hidden = !matching || galleryPages <= 1;
  const showEmpty = matching && !galleryTotal && $('gallery-refresh-status').hidden;
  $('empty-state').hidden = !showEmpty || filtered;
  $('filter-empty').hidden = !showEmpty || !filtered;
  $('gallery-page').textContent = `第 ${galleryPage} / ${galleryPages} 页 · 共 ${galleryTotal} 条`;
  $('previous-page').disabled = polling || galleryPage <= 1;
  $('next-page').disabled = polling || galleryPage >= galleryPages;
  if (!matching && adminAuthenticated) return;
  const groupBy = $('group-filter').value;
  const signature = JSON.stringify([adminAuthenticated, groupBy, visible]);
  if (gallerySignature === signature) return;
  let lastGroup = null;
  function heading(run) {
    if (groupBy === 'none' || run.group_key === lastGroup) return;
    lastGroup = run.group_key;
    const title = document.createElement('h3');
    title.className = 'gallery-group-title';
    title.textContent = lastGroup;
    const count = document.createElement('span');
    count.textContent = visible.filter(item => item.group_key === lastGroup).length + ' 条';
    title.append(count);
    return title;
  }
  PelicanUI.reconcileRows($('gallery'), visible, adminAuthenticated, renderCard, updateCard, heading);
  gallerySignature = signature;
  updateSelectionControls();
}

function renderCard(r) {
  const preview = r.has_html
    ? `<span class="html-preview"><iframe data-fit-preview src="/api/runs/${r.id}/html?preview=1" sandbox="allow-scripts" loading="lazy" tabindex="-1" title="模型生成的 HTML 动画"></iframe></span>`
    : r.has_svg
    ? `<img src="/api/runs/${r.id}/svg" alt="模型生成的 SVG" loading="lazy">`
    : `<span class="no-preview ${escapeHTML(r.status)}"><b aria-hidden="true">${r.status === 'running' ? '◌' : '↯'}</b>${r.status === 'running' ? '生成中' : r.status === 'queued' ? '等待生成' : r.status === 'error' ? '生成失败' : '暂无画面'}</span>`;
  const downloads = svgDownload(r);
  const more = adminAuthenticated ? `<details class="dropdown"><summary class="button" aria-label="作品 #${r.id} 更多操作">•••</summary>
    <div data-menu><button class="button delete-run" data-delete-run="${r.id}" ${!selectableRun(r) ? 'disabled' : ''}>${r.favorite ? '已收藏' : '删除作品'}</button></div></details>` : '';
  return `<article class="run-card">
    <label class="run-select"><input type="checkbox" data-select-run="${r.id}" aria-label="选择作品 #${r.id}" ${selectedRuns.has(r.id) ? 'checked' : ''} ${!selectableRun(r) ? 'disabled' : ''}> #${r.id}</label>
    <button class="preview" data-run="${r.id}" aria-label="${escapeHTML(date(r.started) + '，查看生成结果')}">${preview}<span class="overlay">查看作品</span></button>
    <div class="card-body">
      <div class="card-top"><span>#${r.id}</span><time>${date(r.started)}</time>${badge(r.status)}</div>
      <h3 title="${escapeHTML(r.model)}">${escapeHTML(r.model)}</h3>
      <p>${escapeHTML(r.effort)} · <span data-live-duration="${r.id}">${formatDuration(r)}</span></p>
      ${r.status === 'error' && r.error ? `<p class="card-error" title="${escapeHTML(r.error)}">${escapeHTML(r.error)}</p>` : ''}
      ${r.group_name || r.node_name ? `<p class="card-group">${escapeHTML(r.group_name || r.node_name)}${r.prompt_name ? ' · ' + escapeHTML(r.prompt_name) : ''}</p>` : ''}
      ${probeLine(r.probe)}
      <div class="card-actions">${favoriteButton(r)}
        ${downloads ? `<details class="dropdown"><summary class="button" aria-label="作品 #${r.id} 下载">下载⌄</summary><div data-menu>${downloads}</div></details>` : ''}
        ${more}
      </div>
    </div></article>`;
}

function updateCard(old, fresh, before, row) {
  const oldPreview = old.querySelector('.preview');
  const preview = fresh.querySelector('.preview');
  const changed = (...fields) => fields.some(key => before.row[key] !== row[key]);
  if (changed('has_html', 'has_svg', 'status')) {
    oldPreview.replaceChildren(...preview.childNodes);
  }
  oldPreview.setAttribute('aria-label', preview.getAttribute('aria-label'));
  const currentBody = old.querySelector('.card-body');
  const body = fresh.querySelector('.card-body');
  const actions = currentBody.querySelector('.card-actions');
  if (before.context === adminAuthenticated && !changed('favorite', 'has_svg', 'status', 'filename')) {
    while (currentBody.firstChild !== actions) currentBody.firstChild.remove();
    body.querySelector('.card-actions').remove();
    currentBody.prepend(...body.children);
  } else {
    currentBody.replaceWith(body);
  }
  return old;
}

document.getElementById('gallery').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.run) PelicanDetails.show(Number(button.dataset.run), records);
  if (button.dataset.deleteRun) askDelete(Number(button.dataset.deleteRun));
  if (button.dataset.favoriteRun) toggleFavorite(Number(button.dataset.favoriteRun), button.getAttribute('aria-pressed') !== 'true');
});

function renderAccountFilter(accounts = []) {
  if (!adminAuthenticated) return;
  const select = $('account-filter'), current = select.value, label = select.selectedOptions[0]?.textContent;
  const options = [new Option('全部账号', 'all'),
    ...accounts.map(account => new Option(`${account.label}（${account.count} 条）`, account.value)),
    new Option('账号未记录', 'unknown'), new Option('API 节点', 'api')];
  if (!options.some(option => option.value === current)) options.push(new Option(label || '该账号暂无作品', current));
  select.replaceChildren(...options);
  select.value = current;
}

function galleryQuery(page = galleryPage) {
  return new URLSearchParams({page, status:$('filter').value, protocol:$('protocol-filter').value, source:$('source-filter').value, effort:$('effort-filter').value, has_svg:$('svg-filter').value, favorite:$('favorite-filter').value, group_by:$('group-filter').value, account:adminAuthenticated ? $('account-filter').value : 'all'});
}


function refresh(page = galleryPage) {
  // Coalesce requests, but never drop a manual refresh or page change.
  queuedGalleryPage = page;
  if (!galleryMatches()) {
    const status = $('gallery-refresh-status');
    status.hidden = false;
    status.classList.remove('error');
    status.textContent = '正在读取作品…';
    renderGallery();
  }
  if (polling) return galleryRefreshPromise;
  clearTimeout(galleryRetryTimer); galleryRetryTimer = null;
  polling = true;
  $('refresh').disabled = true; $('previous-page').disabled = true; $('next-page').disabled = true;
  $('gallery').setAttribute('aria-busy', 'true');
  galleryRefreshPromise = refreshGalleryQueue().finally(() => {
    polling = false; $('refresh').disabled = false;
    $('gallery').setAttribute('aria-busy', 'false');
    renderGallery();
  });
  return galleryRefreshPromise;
}

async function refreshGalleryQueue() {
  let retriedPublic = false;
  while (queuedGalleryPage !== null) {
    const page = queuedGalleryPage, signature = liveRecordSignature, version = sessionVersion;
    const filters = galleryQuery(1).toString();
    queuedGalleryPage = null;
    try {
      // Public results can arrive before the first authenticated state snapshot.
      const fresh = await api(`/api/runs?${galleryQuery(page)}`);
      if (version !== sessionVersion || filters !== galleryQuery(1).toString()) { queuedGalleryPage ??= 1; continue; }
      if (!Array.isArray(fresh.items)) throw new Error('画廊数据格式无效');
      shownGalleryFilters = filters;
      galleryPage = fresh.page; galleryPages = fresh.pages; galleryTotal = fresh.total;
      records = fresh.items;
      if (adminAuthenticated && Array.isArray(fresh.accounts)) renderAccountFilter(fresh.accounts);
      if (!adminAuthenticated) records.forEach(run => { delete run.account_label; delete run.account_fingerprint; delete run.probe; });
      renderGallery();
      PelicanDetails.syncList(records);
      // Only acknowledge a version after its records have actually rendered.
      displayedRecordSignature = signature;
      $('gallery-refresh-status').hidden = true;
      $('gallery-refresh-status').textContent = '';
      if (signature !== liveRecordSignature && queuedGalleryPage === null) queuedGalleryPage = galleryPage;
    } catch (error) {
      if (version !== sessionVersion || filters !== galleryQuery(1).toString()) { queuedGalleryPage ??= 1; continue; }
      if (error.status === 401 && !retriedPublic) {
        adminAuthenticated = false; renderAuthState();
        retriedPublic = true; queuedGalleryPage = 1;
        continue;
      }
      $('gallery-refresh-status').textContent = `画廊更新失败，${error.message}。正在自动重试。${galleryMatches() && records.length ? '当前显示上次读取的记录。' : ''}`;
      $('gallery-refresh-status').classList.add('error');
      $('gallery-refresh-status').hidden = false;
      renderGallery();
      const retryPage = queuedGalleryPage ?? page;
      queuedGalleryPage = null;
      // Retry even when the next state snapshot has the same record signature.
      galleryRetryTimer = setTimeout(() => { galleryRetryTimer = null; void refresh(retryPage); }, 2000);
    }
  }
}


$('refresh').addEventListener('click', () => refresh());
['filter','protocol-filter','source-filter','effort-filter','svg-filter','group-filter','account-filter','favorite-filter'].forEach(id => {
  $(id).addEventListener('change', () => { selectedRuns.clear(); updateSelectionControls(); refresh(1); });
});
async function turnGalleryPage(step) {
  const from = galleryPage;
  await refresh(from + step);
  if (galleryPage !== from && galleryMatches()) PelicanUI.focusPage($('gallery-content'), '.preview');
}
$('previous-page').onclick = () => turnGalleryPage(-1);
$('next-page').onclick = () => turnGalleryPage(1);

$('gallery').addEventListener('change', event => {
  const input = event.target.closest('[data-select-run]');
  if (!input || deleteBusy || selectionBusy) return;
  const id = Number(input.dataset.selectRun);
  input.checked ? selectedRuns.add(id) : selectedRuns.delete(id);
  updateSelectionControls();
});
$('select-page-runs').addEventListener('change', event => {
  records.filter(selectableRun).forEach(run => { if (!event.target.checked) selectedRuns.delete(run.id); else selectedRuns.add(run.id); });
  updateSelectionControls();
});
$('clear-run-selection').addEventListener('click', () => { selectedRuns.clear(); operationMessage(''); updateSelectionControls(); });
$('delete-selected-runs').addEventListener('click', () => askDelete([...selectedRuns], $('account-filter').value));
$('select-all-runs').addEventListener('click', async () => {
  if (deleteBusy || selectionBusy) return;
  selectionBusy = true; updateSelectionControls();
  const query = galleryQuery(1), original = query.toString();
  query.set('selection', '1');
  const version = sessionVersion;
  try {
    const result = await api(`/api/runs?${query}`);
    if (version !== sessionVersion || !adminAuthenticated) return;
    if (galleryQuery(1).toString() !== original) throw new Error('筛选条件已更改，请重新全选');
    selectedRuns.clear();
    cleanRunIds(result.ids).forEach(id => selectedRuns.add(id));
    operationMessage('');
  } catch (error) { operationMessage(error.message, true); }
  finally { selectionBusy = false; updateSelectionControls(); }
});

function refreshVisibleGallery() {
  if (!document.hidden && !$('gallery-content').hidden) void refresh();
}
window.addEventListener('focus', refreshVisibleGallery);
document.addEventListener('visibilitychange', refreshVisibleGallery);

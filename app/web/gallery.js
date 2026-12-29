let timelineSignature;
function selectSlot(index, focus = false) {
  const buttons = $('timeline').children;
  if (!buttons.length) return;
  const selected = Math.max(0, Math.min(index, buttons.length - 1));
  Array.from(buttons).forEach((button, i) => button.tabIndex = i === selected ? 0 : -1);
  $('slot-picker').value = String(selected);
  $('slot-picker').title = buttons[selected].title;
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
  const signature = end + ':' + PelicanLive.timelineKey(state);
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
    const clock = date(start).split(' ').pop();
    const option = new Option(clock + ' · ' + button.title.split(' ')[0] + ' · ' + group.length + ' 次', i);
    option.title = button.title;
    options.unshift(option);
    button.addEventListener('click', () => { selectSlot(i); showSlot(start, group); });
    fragments.append(button);
  }
  $('timeline').replaceChildren(fragments);
  $('slot-picker').replaceChildren(...options);
  selectSlot(follow ? count-1 : (Number(prev.dataset.start)-first)/interval, hadFocus);
  timelineSignature = signature;
}

function showSlot(start, group) {
  if (group.length === 1) { showDetail(group[0].id); return; }
  detailSequence++;
  $('detail-title').textContent = `${date(start)} · ${group.length} 次生成`;
  $('detail-body').innerHTML = group.length ? group.map(r => `<button class="history-row" data-run="${r.id}"><span>${date(r.started)} · ${r.source === 'manual' ? '手动' : r.source === 'retry' ? '重试' : '定时'} · ${escapeHTML(r.model)} · ${formatDuration(r)}</span>${badge(r.status)}</button>`).join('') : '<p class="empty-slot">这个时段没有生成记录。</p>';
  $('detail-body').querySelectorAll('[data-run]').forEach(button => button.addEventListener('click', () => showDetail(Number(button.dataset.run))));
  if (!$('detail-dialog').open) $('detail-dialog').showModal();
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
    PelicanRecords.changed(result.ids);
    const removed = new Set(result.ids);
    result.ids.forEach(id => selectedRuns.delete(id));
    pendingDeleteIds = pendingDeleteIds.filter(id => !removed.has(id));
    if (removed.has(Number($('detail-body').dataset.runId))) {
      detailSequence++;
      if ($('detail-dialog').open) $('detail-dialog').close();
    }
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

function renderGallery() {
  const visible = records;
  records.filter(run => !selectableRun(run)).forEach(run => selectedRuns.delete(run.id));
  updateSelectionControls();
  const filtered = ['filter', 'protocol-filter', 'source-filter', 'effort-filter', 'svg-filter', 'account-filter', 'favorite-filter']
    .some(id => $(id).value !== 'all');
  $('gallery-count').textContent = galleryTotal;
  $('gallery-content').querySelector('.gallery-pagination').hidden = galleryPages <= 1;
  $('empty-state').hidden = galleryTotal > 0 || filtered || !$('gallery-refresh-status').hidden;
  $('filter-empty').hidden = galleryTotal > 0 || !filtered;
  $('gallery-page').textContent = `第 ${galleryPage} / ${galleryPages} 页 · 共 ${galleryTotal} 条`;
  $('previous-page').disabled = polling || galleryPage <= 1;
  $('next-page').disabled = polling || galleryPage >= galleryPages;
  const signature = JSON.stringify([adminAuthenticated, $('group-filter').value, visible]);
  if ($('gallery').dataset.signature === signature) return;
  let lastGroup = null;
  // Templates are inert. Only previews in newly inserted cards start loading.
  const template = document.createElement('template');
  template.innerHTML = visible.map(r => {
    const heading = $('group-filter').value !== 'none' && r.group_key !== lastGroup
      ? `<h3 class="gallery-group-title">${escapeHTML(r.group_key)}<span>${visible.filter(item => item.group_key === r.group_key).length} 条</span></h3>` : '';
    lastGroup = r.group_key;
    const preview = r.has_html
      ? `<span class="html-preview"><iframe data-fit-preview src="/api/runs/${r.id}/html?preview=1" sandbox="allow-scripts" loading="lazy" tabindex="-1" title="模型生成的 HTML 动画"></iframe></span>`
      : r.has_svg
      ? `<img src="/api/runs/${r.id}/svg" alt="模型生成的 SVG" loading="lazy">`
      : `<span class="no-preview ${escapeHTML(r.status)}"><b aria-hidden="true">${r.status === 'running' ? '◌' : '↯'}</b>${r.status === 'running' ? '生成中' : r.status === 'queued' ? '等待生成' : r.status === 'error' ? '生成失败' : '暂无画面'}</span>`;
    const downloads = svgDownload(r);
    const more = adminAuthenticated ? `<details class="dropdown"><summary class="button" aria-label="作品 #${r.id} 更多操作">•••</summary>
      <div data-menu><button class="button delete-run" data-delete-run="${r.id}" ${!selectableRun(r) ? 'disabled' : ''}>${r.favorite ? '已收藏' : '删除作品'}</button></div></details>` : '';
    return heading + `<article class="run-card" data-started="${Number(r.started)}">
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
          ${downloads ? `<details class="dropdown"><summary class="button">下载⌄</summary><div data-menu>${downloads}</div></details>` : ''}
          ${more}
        </div>
      </div></article>`;
  }).join('');
  reconcileCards(template.content);
  updateSelectionControls();
  $('gallery').dataset.signature = signature;
}

function reconcileCards(fragment) {
  const gallery = $('gallery');
  const previous = new Map([...gallery.querySelectorAll('.run-card')].map(card => [
    card.querySelector('[data-run]').dataset.run, card
  ]));
  const next = [...fragment.children].map(card => {
    const preview = card.querySelector('[data-run]');
    if (!preview) return card; // Group heading.
    const id = preview.dataset.run, old = previous.get(id);
    if (!old || old.dataset.started !== card.dataset.started) return card;
    // Preserve the live iframe and playback position on favorite, selection
    // and authentication changes. A completed job replaces its placeholder.
    const oldPreview = old.querySelector('[data-run]');
    if (!oldPreview.querySelector('iframe') || !preview.querySelector('iframe')) return card;
    old.querySelector('.card-body').replaceWith(card.querySelector('.card-body'));
    return old;
  });
  const keep = new Set(next);
  for (const node of [...gallery.children]) if (!keep.has(node)) node.remove();
  let cursor = gallery.firstElementChild;
  for (const node of next) {
    if (node === cursor) cursor = cursor.nextElementSibling;
    else gallery.insertBefore(node, cursor);
  }
}

document.getElementById('gallery').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.run) showDetail(Number(button.dataset.run));
  if (button.dataset.deleteRun) askDelete(Number(button.dataset.deleteRun));
  if (button.dataset.favoriteRun) toggleFavorite(Number(button.dataset.favoriteRun), button.getAttribute('aria-pressed') !== 'true');
});

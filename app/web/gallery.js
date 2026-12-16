let timelineSignature;
function renderTimeline() {
  const minutes = 30;
  const interval = minutes * 60;
  const end = (Math.floor(state.server_time / interval) + 1) * interval;
  const signature = end + ':' + PelicanLive.timelineKey(state);
  if (signature === timelineSignature) return;
  const count = 86400 / interval + Number(state.timeline.some(r => r.started < end - 86400));
  const first = end - count * interval, buckets = Array.from({length:count}, () => []);
  for (const run of state.timeline) buckets[Math.floor((run.started-first) / interval)]?.push(run);
  $('timeline-summary').textContent = `按请求开始时间汇总 · ${count} 个时段`;
  $('timeline-interval').textContent = `每个色块 = ${minutes} 分钟`;
  $('timeline').style.gridTemplateColumns = `repeat(${count}, minmax(8px, 1fr))`;
  const fragments = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const start = end - (count - i) * interval;
    const group = buckets[i];
    const status = ['running', 'error', 'cancelled', 'success'].find(s => group.some(r => r.status === s)) || 'empty';
    const button = document.createElement('button');
    button.className = status;
    button.title = `${date(start)} · ${group.length} 次请求 · ${labels[status] || '无记录'}`;
    button.setAttribute('aria-label', button.title + '，查看详情');
    button.addEventListener('click', () => showSlot(start, group));
    fragments.append(button);
  }
  $('timeline').replaceChildren(fragments);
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

function renderGallery() {
  const visible = records;
  records.filter(run => !selectableRun(run)).forEach(run => selectedRuns.delete(run.id));
  updateSelectionControls();
  const filtered = ['filter', 'protocol-filter', 'source-filter', 'effort-filter', 'svg-filter', 'account-filter', 'favorite-filter']
    .some(id => $(id).value !== 'all');
  $('empty-state').hidden = galleryTotal > 0 || filtered;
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
      ? `<img src="/api/runs/${r.id}/svg" alt="模型生成的鹈鹕骑行 SVG" loading="lazy">`
      : `<span class="no-preview ${escapeHTML(r.status)}"><b aria-hidden="true">${r.status === 'running' ? '◌' : '↯'}</b>${r.status === 'running' ? '模型正在创作' : '暂无可预览的动画'}</span>`;
    return heading + `<article class="run-card" data-started="${Number(r.started)}"><label class="run-select"><input type="checkbox" data-select-run="${r.id}" aria-label="选择作品 #${r.id}" ${selectedRuns.has(r.id) ? 'checked' : ''} ${!selectableRun(r) ? 'disabled' : ''}> 选择 #${r.id}</label><button class="preview" data-run="${r.id}" aria-label="${escapeHTML(date(r.started) + '，查看生成结果')}">${preview}<span class="overlay">查看结果 ↗</span></button><div class="card-body"><div class="card-top"><time>${date(r.started)}</time>${badge(r.status)}</div><p>${r.group_name ? '循环组：' : '历史配置：'}${escapeHTML(r.group_name || r.node_name || '历史记录')}</p>${adminAuthenticated ? `<p class="record-account">${escapeHTML(r.account_label || (r.protocol === 'codex' ? '账号未记录' : 'API 节点'))}</p>` : ''}<p class="card-model">${escapeHTML(r.model)} · ${escapeHTML(r.effort)} · <span data-live-duration="${r.id}">${formatDuration(r)}</span></p><p>${r.source === 'manual' ? '手动生成' : r.source === 'retry' ? '失败重试' : '定时生成'} · 鹈鹕骑行动画</p><div class="card-actions">${svgDownload(r)}${favoriteButton(r)}<button class="button secondary delete-run" type="button" data-delete-run="${r.id}" ${!selectableRun(r) ? 'disabled' : ''}>${r.favorite ? '已收藏 · 不可删除' : '删除作品和记录'}</button></div></div></article>`;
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

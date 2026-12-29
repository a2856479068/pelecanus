const labels = {success:'请求成功', error:'请求失败', cancelled:'手动取消', queued:'排队中', running:'生成中'};
const escapeHTML = (value) => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const date = (seconds, full = false) => PelicanLive.date(seconds, full);
let state, latestDisplayedRun = null, adminAuthenticated = false;
let deleteBusy = false, selectionBusy = false, testingBusy = false, pendingDeleteIds = [];
let groupSelecting = false, personalMode = false;
let accountSyncing = false, accountSyncController;

function elapsedSeconds(run, now = PelicanLive.now()) {
  const started = Number(run?.started);
  if (!Number.isFinite(started)) return null;
  const finished = Number(run?.finished);
  const end = Number.isFinite(finished) && finished > 0 ? finished : run?.status === 'running' ? now : null;
  return end === null ? null : Math.max(0, end - started);
}

function formatDuration(run, now = PelicanLive.now()) {
  if (!run || run.status === 'queued') return '排队中';
  const seconds = elapsedSeconds(run, now);
  if (seconds === null) return run.status === 'running' ? '耗时待同步' : '耗时 —';
  const prefix = run.status === 'running' ? '已耗时 ' : '耗时 ';
  if (seconds < 1) return `${prefix}小于 1 秒`;
  if (seconds < 60) return `${prefix}${seconds.toFixed(1)} 秒`;
  const total = Math.round(seconds);
  return `${prefix}${Math.floor(total / 60)} 分 ${String(total % 60).padStart(2, '0')} 秒`;
}

const selectedRuns = new Set();
let pendingDeleteAccount = 'all';
const favoriteBusy = new Set();

function favoriteButton(run) {
  if (!adminAuthenticated) return run.favorite ? '<span class="favorite-label">★ 已收藏</span>' : '';
  return `<button class="button secondary favorite-button" aria-label="${run.favorite ? '取消收藏' : '收藏'}作品 #${run.id}" title="${run.favorite ? '取消收藏' : '收藏'}" data-favorite-run="${run.id}" aria-pressed="${Boolean(run.favorite)}" ${favoriteBusy.has(run.id) || ['running','queued'].includes(run.status) ? 'disabled' : ''}>${run.favorite ? '★ 取消收藏' : '☆ 收藏'}</button>`;
}

function svgDownload(run) {
  return run.has_svg ? `<a class="button secondary" href="/api/runs/${run.id}/svg?download=1" download="${escapeHTML(run.filename)}" title="脚本动画请用浏览器单独打开 SVG；图片预览可能不播放动画">下载 SVG ↓</a>${adminAuthenticated ? `<button class="button secondary" type="button" data-gif-run="${run.id}">下载 GIF（微信）↓</button>` : ''}` : '';
}

async function toggleFavorite(id, favorite) {
  if (favoriteBusy.has(id) || deleteBusy || selectionBusy) return;
  const version = sessionVersion;
  const focus = document.activeElement;
  const inDetail = $('detail-dialog').open;
  const notify = (text, error = false) => {
    if (version !== sessionVersion) return;
    const note = $('detail-notice');
    if (!inDetail) return operationMessage(text, error);
    if (note && $('detail-body').dataset.runId === String(id)) {
      note.textContent = text;
      note.classList.toggle('error', error);
    }
  };
  favoriteBusy.add(id);
  document.querySelectorAll(`[data-favorite-run="${id}"]`).forEach(button => button.disabled = true);
  try {
    const result = await api(`/api/admin/runs/${id}/favorite`, {favorite});
    if (version !== sessionVersion) return;
    PelicanDetails.favorite(id, result.favorite);
    PelicanRecords.changed(result.favorite ? [id] : []);
    if (result.favorite) selectedRuns.delete(id);
    notify(result.favorite ? '已收藏' : '已取消收藏');
    await refresh();
  } catch (error) {
    notify(error.message, true);
    if (error.status === 401) { adminAuthenticated = false; renderAuthState(); }
  } finally {
    favoriteBusy.delete(id);
    updateSelectionControls();
    if (focus?.dataset.favoriteRun && document.activeElement === document.body && inDetail === $('detail-dialog').open) {
      $(inDetail ? 'detail-body' : 'gallery').querySelector(`[data-favorite-run="${id}"]`)?.focus({preventScroll:true});
    }
  }
}

async function api(path, body, options = {}) {
  // An interrupted mutation can already have taken effect. Only retry reads.
  const controller = body === undefined || options.signal || options.timeoutMs ? new AbortController() : null;
  const abort = () => controller?.abort();
  options.signal?.addEventListener('abort', abort, {once:true});
  if (options.signal?.aborted) abort();
  const timeout = controller ? setTimeout(abort, options.timeoutMs || 10000) : null;
  try {
    const response = await fetch(path, {cache:'no-store', credentials:'same-origin', ...(controller ? {signal:controller.signal} : {}), method:body === undefined ? 'GET' : 'POST', headers:{...(body === undefined ? {} : {'Content-Type':'application/json'})}, ...(body === undefined ? {} : {body:JSON.stringify(body)})});
    if (!response.ok) {
      const data = await response.json().catch(() => ({error:`服务返回异常响应（HTTP ${response.status}），请稍后重试`}));
      const error = new Error(data.error || `请求失败：${response.status}`);
      error.status = response.status;
      error.code = data.error_code;
      if (error.status === 401 && path.startsWith('/api/admin/') && adminAuthenticated) {
        adminAuthenticated = false;
        renderAuthState();
        PelicanLive.invalidate(false);
      }
      throw error;
    }
    if (body !== undefined) {
      const update = PelicanLive.invalidate();
      if (options.awaitState) await update;
    }
    return path.endsWith('/svg') ? await response.blob() : PelicanLive.rememberTimes(await response.json());
  } catch (error) {
    if (controller?.signal.aborted && !options.signal?.aborted) {
      if (body === undefined) throw new Error('读取超时，请手动重试');
      void PelicanLive.invalidate();
      throw new Error('操作超时，结果尚未确认。请核对最新状态，避免重复提交。');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener('abort', abort);
  }
}

function cleanRunIds(ids) {
  return [...new Set((Array.isArray(ids) ? ids : [ids]).filter(id => Number.isSafeInteger(id) && id > 0))];
}
function renderAuthState() {
  const wasSignedIn = document.body.classList.contains('authenticated');
  document.body.classList.toggle('authenticated', adminAuthenticated);
  if (wasSignedIn && !adminAuthenticated) {
    selectedRuns.clear();
    if ($('gallery-content').classList.contains('selecting')) PelicanUI.setBatch($('gallery-content'), false);
    clearWorkspace();
    if ($('delete-auth-dialog').open) renderDeleteDialog();
  }
  $('login-button').hidden = personalMode || adminAuthenticated;
  $('gallery-logout').hidden = personalMode || !adminAuthenticated;
  if (personalMode && $('auth-dialog').open) $('auth-dialog').close();
  $('gallery-auth-state').textContent = '跳过收藏和进行中的作品';
  $('account-filter').closest('label').hidden = !adminAuthenticated;
  if (!adminAuthenticated) {
    accountSyncController?.abort();
    renderProbeStats();
    $('cleanup-notice').textContent = '';
    $('maintenance-notice').textContent = '';
    $('gallery-account-status').textContent = '';
    if ($('account-filter').value !== 'all') selectedRuns.clear();
    $('account-filter').replaceChildren(new Option('全部账号', 'all'));
    records.forEach(run => { delete run.account_label; delete run.account_fingerprint; delete run.probe; });
  }
  PelicanUI.renderFilters();
  renderGallery();
  renderTestingControls();
}
async function refreshAuth() {
  const status = await api('/api/auth/status');
  personalMode = Boolean(status.personal_mode);
  adminAuthenticated = Boolean(status.authenticated);
  renderAuthState();
  return status;
}
function renderDeleteDialog() {
  const count = pendingDeleteIds.length;
  $('delete-auth-title').textContent = adminAuthenticated ? `删除 ${count} 项作品` : '请先登录';
  $('delete-auth-description').textContent = adminAuthenticated
    ? `将永久删除所选 ${count} 项作品及对应记录（编号：${pendingDeleteIds.slice(0,12).map(id => '#' + id).join('、')}${count > 12 ? '…' : ''}）。`
    : `登录后重新确认删除这 ${count} 项作品。`;
  $('delete-auth-submit').hidden = !adminAuthenticated;
  $('delete-auth-submit').disabled = deleteBusy;
  $('delete-login-link').hidden = personalMode || adminAuthenticated;
}
async function askDelete(ids, account = 'all') {
  if (deleteBusy) return;
  const candidates = cleanRunIds(ids);
  if (!candidates.length) return;
  pendingDeleteIds = candidates;
  pendingDeleteAccount = account;
  deleteBusy = true;
  updateSelectionControls();
  $('delete-auth-error').textContent = '';
  try {
    if (!personalMode) await refreshAuth();
    deleteBusy = false;
    renderDeleteDialog();
    if (!$('delete-auth-dialog').open) $('delete-auth-dialog').showModal();
    $('delete-auth-cancel').focus({preventScroll:true});
  } catch (error) { operationMessage(error.message, true); }
  finally { deleteBusy = false; updateSelectionControls(); }
}
async function deleteBatches(ids, account, progress) {
  const version = sessionVersion;
  for (let offset = 0; offset < ids.length; offset += 500) {
    if (!adminAuthenticated || sessionVersion !== version) throw new Error('登录已变化，请重新确认');
    const batch = ids.slice(offset, offset + 500);
    const result = await api('/api/admin/runs/delete', {ids:batch, account});
    if (result.deleted !== batch.length) throw new Error('删除数量与所选记录不符，请刷新后核对');
    discardRuns(batch);
    progress(offset + batch.length);
  }
}
async function confirmDelete(event) {
  event.preventDefault();
  if (deleteBusy || !pendingDeleteIds.length || !adminAuthenticated) return;
  const ids = [...pendingDeleteIds];
  deleteBusy = true;
  updateSelectionControls();
  $('delete-auth-submit').disabled = true;
  $('delete-auth-cancel').disabled = true;
  $('delete-auth-error').textContent = '正在删除…';
  try {
    await deleteBatches(ids, pendingDeleteAccount, count => {
      $('delete-auth-error').textContent = `已删除 ${count} / ${ids.length} 项…`;
    });
    await refresh(galleryPage);
    pendingDeleteIds = [];
    $('delete-auth-dialog').close();
    operationMessage(`已删除 ${ids.length} 项作品和对应记录。`);
  } catch (error) {
    if (error.status === 401) {
      adminAuthenticated = false;
      renderAuthState();
    }
    renderDeleteDialog();
    $('delete-auth-error').textContent = error.status === 401 ? '登录已过期，请重新登录。未删除的作品仍保留。' : `${error.message}（剩余 ${pendingDeleteIds.length} 项）`;
    await refresh(galleryPage);
  } finally {
    deleteBusy = false;
    $('delete-auth-submit').disabled = false;
    $('delete-auth-cancel').disabled = false;
    updateSelectionControls();
  }
}
function selectableRun(run) { return !run.favorite && run.status !== 'running' && run.status !== 'queued'; }
function updateSelectionControls() {
  const stale = !galleryMatches();
  $('batch-mode').disabled = selectionBusy || deleteBusy || stale;
  for (const button of cleanupButtons) {
    button.hidden = !adminAuthenticated;
    button.disabled = deleteBusy || selectionBusy || favoriteBusy.size > 0;
  }
  document.querySelectorAll('.gallery-filters select').forEach(select => select.disabled = deleteBusy || selectionBusy);
  const available = records.filter(selectableRun);
  const selectedHere = available.filter(run => selectedRuns.has(run.id)).length;
  const otherPages = Math.max(0, selectedRuns.size - selectedHere);
  $('select-page-runs').checked = available.length > 0 && selectedHere === available.length;
  $('select-page-runs').indeterminate = selectedHere > 0 && selectedHere < available.length;
  $('select-page-runs').disabled = deleteBusy || selectionBusy || stale || !available.length;
  $('select-all-runs').disabled = deleteBusy || selectionBusy || stale || !galleryTotal;
  $('select-all-runs').textContent = selectionBusy ? '正在选择…' : '全选筛选结果（跨页）';
  $('selected-run-count').textContent = `已选 ${selectedRuns.size} 项${otherPages ? `（其他页 / 筛选外 ${otherPages} 项）` : ''}`;
  $('clear-run-selection').disabled = deleteBusy || selectionBusy || !selectedRuns.size;
  $('delete-selected-runs').disabled = deleteBusy || selectionBusy || stale || !selectedRuns.size;
  $('delete-selected-runs').textContent = selectedRuns.size ? `删除所选（${selectedRuns.size}）` : '删除所选';
  document.querySelectorAll('[data-select-run]').forEach(input => {
    input.checked = selectedRuns.has(Number(input.dataset.selectRun));
    input.disabled = deleteBusy || selectionBusy || !records.some(run => run.id === Number(input.dataset.selectRun) && selectableRun(run));
    input.closest('.run-card').classList.toggle('selected', input.checked);
  });
  $('gallery').querySelectorAll('[data-delete-run]').forEach(button => {
    const run = records.find(item => item.id === Number(button.dataset.deleteRun));
    button.disabled = deleteBusy || (run && !selectableRun(run));
  });
  document.querySelectorAll('#gallery [data-favorite-run], #detail-body [data-favorite-run]').forEach(button => {
    const run = records.find(item => item.id === Number(button.dataset.favoriteRun));
    button.disabled = !adminAuthenticated || deleteBusy || selectionBusy || favoriteBusy.has(Number(button.dataset.favoriteRun)) || Boolean(run && ['running','queued'].includes(run.status));
  });
}
let operationTimer;
function operationMessage(text, isError = false) {
  const notice = $('operation-message');
  clearTimeout(operationTimer);
  if (text && !isError) operationTimer = setTimeout(() => { notice.textContent = ''; }, 4200);
  notice.textContent = text;
  notice.classList.toggle('error', isError);
}

function badge(status) { return `<span class="badge ${escapeHTML(status)}">${escapeHTML(labels[status] || '尚未提交')}</span>`; }

function renderTestingControls() {
  const active = state?.settings.enabled || state?.running || state?.preparing || state?.queued_nodes?.length;
  $('gallery-testing-controls').hidden = !adminAuthenticated;
  const showStop = Boolean(active || state?.stopping || testingStopping);
  $('gallery-start').hidden = !adminAuthenticated || showStop;
  $('gallery-stop').hidden = !showStop;
  const offline = !PelicanLive.fresh();
  const automatic = state?.auto_sync === 'pending';
  const needsAccount = (automatic || state?.account_sync_required) && state?.settings.group_requires_codex;
  const needsGroup = !state?.settings.group_schedule_version || !state?.settings.group_ready;
  $('gallery-start').disabled = offline || PelicanPrompts.busy || accountSyncing || needsAccount || needsGroup || groupSelecting || testingBusy || !state || Boolean(active) || state.stopping;
  $('gallery-stop').disabled = !adminAuthenticated || testingStopping || !state || !showStop;
  $('gallery-once').disabled = offline || PelicanPrompts.busy || accountSyncing || needsAccount || needsGroup || groupSelecting || testingBusy || !state || Boolean(active) || state.stopping;
  $('gallery-start').title = $('gallery-once').title = automatic && needsAccount
    ? '正在同步账号与模型' : needsAccount ? '请先手动同步账号与模型' : '';
  $('gallery-sync-account').disabled = automatic || (!accountSyncing && (offline || Boolean(active) || state?.stopping));
  $('gallery-sync-account').textContent = automatic ? '同步中…' : accountSyncing ? '取消同步'
    : state?.auto_sync === 'failed' ? '重试同步' : '同步账号';
  $('gallery-sync-account').classList.toggle('primary', Boolean(needsAccount && !active));
  $('gallery-stop').classList.toggle('primary', showStop);
  $('gallery-start').classList.toggle('primary', !active && !needsAccount);
  const running = state?.timeline.find(run => run.id === state.running);
  const pause = state?.settings.pause_reason;
  const reason = automatic ? '' : pause?.includes('失败') ? pause : needsGroup ? '请先设置循环组' : needsAccount ? '请先同步账号' : '已就绪';
  const status = $('gallery-account-status');
  const feedback = $('gallery-test-state');
  const accountError = status.classList.contains('error');
  const brief = adminAuthenticated ? automatic || accountSyncing ? '同步中' : accountError ? '同步异常'
    : codexModels.length ? codexModels.length + ' 个模型' : state?.account_sync_required ? '未同步' : '账号' : '';
  if ($('account-brief').textContent !== brief) $('account-brief').textContent = brief;
  $('account-details').classList.toggle('error', accountError);
  if (!adminAuthenticated) $('account-details').open = false;
  const statusText = !state ? '' : testingStopping ? '正在暂停…'
    : offline ? (active ? '状态待确认，可尝试暂停' : '连接中断') : state.stopping ? '正在暂停…'
    : state.preparing ? '正在准备生成…' : running ? `正在生成 #${running.id} · ${formatDuration(running)}`
    : state.settings.enabled ? '等待下一轮' : reason;
  feedback.textContent = statusText;
  feedback.parentElement.classList.toggle('brief', Boolean(statusText && statusText.length <= 6));
  const failed = Boolean(!active && pause?.includes('失败'));
  feedback.classList.toggle('error', failed);
  const announcement = failed || offline ? statusText : running ? '正在生成 #' + running.id : statusText;
  if ($('run-announcement').textContent !== announcement) $('run-announcement').textContent = announcement;
  const select = $('gallery-current-group'), groups = state?.groups || [];
  const signature = JSON.stringify(groups);
  if (select.dataset.signature !== signature) {
    select.replaceChildren(new Option('请选择循环组', ''), ...groups.map(group => {
      const option = new Option(`${group.name}${group.enabled ? '' : '（已停用）'}`, group.id);
      option.disabled = !group.enabled || !group.members.length;
      return option;
    }));
    select.dataset.signature = signature;
  }
  select.value = String(state?.settings.active_group_id ?? '');
  select.disabled = !adminAuthenticated || offline || !state?.settings.group_schedule_version || Boolean(active) || state?.stopping || testingBusy || groupSelecting;
  $('gallery-group-hint').classList.toggle('upgrade-needed', !state?.settings.group_schedule_version);
  $('gallery-group-hint').textContent = !state?.settings.group_schedule_version ? '请重启程序'
    : state?.settings.active_group_name ? `间隔 ${PelicanLive.interval(state.settings.interval_seconds).split('（')[0]}`
    : '请先设置循环组';
  renderDrawerStatus();
  select.title = active || state?.stopping ? '暂停后可切组' : state?.settings.active_group_name || '';
}

$('gallery-current-group').addEventListener('change', async () => {
  const id = Number($('gallery-current-group').value);
  if (!id || groupSelecting) { renderTestingControls(); return; }
  groupSelecting = true; renderTestingControls();
  try {
    const selected = await api(`/api/admin/groups/${id}/select`, {}, {awaitState:true});
    operationMessage(`已切换到「${selected.active_group_name}」`);
  } catch (error) { operationMessage(error.message, true); }
  finally { groupSelecting = false; renderTestingControls(); }
});

let testingStopping = false, testingSequence = 0;
async function controlTesting(operation) {
  if (testingStopping || (testingBusy && operation !== 'stop')) return;
  const sequence = ++testingSequence;
  testingStopping = operation === 'stop';
  testingBusy = true; renderTestingControls();
  try {
    const path = operation === 'once' ? '/api/admin/run' : `/api/admin/testing/${operation}`;
    const result = await api(path, {}, {timeoutMs:30000, awaitState:operation !== 'stop'});
    if (sequence !== testingSequence) return;
    if (!$('gallery-content').hidden) void refresh();
    operationMessage(operation === 'once' ? `已提交 #${result.id}` : operation === 'stop' ? '服务已收到暂停请求' : '');
  } catch (error) {
    if (sequence !== testingSequence) return;
    if (settingsPanel.open) $('drawer-error').textContent = error.message;
    if (error.status === 401) { adminAuthenticated = false; renderAuthState(); }
    operationMessage(error.message, true);
  } finally { if (sequence === testingSequence) { testingBusy = false; testingStopping = false; renderTestingControls(); } }
}

function renderState() {
  const s = state.stats, config = state.settings;
  $('task-prompt').textContent = state.task_prompt || '';
  $('current-prompt-name').textContent = state.active_prompt_name || '';
  if (adminAuthenticated) PelicanPrompts.update(state);
  renderProbeStats(adminAuthenticated && s.probe, config.probe_enabled);
  const stats = [['成功',s.success],['失败',s.errors],['取消',s.cancelled],['生成中 / 排队',s.running]];
  const statsKey = JSON.stringify(stats);
  if ($('admin-stats').dataset.signature !== statsKey) {
    $('admin-stats').dataset.signature = statsKey;
    $('admin-stats').innerHTML = stats.map(([label,n]) => `<div><span>${label}</span><strong>${Number(n || 0)}</strong></div>`).join('');
  }
  $('rate').innerHTML = Number.isFinite(s.rate) ? `${s.rate}<small>%</small>` : '—';
  $('rate-meter').style.width = `${s.completed ? s.success / s.completed * 100 : 0}%`;
  $('rate-note').textContent = s.completed ? '请求成功率仅统计成功和失败，含已删除记录。' : '暂无已完成的请求。';
  $('total').innerHTML = `${s.total}<small>次</small>`;
  $('errors').innerHTML = `${s.errors}<small>次</small>`;
  $('model-title').textContent = config.active_group_name || '请选择循环组';
  const members = state.groups?.find(group => group.id === config.active_group_id)?.members || [];
  $('site-name').textContent = members.map(pair => `${pair.model} · ${pair.effort} ×${pair.repeat_count ?? 1}`).join(' / ') || '尚未配置模型';
  const latest = state.timeline.find(r => r.group_id === config.active_group_id && config.active_group_id != null);
  latestDisplayedRun = latest || null;
  const currentRunning = latest?.status === 'running';
  $('model-status').className = `badge ${currentRunning ? 'running' : latest?.status || 'neutral'}`;
  $('model-status').textContent = currentRunning ? '生成中' : latest ? labels[latest.status] : '尚无记录';
  $('last-run').textContent = latest ? date(latest.started) : '尚无记录';
  $('last-duration').textContent = latest ? formatDuration(latest) : '尚无记录';
  $('next-run').textContent = config.enabled ? (config.next_run == null ? '生成结束后计时' : date(config.next_run)) : '已暂停';
  const queued = state.queued_nodes || [];
  const queueStatus = $('queue-status');
  queueStatus.hidden = !(state.queued_runs ?? queued.length);
  queueStatus.title = queued.join(' / ');
  queueStatus.textContent = !queueStatus.hidden ? `排队 ${state.queued_runs ?? queued.length} 项` : '';
  $('frequency').textContent = `间隔 ${PelicanLive.interval(config.interval_seconds)}`;
  $('plan-state').textContent = state.stopping ? '暂停中' : state.running || state.preparing ? '生成中' : config.enabled ? '循环中' : '已暂停';
  $('site-name').title = $('site-name').textContent;
  PelicanGuests.update(config.guest_enabled);
  renderTimeline();
  renderTestingControls();
  updateClock();
}

function updateClock() {
  if (!PelicanLive.fresh()) { $('countdown').textContent = '待同步'; return; }
  if (latestDisplayedRun && $('last-duration')) $('last-duration').textContent = formatDuration(latestDisplayedRun);
  if (!state?.settings.enabled) { $('countdown').textContent = '—'; return; }
  if (state.running || state.preparing || state.stopping || state.settings.next_run == null) {
    $('countdown').textContent = state.stopping ? '停止中' : '生成中';
    return;
  }
  const left = Math.max(0, Math.ceil(state.settings.next_run - state.server_time));
  $('next-run').textContent = date(state.settings.next_run) + ' · 剩余 ' + left + ' 秒';
  $('countdown').textContent = left ? `${String(Math.floor(left / 60)).padStart(2,'0')} : ${String(left % 60).padStart(2,'0')}` : state.running ? '生成中' : '即将开始';
}

$('delete-auth-form').addEventListener('submit', confirmDelete);
$('delete-auth-cancel').addEventListener('click', () => { pendingDeleteIds = []; $('delete-auth-dialog').close(); });
$('delete-auth-dialog').addEventListener('cancel', event => { if (deleteBusy) { event.preventDefault(); return; } pendingDeleteIds = []; $('delete-auth-error').textContent = ''; });
setInterval(updateClock, 1000);
setInterval(() => {
  if (!$('gallery-content').hidden && !state?.timeline_tag && !polling) void refresh();
}, 15000);
refresh();
const linkedRun = new URLSearchParams(location.search).get('run');
if (/^[1-9]\d{0,17}$/.test(linkedRun || '')) PelicanDetails.show(Number(linkedRun));

$('gallery-start').addEventListener('click', () => controlTesting('start'));
$('gallery-stop').addEventListener('click', () => controlTesting('stop'));
$('gallery-once').addEventListener('click', () => controlTesting('once'));
$('delete-login-link').onclick = () => {
  $('delete-auth-dialog').close();
  void requestLogin('delete');
};
$('gallery-logout').addEventListener('click', async () => {
  if (personalMode) return;
  try {
    if ((state?.settings.enabled || state?.running || state?.preparing) && !confirm('退出会暂停生成，确认退出？')) return;
    await api('/api/auth/logout', {});
    adminAuthenticated = false;
    renderAuthState();
    operationMessage('已退出');
    await refresh(1);
  } catch (error) { operationMessage(error.message, true); }
});
function acceptServerState(value) {
  const firstSnapshot = !state;
  state = value;
  if (firstSnapshot || personalMode !== Boolean(value.personal_mode) || adminAuthenticated !== Boolean(value.authenticated)) {
    personalMode = Boolean(value.personal_mode);
    adminAuthenticated = Boolean(value.authenticated);
    renderAuthState();
  }
  renderState();
  updateSettings(value);
  PelicanRecords.update(value);
  if (entry && !signingIn && !$('auth-dialog').open && !$('login-button').disabled) openEntry();
  PelicanDetails.syncState(value);
  for (const element of document.querySelectorAll('[data-live-duration]')) {
    const id = Number(element.dataset.liveDuration);
    const run = value.timeline.find(run => run.id === id) || records.find(run => run.id === id);
    if (run) element.textContent = formatDuration(run, value.server_time);
  }
}
PelicanLive.start(value => {
  acceptServerState(value);
  $('connection').textContent = '已连接';
  $('connection').className = 'connection online';
  liveRecordSignature = JSON.stringify([value.authenticated, PelicanLive.timelineKey(value)]);
  if (!$('gallery-content').hidden && liveRecordSignature !== displayedRecordSignature && !polling && galleryRetryTimer === null) {
    void refresh();
  }
}, error => {
  $('connection').textContent = PelicanLive.errorMessage(error);
  $('connection').className = 'connection offline';
  $('plan-state').textContent = '待同步';
  renderTestingControls(); updateClock(); PelicanRecords.offline();
  $('next-run').textContent = '待同步';
  if (latestDisplayedRun?.status === 'running') {
    $('last-duration').textContent = '耗时待同步';
    $('model-status').textContent = '状态待同步';
  }
  document.querySelectorAll('[data-live-duration]').forEach(element => {
    if (state?.timeline.find(run => run.id === Number(element.dataset.liveDuration))?.status === 'running') element.textContent = '耗时待同步';
  });
});

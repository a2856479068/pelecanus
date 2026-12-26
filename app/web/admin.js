let config, loopGroups = [], editingGroupId = null, groupBusy = false;
let codexModels = [], codexCombinations = [], codexFingerprint = '', catalogLoaded = false;
let settingsLoading = false, formDirty = false, saving = false, sessionVersion = 0, draftVersion = 0;
let entry = location.hash.slice(1);
let observedAutoSync = '', groupEditKey = '';
let setup = false, signingIn = false;
const effortOrder = ['none','minimal','low','medium','high','xhigh','max','ultra'];
const effortLabels = {none:'none · 无',minimal:'minimal · 极低',low:'low · 低',medium:'medium · 中',high:'high · 高',xhigh:'xhigh · 极高',max:'max · 最大',ultra:'ultra · 超高'};

async function requestLogin(next = '') {
  if (personalMode) { operationMessage('请通过本机地址打开页面。', true); return; }
  entry = next;
  $('login-button').disabled = true;
  try {
    const status = await refreshAuth();
    if (status.authenticated) { openEntry(); return; }
    if (personalMode) { entry = ''; return; }
    setup = !status.configured;
    $('auth-title').textContent = setup ? '首次设置密码' : '登录';
    $('auth-description').textContent = setup ? (status.setup_allowed ? '请设置 6–256 位密码' : '请先在本机设置密码') : '';
    $('admin-token').minLength = setup ? 6 : 1;
    $('admin-token').autocomplete = setup ? 'new-password' : 'current-password';
    $('confirm-password-row').hidden = !setup;
    $('confirm-password').required = setup;
    $('auth-submit').textContent = setup ? '设置并登录' : '登录';
    $('auth-submit').disabled = setup && !status.setup_allowed;
    $('auth-error').textContent = '';
    $('auth-dialog').showModal();
  } catch (error) { operationMessage(error.message, true); }
  finally { $('login-button').disabled = false; }
}

$('login-button').onclick = () => requestLogin();
$('auth-dialog').oncancel = event => { if (signingIn) event.preventDefault(); };
$('auth-dialog').onclose = () => {
  $('auth-form').reset();
  if (!adminAuthenticated && !$('login-button').hidden) $('login-button').focus({preventScroll:true});
  if (!adminAuthenticated) entry = '';
};
$('auth-form').onsubmit = async event => {
  event.preventDefault();
  if (signingIn) return;
  const password = $('admin-token').value;
  if (setup && password !== $('confirm-password').value) {
    $('auth-error').textContent = '两次密码不一致';
    $('confirm-password').focus();
    return;
  }
  signingIn = $('auth-submit').disabled = $('auth-close').disabled = true;
  try {
    if (setup) {
      await api('/api/auth/setup', {password});
      setup = false;
      $('confirm-password-row').hidden = true;
      $('confirm-password').required = false;
      $('auth-title').textContent = $('auth-submit').textContent = '登录';
      $('auth-description').textContent = '';
    }
    await api('/api/auth/login', {password});
    adminAuthenticated = true;
    renderAuthState();
    $('auth-dialog').close();
    operationMessage('');
    void refresh();
    openEntry();
  } catch (error) { $('auth-error').textContent = error.message; }
  finally { signingIn = $('auth-submit').disabled = $('auth-close').disabled = false; }
};

function openEntry() {
  if (!entry) return;
  if (!['settings','records','run-records','delete'].includes(entry)) { entry = ''; return; }
  const next = entry;
  entry = '';
  if (['settings','records','run-records'].includes(location.hash.slice(1))) {
    history.replaceState(null, '', location.pathname + location.search);
  }
  if (!adminAuthenticated) { void requestLogin(next); return; }
  if (next === 'records' || next === 'run-records') PelicanUI.switchView(true);
  if (next === 'settings') void toggleSettings(true);
  if (next === 'delete' && pendingDeleteIds.length) void askDelete(pendingDeleteIds, pendingDeleteAccount);
}
window.addEventListener('hashchange', () => { entry = location.hash.slice(1); openEntry(); });

function clearWorkspace() {
  sessionVersion++;
  observedAutoSync = '';
  accountSyncController?.abort();
  catalogLoaded = settingsLoading = formDirty = groupDirty = groupBusy = saving = false;
  $('save-parameters').disabled = false;
  codexModels = []; codexCombinations = []; loopGroups = []; codexFingerprint = '';
  config = editingGroup = editingGroupId = null;
  groupEditKey = '';
  $('admin-content').hidden = true;
  PelicanUI.closeFilters();
  if ($('confirm-action').open) $('confirm-action').close('cancel');
  PelicanPrompts.clear();
  $('request-form').reset();
  setSettingsMode('group-options');
  $('drawer-state').textContent = $('drawer-model').textContent = $('drawer-error').textContent = '';
  for (const pane of settingsPanel.querySelectorAll('[role="tabpanel"]')) pane.scrollTop = 0;
  updateDrafts();
  $('loop-group-form').reset();
  closeGroupCatalog();
  $('editing-name').textContent = $('account-brief').textContent = '';
  $('account-details').open = false;
  for (const id of ['loop-group-list','group-pair-list','editing-note','group-editor-title',
                    'gallery-account-status','settings-info','parameter-message','group-result','database-message']) {
    $(id).replaceChildren();
  }
  void toggleSettings(false);
  if ($('detail-dialog').open) $('detail-dialog').close();
  detailSequence++;
  $('detail-body').replaceChildren();
  PelicanRecords.clear();
  PelicanUI.switchView(false);
  document.querySelector('.maintenance').open = false;
}

function applyCodexModels(models, combinations) {
  codexModels = models;
  codexCombinations = normalizeCombinations(combinations, models);
  if (config && !groupBusy) {
    refreshGroupPairOptions();
    renderGroups();
  }
}
function derivedCombinations(models) {
  return models.flatMap(model => {
    const efforts = Array.isArray(model.efforts) && model.efforts.length ? model.efforts : effortOrder;
    return efforts.filter(effort => effortOrder.includes(effort)).map(effort => ({model:model.model, effort}));
  });
}
function normalizeCombinations(combinations, models) {
  const knownModels = new Set(models.map(model => model.model));
  const explicit = Array.isArray(combinations);
  const pairs = explicit ? combinations.filter(pair => pair && knownModels.has(pair.model) && effortOrder.includes(pair.effort)) : [];
  const unique = [...new Map(pairs.map(pair => [`${pair.model}\u0000${pair.effort}`, pair])).values()];
  return explicit ? unique : derivedCombinations(models);
}
async function refreshCodex(manual = false) {
  if (!adminAuthenticated || state?.auto_sync === 'pending' || (!manual && catalogLoaded)) return;
  if (accountSyncing) { if (manual) accountSyncController.abort(); return; }
  const controller = new AbortController();
  accountSyncController = controller;
  accountSyncing = true;
  const status = $('gallery-account-status');
  const version = sessionVersion;
  let summary = '';
  status.classList.remove('error');
  status.textContent = manual ? '正在手动同步账号…' : '读取账号…';
  renderTestingControls();
  try {
    const result = await api(manual ? '/api/admin/codex/sync' : '/api/admin/codex/account',
      manual ? {} : undefined, {signal:controller.signal, timeoutMs:30000});
    controller.signal.throwIfAborted();
    if (!result.logged_in) {
      codexFingerprint = '';
      applyCodexModels([]);
      status.textContent = result.error_code === 'not_synced' ? '尚未同步账号' : result.message || '请先登录 Codex';
      status.classList.toggle('error', result.error_code !== 'not_synced');
      catalogLoaded = true;
      return;
    }
    if (codexFingerprint !== result.account_fingerprint) applyCodexModels([]);
    codexFingerprint = result.account_fingerprint;
    const automatic = result.identity_source === 'auto_sync';
    const source = automatic ? '自动同步' : '手动同步';
    const checked = result.checked_at ? ' · ' + PelicanLive.date(result.checked_at, !automatic) + ' ' + source : '';
    summary = (result.account_label || codexFingerprint) + checked;
    status.textContent = summary + ' · 正在同步模型…';
    const query = new URLSearchParams({account:codexFingerprint});
    const catalog = !manual && Array.isArray(result.models) ? result
      : await api(manual ? '/api/admin/codex/models' : '/api/admin/codex/models?' + query,
                  manual ? {account:codexFingerprint} : undefined, {signal:controller.signal, timeoutMs:35000});
    controller.signal.throwIfAborted();
    if (catalog.account_fingerprint !== codexFingerprint) {
      summary = ''; codexFingerprint = '';
      throw new Error('账号已变化，请重新同步');
    }
    const models = Array.isArray(catalog.models) ? catalog.models.filter(m => m && typeof m.model === 'string' && m.model) : [];
    applyCodexModels(models, catalog.combinations);
    catalogLoaded = true;
    if (!models.length) {
      status.textContent = summary + ' · ' + (result.error_code ? result.message : '未读到可用模型，请重新同步');
      status.classList.add('error');
    } else {
      status.textContent = summary + ' · ' + models.length + ' 个模型';
    }
  } catch (error) {
    if (!adminAuthenticated || version !== sessionVersion) return;
    if (!summary || error.code === 'account_changed') { codexFingerprint = ''; summary = ''; }
    catalogLoaded = false;
    applyCodexModels([]);
    status.textContent = (summary ? summary + ' · ' : '') + (controller.signal.aborted ? '同步已取消' : error.message);
    status.classList.add('error');
  } finally {
    if (manual && version === sessionVersion) PelicanLive.accountChanged();
    accountSyncing = false;
    accountSyncController = null;
    renderTestingControls();
  }
}
$('gallery-sync-account').onclick = () => refreshCodex(true);
addEventListener('pelican-account-changed', () => {
  if (accountSyncing || !adminAuthenticated) return;
  catalogLoaded = false;
  if (config || !$('records-content').hidden) void refreshCodex();
  else $('gallery-account-status').textContent = '';
});

function showSettings(values) {
  config = values;
  if (formDirty) return;
  $('timeout').value = config.timeout_seconds;
  $('retry-count').value = config.retry_count;
  $('max-tokens').value = config.max_output_tokens;
  $('guest-enabled').checked = config.guest_enabled;
  $('probe-options').hidden = !config.probe_available;
  $('probe-enabled').checked = Boolean(config.probe_enabled);
}

const settingsPanel = $('settings-panel');
const settingsTabs = [...$('settings-tabs').querySelectorAll('[role="tab"]')];
function confirmReload(event) {
  event.preventDefault();
  event.returnValue = true;
}
function updateDrafts() {
  const flags = [groupDirty, PelicanPrompts.dirty, formDirty];
  const count = flags.filter(Boolean).length;
  settingsTabs.forEach((tab,i) => {
    tab.classList.toggle('has-draft', flags[i]);
    tab.setAttribute('aria-label', tab.textContent + (flags[i] ? '，未保存' : ''));
  });
  $('draft-dot').hidden = !count;
  $('settings-toggle').title = count ? '有 ' + count + ' 项未保存，收起后保留在本页' : '生成设置';
  if (count) window.addEventListener('beforeunload', confirmReload);
  else window.removeEventListener('beforeunload', confirmReload);
}
function settingsFeedback(text, error = false) {
  if (text && !settingsPanel.open && adminAuthenticated) operationMessage(text, error);
}
function setSettingsMode(selected) {
  for (const tab of settingsTabs) {
    const active = tab.id === selected;
    tab.setAttribute('aria-selected', String(active));
    tab.tabIndex = active ? 0 : -1;
    $(tab.getAttribute('aria-controls')).hidden = !active;
    settingsPanel.querySelector('[data-for="' + tab.id + '"]').hidden = !active;
  }
  if (selected !== 'group-options') closeGroupCatalog();
  if (selected === 'prompt-options' && config) void PelicanPrompts.open();
}
settingsTabs.forEach((tab, index) => {
  tab.onclick = () => setSettingsMode(tab.id);
  tab.onkeydown = event => {
    const length = settingsTabs.length;
    const pos = {ArrowLeft:index+length-1, ArrowRight:index+1, Home:0, End:length-1}[event.key];
    if (pos == null) return;
    event.preventDefault();
    const target = settingsTabs[pos % length];
    target.click();
    target.focus();
  };
});

function renderDrawerStatus() {
  if (!settingsPanel.open) return;
  const stop = $('gallery-stop');
  const run = state?.timeline.find(item => item.id === state.running);
  const label = $('gallery-test-state').textContent || (state?.settings.enabled ? '等待下一轮' : '已暂停');
  if (stop.hidden && !state?.stopping) $('drawer-error').textContent = '';
  $('drawer-run').hidden = stop.hidden && !label.includes('失败') && PelicanLive.fresh();
  $('drawer-stop').hidden = stop.hidden;
  $('drawer-stop').disabled = stop.disabled;
  $('drawer-state').textContent = label;
  $('drawer-model').textContent = run ? run.model + ' · ' + run.effort : '';
}
$('drawer-stop').onclick = () => { if (!$('gallery-stop').disabled) void controlTesting('stop'); };

let loadSettingsController, backdropPressed = false;
function closeSettings() {
  loadSettingsController?.abort();
  $('admin-content').setAttribute('aria-busy','false');
  loadSettingsController = null;
  settingsLoading = false;
  closeGroupCatalog();
  if (settingsPanel.open) settingsPanel.close();
  $('settings-toggle').setAttribute('aria-expanded','false');
  if (adminAuthenticated) $('settings-toggle').focus({preventScroll:true});
}
function outsideDrawer(event) {
  const r = settingsPanel.getBoundingClientRect();
  return event.target === settingsPanel && (event.clientX < r.left || event.clientX > r.right ||
    event.clientY < r.top || event.clientY > r.bottom);
}
settingsPanel.onpointerdown = event => { backdropPressed = outsideDrawer(event); };
settingsPanel.onclick = event => {
  if (backdropPressed && outsideDrawer(event)) closeSettings();
  backdropPressed = false;
};
settingsPanel.oncancel = event => {
  event.preventDefault();
  const menu = settingsPanel.querySelector('.group-menu[open]');
  if (menu) { menu.open = false; menu.querySelector('summary').focus(); return; }
  if (!$('group-options-panel').hidden && !$('group-catalog').hidden) {
    closeGroupCatalog();
    $('group-picker').focus();
    return;
  }
  closeSettings();
};
$('close-settings').onclick = closeSettings;
$('settings-toggle').onclick = () => toggleSettings(!settingsPanel.open);
$('retry-settings').onclick = () => toggleSettings(true);

async function toggleSettings(open) {
  if (!open) return closeSettings();
  if (!adminAuthenticated) return;
  if (!settingsPanel.open) {
    $('account-details').open = false;
    PelicanUI.closeFilters();
    settingsPanel.showModal();
    $('settings-toggle').setAttribute('aria-expanded','true');
    $('close-settings').focus({preventScroll:true});
    $('drawer-error').textContent = '';
    renderDrawerStatus();
  }
  void refreshCodex();
  if (config) {
    if (!$('prompt-panel').hidden) void PelicanPrompts.open();
    return;
  }
  if (settingsLoading) return;
  const version = sessionVersion;
  const controller = new AbortController();
  loadSettingsController = controller;
  const signal = controller.signal;
  settingsLoading = true;
  $('retry-settings').hidden = true;
  $('settings-progress').hidden = false;
  $('settings-info').textContent = '';
  $('admin-content').setAttribute('aria-busy','true');
  const delay = setTimeout(() => {
    if (!signal.aborted) $('settings-info').textContent = '正在读取设置…';
  }, 200);
  try {
    const [values,groups] = await Promise.all(['settings','groups'].map(key => api('/api/admin/'+key, undefined, {signal})));
    if (signal.aborted || !adminAuthenticated || version !== sessionVersion) return;
    loopGroups = groups;
    showSettings(values);
    renderGroups();
    editGroup(loopGroups.find(group => group.id === config.active_group_id));
    $('settings-progress').hidden = true;
    $('admin-content').hidden = false;
    if (!$('prompt-panel').hidden) void PelicanPrompts.open();
  } catch (error) {
    if (signal.aborted || version !== sessionVersion) return;
    $('settings-info').textContent = error.message;
    $('retry-settings').hidden = false;
  } finally {
    clearTimeout(delay);
    if (loadSettingsController === controller) {
      loadSettingsController = null;
      settingsLoading = false;
      $('admin-content').setAttribute('aria-busy','false');
    }
  }
}

function updateSettings(value) {
  if (!adminAuthenticated) return;
  const autoKey = value.auto_sync ? value.auto_sync_id + ':' + value.auto_sync : '';
  if (autoKey !== observedAutoSync && !accountSyncing) {
    observedAutoSync = autoKey;
    catalogLoaded = false;
    if (value.auto_sync === 'pending') {
      codexFingerprint = '';
      applyCodexModels([]);
      $('gallery-account-status').classList.remove('error');
      $('gallery-account-status').textContent = '正在同步 Codex 账号和模型…';
    } else if (value.auto_sync) {
      void refreshCodex();
    }
  }
  if (value.account_sync_required && codexFingerprint && !accountSyncing) {
    codexFingerprint = ''; catalogLoaded = false;
    applyCodexModels([]);
    $('gallery-account-status').textContent = '尚未同步账号';
  }
  if (!config) return;
  const changed = value.settings.active_group_id !== config.active_group_id;
  const versionChanged = config.group_schedule_version !== value.settings.group_schedule_version;
  Object.assign(config, value.settings);
  if (!formDirty && !saving && config.probe_available) $('probe-enabled').checked = config.probe_enabled;
  const progressKey = JSON.stringify(value.group_edit || null);
  if (versionChanged || progressKey !== groupEditKey) {
    groupEditKey = progressKey;
    markEditingGroup();
  }
  if (value.groups && (changed || JSON.stringify(value.groups) !== JSON.stringify(loopGroups))) {
    loopGroups = value.groups;
    renderGroups();
    const group = loopGroups.find(g => g.id === editingGroupId);
    if (editingGroupId != null && !groupDirty && !groupBusy) editGroup(group);
  }
}

$('request-form').oninput = () => {
  formDirty = true;
  updateDrafts();
  draftVersion++;
  $('parameter-message').classList.remove('error');
  $('parameter-message').textContent = '未保存';
};
$('request-form').onsubmit = async event => {
  event.preventDefault();
  if (saving || !adminAuthenticated) return;
  const values = {retry_count:Number($('retry-count').value),
    timeout_seconds:Number($('timeout').value), max_output_tokens:Number($('max-tokens').value), guest_enabled:$('guest-enabled').checked};
  if (config.probe_available) values.probe_enabled = $('probe-enabled').checked;
  const version = sessionVersion;
  const draft = draftVersion;
  saving = $('save-parameters').disabled = true;
  $('parameter-message').textContent = '正在保存…';
  try {
    const saved = await api('/api/admin/settings',values);
    if (version !== sessionVersion) return;
    if (draft === draftVersion) {
      formDirty = false;
      showSettings(saved);
      $('parameter-message').textContent = '已保存';
      settingsFeedback('请求参数与访客权限已保存');
      updateDrafts();
    }
  } catch (error) {
    if (version !== sessionVersion) return;
    $('parameter-message').textContent = error.message;
    $('parameter-message').classList.add('error');
    settingsFeedback(error.message,true);
  } finally { if (version === sessionVersion) saving = $('save-parameters').disabled = false; }
};
async function groupAction(fn) {
  if (groupBusy) return;
  const version = sessionVersion;
  groupBusy = true;
  $('group-result').textContent = '正在保存…';
  $('group-result').classList.remove('error');
  renderGroups();
  updateGroupSummary();
  try { await fn(version); }
  catch (error) { if (version !== sessionVersion) return; $('group-result').textContent = error.message; $('group-result').classList.add('error'); }
  finally {
    if (version === sessionVersion) {
      groupBusy = false;
      renderGroups();
      settingsFeedback($('group-result').textContent, $('group-result').classList.contains('error'));
    }
  }
}
$('new-loop-group').addEventListener('click', () => { chooseEditor(); });
$('add-group-pair').addEventListener('click', () => { if (!groupBusy) { addGroupPair(); markGroupDirty(); } });
$('loop-group-form').addEventListener('submit', event => {
  event.preventDefault();
  if ($('save-loop-group').disabled || !$('loop-group-form').reportValidity()) return;
  groupAction(async version => {
    const live = editingPolicy();
    const saved = await api(editingGroupId === null ? '/api/admin/groups' : `/api/admin/groups/${editingGroupId}`, {
      revision:editingGroup?.revision, name:$('loop-group-name').value.trim(), enabled:$('loop-group-enabled').checked, pairs:groupPairs(), interval_seconds:Number($('loop-group-interval').value)
    });
    if (version !== sessionVersion) return;
    const groups = await api('/api/admin/groups');
    if (version !== sessionVersion) return;
    loopGroups = groups;
    closeGroupCatalog();
    editGroup(saved);
    $('group-result').textContent = live ? '待执行项已保存，当前任务不受影响。'
      : `${saved.name} 已保存 · 间隔 ${PelicanLive.interval(saved.interval_seconds)}`;
  });
});
$('loop-group-list').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (!button || groupBusy) return;
  const id = Number(button.dataset.editGroup || button.dataset.toggleGroup || button.dataset.deleteGroup);
  const group = loopGroups.find(item => item.id === id);
  if (!group) return;
  if (button.dataset.editGroup) { chooseEditor(group); return; }
  if (id === editingGroupId && groupDirty && !confirm('这会放弃本组未保存的更改，确认继续？')) return;
  if (button.dataset.deleteGroup && !confirm(`删除循环组「${group.name}」？已生成的作品和记录会保留。`)) return;
  groupAction(async version => {
    const operation = button.dataset.deleteGroup ? 'delete' : group.enabled ? 'disable' : 'enable';
    await api(`/api/admin/groups/${id}/${operation}`, {});
    if (version !== sessionVersion) return;
    const groups = await api('/api/admin/groups');
    if (version !== sessionVersion) return;
    loopGroups = groups;
    if (editingGroupId === id) editGroup(loopGroups.find(item => item.id === id));
    $('group-result').textContent = operation === 'delete' ? '已删除，保留历史作品' : operation === 'disable' ? '已停用' : '已启用';
  });
});

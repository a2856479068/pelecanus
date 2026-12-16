// Editing is independent of the running group and of the global prompt draft.
let groupDirty = false;
function filterGroups() {
  const needle = $('group-search').value.trim().toLowerCase();
  const cards = [...$('loop-group-list').querySelectorAll('[data-group-id]')];
  for (const card of cards) {
    const text = card.querySelector('h3').textContent + ' ' + card.querySelector('.group-card-models').textContent;
    card.hidden = !text.toLowerCase().includes(needle);
  }
  $('group-no-match').hidden = !cards.length || cards.some(card => !card.hidden);
}
function chooseEditor(group) {
  if (groupBusy || (groupDirty && !confirm('当前循环组还有未保存的更改，确认放弃并切换？'))) return;
  editGroup(group);
  $('loop-group-name').focus({preventScroll:true});
  if (matchMedia('(max-width:900px)').matches) $('loop-group-form').scrollIntoView({block:'start'});
}
document.getElementById('group-search').addEventListener('input', filterGroups);
document.getElementById('loop-group-form').addEventListener('input', () => groupDirty = true);
document.getElementById('loop-group-form').addEventListener('change', () => groupDirty = true);

function supportedComboEfforts(model) {
  const defined = codexCombinations.filter(pair => pair.model === model.model).map(pair => pair.effort);
  if (codexCombinations.length) return [...new Set(defined)];
  // Older servers do not send explicit pairs. Keep the fallback compatible
  // while the page is waiting for the first catalog response.
  return Array.isArray(model.efforts) && model.efforts.length ? model.efforts : effortOrder;
}
function groupPairs() {
  return [...$('group-pair-list').querySelectorAll('.group-pair-row')].map(row => ({
    model:row.querySelector('[data-group-model]').value,
    effort:row.querySelector('[data-group-effort]').value,
    repeat_count:Number(row.querySelector('[data-group-repeat]').value)
  }));
}
function fillPairEfforts(row, preferred) {
  const model = codexModels.find(item => item.model === row.querySelector('[data-group-model]').value);
  const allowed = model ? supportedComboEfforts(model) : [];
  const select = row.querySelector('[data-group-effort]');
  select.replaceChildren(...allowed.map(effort => new Option(effortLabels[effort], effort)));
  if (preferred && !allowed.includes(preferred)) {
    const unavailable = new Option(preferred, preferred);
    unavailable.disabled = true;
    select.add(unavailable);
  }
  const note = row.querySelector('.pair-warning');
  note.hidden = !preferred || allowed.includes(preferred);
  note.textContent = note.hidden ? '' : `${row.querySelector('[data-group-model]').value} · ${preferred} 当前不可用，请同步账号或调整组合。`;
  select.value = preferred || (allowed.includes(model?.default_effort) ? model.default_effort : allowed[0]) || '';
}
function addGroupPair(pair = {}) {
  const row = document.createElement('div');
  row.className = 'group-pair-row';
  row.setAttribute('role', 'group');
  row.innerHTML = '<span class="group-pair-number" aria-hidden="true"></span><label>模型<select data-group-model required></select></label><label>思考强度<select data-group-effort required></select></label><label>循环次数<input data-group-repeat type="number" min="1" max="1000" step="1" value="1" required></label><button class="button secondary" type="button" data-remove-pair>移除</button><p class="pair-warning" hidden></p>';
  row.querySelector('[data-group-repeat]').value = pair.repeat_count ?? 1;
  row.querySelector('[data-group-repeat]').addEventListener('input', updateGroupSummary);
  const select = row.querySelector('[data-group-model]');
  select.replaceChildren(new Option('选择模型', ''), ...codexModels.map(model => new Option(model.name || model.model, model.model)));
  if (pair.model && !codexModels.some(model => model.model === pair.model)) {
    const unavailable = new Option(pair.model, pair.model);
    unavailable.disabled = true;
    select.add(unavailable);
  }
  select.value = pair.model || '';
  fillPairEfforts(row, pair.effort);
  select.addEventListener('change', () => { fillPairEfforts(row); updateGroupSummary(); });
  row.querySelector('[data-group-effort]').addEventListener('change', updateGroupSummary);
  row.querySelector('[data-remove-pair]').addEventListener('click', () => { row.remove(); groupDirty = true; updateGroupSummary(); });
  $('group-pair-list').append(row);
  updateGroupSummary();
}
function refreshGroupPairOptions() {
  const pairs = groupPairs();
  $('group-pair-list').replaceChildren();
  (pairs.length ? pairs : [{}]).forEach(addGroupPair);
}
function updateGroupSummary() {
  [...$('group-pair-list').children].forEach((row, index) => {
    row.querySelector('.group-pair-number').textContent = String(index + 1).padStart(2, '0');
    row.setAttribute('aria-label', `第 ${index + 1} 个模型`);
    row.querySelector('[data-remove-pair]').setAttribute('aria-label', `移除第 ${index + 1} 个模型`);
  });
  const pairs = groupPairs();
  const countsValid = pairs.every(pair => Number.isInteger(pair.repeat_count) && pair.repeat_count >= 1 && pair.repeat_count <= 1000);
  const unique = new Map();
  let conflicts = false;
  for (const pair of pairs) {
    const key = `${pair.model}/${pair.effort}`;
    if (unique.has(key) && unique.get(key) !== pair.repeat_count) conflicts = true;
    unique.set(key, pair.repeat_count);
  }
  const supported = config?.group_schedule_version >= 2;
  const valid = supported && countsValid && !conflicts && pairs.length > 0 && pairs.every(pair => codexCombinations.some(allowed => allowed.model === pair.model && allowed.effort === pair.effort));
  $('group-selection-summary').textContent = !supported ? '请重启程序后设置模型循环次数。'
    : !codexModels.length ? '请先同步账号模型列表。'
    : !countsValid ? '循环次数需为 1–1000 的整数，默认 1 次。'
    : conflicts ? '同一模型与强度的次数不一致，请合并为一行。' : valid
    ? `${unique.size} 个模型组合 · 每轮共 ${[...unique.values()].reduce((sum, count) => sum + count, 0)} 次${unique.size < pairs.length ? '（重复组合只保存一次）' : ''}`
    : '请为每一行选择可用的模型与强度。';
  $('save-loop-group').disabled = groupBusy || !valid;
  $('add-group-pair').disabled = groupBusy || pairs.length >= 100;
  $('new-loop-group').disabled = groupBusy;
}
function editGroup(group = null) {
  groupDirty = false;
  editingGroupId = group?.id ?? null;
  $('group-editor-title').textContent = group ? group.name : '新建循环组';
  $('save-loop-group').textContent = group ? '保存更改' : '创建循环组';
  $('loop-group-name').value = group?.name || '';
  $('loop-group-enabled').checked = group?.enabled ?? true;
  $('loop-group-interval').value = group?.interval_seconds ?? 1800;
  $('group-pair-list').replaceChildren();
  const members = group?.members || [];
  (members.length ? members : [{}]).forEach(addGroupPair);
  $('group-result').textContent = '';
  markEditingGroup();
}
function markEditingGroup() {
  $('group-editor-mode').textContent = editingGroupId === null ? '新建配置'
    : editingGroupId === config?.active_group_id ? '当前运行组 · 编辑配置' : '编辑配置';
  const note = $('editing-note');
  note.hidden = !config?.active_group_name || editingGroupId === config.active_group_id;
  note.textContent = note.hidden ? '' : `运行组仍为「${config.active_group_name}」，保存此处配置不会切换运行组。`;
  for (const card of $('loop-group-list').querySelectorAll('.loop-group-card')) {
    const editing = Number(card.dataset.groupId) === editingGroupId;
    card.classList.toggle('is-editing', editing);
    const button = card.querySelector('[data-edit-group]');
    button.setAttribute('aria-pressed', String(editing));
    button.textContent = editing ? '编辑中' : '编辑';
  }
}
function renderGroups() {
  $('group-count').textContent = loopGroups.length;
  $('loop-group-list').innerHTML = loopGroups.length ? loopGroups.map(group => {
    const current = group.id === config?.active_group_id;
    const unavailable = codexModels.length && group.members.some(pair => !codexCombinations.some(allowed => allowed.model === pair.model && allowed.effort === pair.effort));
    return `<article class="loop-group-card" data-group-id="${group.id}"><div class="group-card-heading"><h3>${escapeHTML(group.name)}</h3><span class="badge ${current ? 'success' : 'neutral'}">${current ? '当前组' : group.enabled ? '已启用' : '已停用'}</span></div><p class="group-card-meta">${group.members.length} 个模型 · 每轮 ${group.members.reduce((sum, pair) => sum + (pair.repeat_count ?? 1), 0)} 次 · 间隔 ${group.interval_seconds ?? 1800} 秒</p><p class="group-card-models">${group.members.map(pair => `${escapeHTML(pair.model)} · ${escapeHTML(pair.effort)} ×${escapeHTML(pair.repeat_count ?? 1)}`).join('<br>')}</p>${unavailable ? '<p class="group-card-warning">部分模型在当前账号不可用，请编辑。</p>' : ''}<div class="action-buttons"><button class="button secondary" type="button" data-edit-group="${group.id}">编辑</button><button class="button secondary" type="button" data-toggle-group="${group.id}">${group.enabled ? '停用' : '启用'}</button><button class="button secondary delete-art-button" type="button" data-delete-group="${group.id}">删除组</button></div></article>`;
  }).join('') : '<div class="group-list-empty"><b>还没有循环组</b><p>在右侧添加模型并保存，<br>一个模型就可以开始。</p></div>';
  $('loop-group-list').querySelectorAll('button').forEach(button => { button.disabled = groupBusy; });
  markEditingGroup();
  filterGroups();
}
function renderCurrentGroup() {
  const select = $('current-group');
  const groups = loopGroups;
  const signature = JSON.stringify(groups);
  if (select.dataset.signature !== signature) {
    select.replaceChildren(new Option('请选择循环组', ''), ...groups.map(group => {
      const option = new Option(`${group.name}${group.enabled ? '' : '（已停用）'}`, group.id);
      option.disabled = !group.enabled || !group.members.length;
      return option;
    }));
    select.dataset.signature = signature;
  }
  select.value = String(config?.active_group_id ?? '');
  const active = config?.enabled || testingState?.running || testingState?.preparing || testingState?.stopping || testingState?.queued_nodes?.length;
  select.disabled = !PelicanLive.fresh() || !config?.group_schedule_version || busy || groupSelecting || Boolean(active);
  $('current-group-hint').textContent = !config?.group_schedule_version ? '本次更新需重启程序后使用循环组选择。'
    : active ? '请先暂停生成，等待当前任务收尾后再切换。'
    : config?.active_group_name ? `每张结束后等待 ${PelicanLive.interval(config.interval_seconds)}，切换组后仍暂停。`
    : '请先保存并选择循环组，一个模型也可以成组。';
}

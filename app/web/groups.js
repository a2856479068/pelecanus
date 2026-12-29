// Editing is independent of the running group and of the global prompt draft.
let groupDirty = false, editingGroup = null;
function editingPolicy() {
  return editingGroupId !== null && state?.group_edit?.group_id === editingGroupId ? state.group_edit : null;
}
function samePair(member, pair) {
  return pair && member.model === pair.model && member.effort === pair.effort
    && (member.repeat_count ?? 1) === pair.repeat_count;
}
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
  if (groupBusy || (groupDirty && !confirm('放弃未保存的更改？'))) return;
  closeGroupCatalog();
  editGroup(group);
  const target = $('loop-group-form').querySelector('input:not(:disabled):not([type=checkbox]),select:not(:disabled)') || $('add-group-pair');
  target?.focus({preventScroll:true});
  $('group-options-panel').scrollTop = 0;
}
function closeGroupCatalog() {
  $('group-catalog').hidden = true;
  $('group-picker').setAttribute('aria-expanded','false');
  $('group-search').value = '';
  filterGroups();
}
document.getElementById('group-search').addEventListener('input', filterGroups);
function markGroupDirty() {
  groupDirty = true;
  updateDrafts();
  $('group-result').textContent = '';
}
document.getElementById('loop-group-form').addEventListener('input', markGroupDirty);
document.getElementById('loop-group-form').addEventListener('change', markGroupDirty);
document.getElementById('reload-group').onclick = () => chooseEditor(loopGroups.find(item => item.id === editingGroupId));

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
  note.textContent = note.hidden ? '' : `${row.querySelector('[data-group-model]').value} · ${preferred} 暂不可用`;
  select.value = preferred || (allowed.includes(model?.default_effort) ? model.default_effort : allowed[0]) || '';
}
function addGroupPair(pair = {}) {
  const row = document.createElement('div');
  row.className = 'group-pair-row';
  row.setAttribute('role', 'group');
  row.innerHTML = '<span class="group-pair-number" aria-hidden="true"></span><label>模型 <small class="pair-state" hidden></small><select aria-label="模型" data-group-model required></select></label><label>思考强度<select data-group-effort required></select></label><label>循环次数<input data-group-repeat type="number" min="1" max="1000" step="1" value="1" required></label><button class="button secondary" type="button" data-remove-pair>移除</button><p class="pair-warning" hidden></p>';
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
  row.querySelector('[data-remove-pair]').addEventListener('click', () => { row.remove(); markGroupDirty(); updateGroupSummary(); });
  $('group-pair-list').append(row);
  updateGroupSummary();
}
function refreshGroupPairOptions() {
  const pairs = groupPairs();
  $('group-pair-list').replaceChildren();
  (pairs.length ? pairs : [{}]).forEach(addGroupPair);
}
function updateGroupSummary() {
  const policy = editingPolicy();
  const saved = loopGroups.find(group => group.id === editingGroupId);
  const pairs = groupPairs(), locked = new Set(policy?.locked_ids);
  const stale = editingGroup && editingGroup.revision !== saved?.revision;
  const lockedChange = policy && (saved?.members.some((member, i) => locked.has(member.id) && !samePair(member, pairs[i]))
    || saved && ($('loop-group-name').value !== saved.name || Number($('loop-group-interval').value) !== saved.interval_seconds
      || $('loop-group-enabled').checked !== saved.enabled));
  const conflict = Boolean(stale || lockedChange);
  const frozen = groupBusy || conflict || policy?.stopping;
  for (const id of ['loop-group-name','loop-group-interval','loop-group-enabled']) {
    $(id).disabled = Boolean(policy) || groupBusy || conflict;
  }
  $('reload-group').hidden = !conflict;
  $('reload-group').disabled = groupBusy;
  const button = $('save-loop-group');
  button.textContent = policy ? '保存待执行项' : editingGroupId === null ? '创建循环组' : '保存更改';
  const note = $('editing-note');
  note.textContent = policy ? (policy.stopping ? '正在停止生成，请稍候。'
    : '可修改待执行的模型。已开始的行及其剩余次数保持不变。')
    : config?.active_group_name && editingGroupId !== config.active_group_id ? '运行组仍为「' + config.active_group_name + '」' : '';
  note.hidden = !note.textContent;
  [...$('group-pair-list').children].forEach((row, index) => {
    const member = saved?.members[index];
    const started = locked.has(member?.id);
    const current = started && member.id === policy.current_node_id;
    const label = row.querySelector('.pair-state');
    label.hidden = !policy;
    label.textContent = !policy ? '' : conflict ? '草稿' : current ? (policy.preparing ? '准备中' : '生成中') : started ? '本轮已锁定' : '待执行';
    row.classList.toggle('pair-locked', started);
    row.classList.toggle('pair-current', current && !conflict);
    for (const field of row.querySelectorAll('select,input,button')) field.disabled = Boolean(frozen || started);
    row.querySelector('.group-pair-number').textContent = String(index + 1).padStart(2, '0');
    row.setAttribute('aria-label', `第 ${index + 1} 个模型`);
    row.querySelector('[data-remove-pair]').setAttribute('aria-label', `移除第 ${index + 1} 个模型`);
  });
  const countsValid = pairs.every(pair => Number.isInteger(pair.repeat_count) && pair.repeat_count >= 1 && pair.repeat_count <= 1000);
  const unique = new Map();
  let conflicts = false;
  for (const pair of pairs) {
    const key = `${pair.model}/${pair.effort}`;
    if (unique.has(key) && unique.get(key) !== pair.repeat_count) conflicts = true;
    unique.set(key, pair.repeat_count);
  }
  const supported = config?.group_schedule_version >= 2;
  const duplicate = Boolean(policy && unique.size !== pairs.length);
  const valid = supported && countsValid && !conflicts && !duplicate && pairs.length > 0 && pairs.every((pair, i) =>
    locked.has(saved?.members[i]?.id) || codexCombinations.some(allowed => allowed.model === pair.model && allowed.effort === pair.effort));
  $('group-selection-summary').classList.toggle('error', conflict || duplicate);
  $('group-selection-summary').textContent = stale ? '此组已在其他页面更改。请重新载入。'
    : lockedChange ? '编辑时任务已开始，当前草稿无法提交。请重新载入。'
    : duplicate ? '请为待执行行选择不同的模型或强度。'
    : !supported ? '请重启程序后设置模型循环次数。'
    : !codexModels.length ? '请先同步账号与模型'
    : !countsValid ? '循环次数需为 1–1000 的整数，默认 1 次。'
    : conflicts ? '同一模型与强度的次数不一致，请合并为一行。' : valid
    ? `${unique.size} 个模型组合 · 每轮共 ${[...unique.values()].reduce((sum, count) => sum + count, 0)} 次${unique.size < pairs.length ? '（重复组合只保存一次）' : ''}`
    : '请为每一行选择可用的模型与强度。';
  const unchanged = policy && saved && pairs.length === saved.members.length && saved.members.every((member, i) => samePair(member, pairs[i]));
  button.disabled = Boolean(frozen || !valid || unchanged);
  $('add-group-pair').disabled = Boolean(frozen || pairs.length >= 100);
  $('new-loop-group').disabled = $('group-picker').disabled = groupBusy;
  $('loop-group-form').classList.toggle('live-edit', Boolean(policy));
  $('group-interval-help').textContent = policy && saved ? '每张完成后间隔 ' + saved.interval_seconds + ' 秒' : '每张完成后计时。';
}
function editGroup(group = null) {
  groupDirty = false;
  updateDrafts();
  editingGroup = group;
  editingGroupId = group?.id ?? null;
  $('group-editor-title').textContent = $('editing-name').textContent = group ? group.name : '新建循环组';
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
    : editingGroupId === config?.active_group_id ? '当前组' : '编辑中';
  updateGroupSummary();
  for (const card of $('loop-group-list').querySelectorAll('.loop-group-card')) {
    const id = Number(card.dataset.groupId);
    const editing = id === editingGroupId;
    for (const action of card.querySelectorAll('[data-toggle-group],[data-delete-group]')) {
      action.disabled = groupBusy || state?.group_edit?.group_id === id;
    }
    card.classList.toggle('is-editing', editing);
    const button = card.querySelector('[data-edit-group]');
    button.setAttribute('aria-pressed', String(editing));
    button.textContent = editing ? '已选' : '编辑';
  }
}
function renderGroups() {
  $('group-count').textContent = loopGroups.length + ' 组';
  $('loop-group-list').innerHTML = loopGroups.length ? loopGroups.map(group => {
    const current = group.id === config?.active_group_id;
    const unavailable = codexModels.length && group.members.some(pair => !codexCombinations.some(allowed => allowed.model === pair.model && allowed.effort === pair.effort));
    return `<article class="loop-group-card" data-group-id="${group.id}"><div class="group-card-heading"><h3>${escapeHTML(group.name)}</h3><span class="badge ${current ? 'success' : 'neutral'}">${current ? '当前组' : group.enabled ? '已启用' : '已停用'}</span></div><p class="group-card-meta">${group.members.length} 个模型 · 每轮 ${group.members.reduce((sum, pair) => sum + (pair.repeat_count ?? 1), 0)} 次 · 间隔 ${group.interval_seconds ?? 1800} 秒</p><p class="group-card-models">${group.members.map(pair => `${escapeHTML(pair.model)} · ${escapeHTML(pair.effort)} ×${escapeHTML(pair.repeat_count ?? 1)}`).join('<br>')}</p>${unavailable ? '<p class="group-card-warning">部分模型在当前账号不可用，请编辑。</p>' : ''}<div class="action-buttons"><button class="button secondary" type="button" data-edit-group="${group.id}">编辑</button><details class="group-menu"><summary class="button" aria-label="管理${escapeHTML(group.name)}">更多</summary><div class="action-buttons"><button class="button secondary" type="button" data-toggle-group="${group.id}">${group.enabled ? '停用' : '启用'}</button><button class="button secondary delete-art-button" type="button" data-delete-group="${group.id}">删除组</button></div></details></div></article>`;
  }).join('') : '<div class="group-list-empty"><b>还没有循环组</b><p>添加模型并保存即可。</p></div>';
  $('loop-group-list').querySelectorAll('button').forEach(button => { button.disabled = groupBusy; });
  markEditingGroup();
  filterGroups();
}

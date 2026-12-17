window.PelicanPrompts = (() => {
  const quick = $('gallery-current-prompt'), editor = $('task-prompt-editor'), name = $('prompt-name');
  const form = $('admin-form'), list = $('prompt-list'), save = $('admin-save');
  const endpoint = '/api/admin/prompts';
  let catalog = [], activeId, editing = null, dirty = false, busy = false, loading = false;
  let signature = '', catalogVersion = '', conflict = false, failed = false;
  const versionOf = rows => JSON.stringify(rows.map(row => [row.id, row.revision]));
  const canDiscard = () => !dirty || confirm('放弃未保存的提示词更改？');
  const current = () => catalog.find(item => item.id === activeId);
  function message(text, error = false) {
    $('save-message').textContent = text;
    $('save-message').classList.toggle('error', error);
  }
  function renderQuick(rows) {
    const key = JSON.stringify(rows.map(row => [row.id, row.name]));
    if (quick.dataset.signature !== key) {
      quick.replaceChildren(...rows.map(row => new Option(row.name, row.id)));
      quick.dataset.signature = key;
    }
    if (quick.value !== String(activeId)) quick.value = String(activeId);
    quick.title = quick.selectedOptions[0]?.textContent || '';
    quick.parentElement.hidden = !rows.length;
    quick.disabled = busy || !rows.length;
  }
  function renderList() {
    const key = JSON.stringify([catalog.map(item => [item.id,item.name]),activeId,editing?.id]);
    if (list.dataset.signature === key) return;
    list.dataset.signature = key;
    list.replaceChildren(...catalog.map(item => {
      const button = document.createElement('button');
      button.type = 'button';
      button.setAttribute('aria-pressed', String(editing?.id === item.id));
      const title = document.createElement('span');
      title.textContent = item.name;
      button.title = item.name;
      button.append(title);
      if (item.id === activeId) {
        const label = document.createElement('small');
        label.textContent = '当前';
        button.append(label);
      }
      button.onclick = () => {
        if (busy || loading || item.id === editing?.id || !canDiscard()) return;
        edit(catalog.find(row => row.id === item.id));
        editor.focus({preventScroll:true});
      };
      return button;
    }));
  }
  function controls() {
    updateDrafts();
    const count = Array.from(editor.value).length;
    const valid = name.value.trim() && Array.from(name.value.trim()).length <= 60 && editor.value.trim() && count <= 4000;
    const locked = busy || loading || !editing;
    const active = editing?.id === activeId;
    $('prompt-mode').textContent = !editing ? '读取预设' : !editing.id ? '新建预设'
      : (editing.is_builtin ? '内置预设' : '编辑预设') + (active ? ' · 当前' : '');
    $('prompt-length').textContent = count + ' / 4000';
    $('prompt-length').classList.toggle('error', count > 4000);
    editor.disabled = name.disabled = busy || !editing;
    name.readOnly = Boolean(editing?.is_builtin);
    $('new-prompt').disabled = locked;
    $('copy-prompt').disabled = locked;
    $('select-prompt').hidden = !editing?.id || active;
    $('select-prompt').disabled = locked || dirty || conflict;
    $('reset-prompt').hidden = !editing?.is_builtin;
    $('delete-prompt').hidden = !editing?.id || editing.is_builtin || active;
    $('reset-prompt').disabled = $('delete-prompt').disabled = locked || conflict;
    $('reload-prompt').hidden = !conflict && !failed && !dirty;
    $('reload-prompt').disabled = busy || loading;
    $('reload-prompt').textContent = conflict || failed ? '重新载入' : '放弃更改';
    quick.disabled = busy || loading || !quick.options.length;
    save.disabled = locked || !dirty || !valid || conflict;
    form.setAttribute('aria-busy', String(busy || loading));
  }
  function edit(item, text = '') {
    editing = item;
    dirty = !item.id;
    conflict = false;
    name.value = item.name;
    editor.value = item.content;
    message(text);
    renderList();
    controls();
  }
  async function open(force = false) {
    if (!adminAuthenticated || busy || loading || (!force && catalog.length && signature === catalogVersion)) return;
    const session = sessionVersion;
    loading = true;
    controls();
    try {
      const rows = await api(endpoint);
      if (session !== sessionVersion || !adminAuthenticated) return;
      catalog = rows;
      activeId = rows.find(item => item.active).id;
      catalogVersion = versionOf(rows);
      failed = false;
      renderQuick(rows);
      const item = rows.find(row => row.id === editing?.id);
      if (!dirty || !editing) edit(item || current());
      else if (editing.id && item?.revision !== editing.revision) {
        conflict = true;
        message('预设已更改或删除。草稿已保留，可复制副本或重新载入。', true);
      }
      renderList();
    } catch (error) {
      if (session !== sessionVersion) return;
      failed = true;
      message(error.message, true);
    } finally {
      if (session === sessionVersion) { loading = false; controls(); }
    }
  }
  function update(snapshot) {
    if (busy || !snapshot.prompts) return;
    signature = versionOf(snapshot.prompts);
    activeId = snapshot.active_prompt_id;
    renderQuick(snapshot.prompts);
    if (!catalog.length && $('prompt-panel').hidden) return;
    renderList();
    controls();
    if (!failed && $('settings-panel').open && !$('prompt-panel').hidden && signature !== catalogVersion) void open();
  }
  async function mutate(path, data, action) {
    if (busy || loading || !adminAuthenticated) return;
    const session = sessionVersion;
    busy = true;
    renderTestingControls();
    controls();
    try {
      const result = await api(endpoint + path, data);
      if (session !== sessionVersion || !adminAuthenticated) return;
      if (result.active) activeId = result.id;
      if (action === 'delete') catalog = catalog.filter(item => item.id !== editing.id);
      else if (catalog.length) {
        const index = catalog.findIndex(item => item.id === result.id);
        if (index >= 0) catalog[index] = result;
        else catalog.push(result);
      }
      if (catalog.length) {
        catalogVersion = versionOf(catalog);
        renderQuick(catalog);
      }
      if (action === 'select') {
        quick.value = String(activeId);
        if (!dirty && catalog.length) edit(result);
        else renderList();
        operationMessage('已切换提示词为「' + result.name + '」，下次生成生效。');
      } else if (action === 'delete') {
        edit(current() || catalog[0], '已删除预设，历史记录已保留');
      } else {
        edit(result, action === 'reset' ? '已恢复默认提示词' : result.active ? '已保存，下次生成生效' : '已保存，尚未设为当前');
      }
    } catch (error) {
      if (session !== sessionVersion) return;
      quick.value = String(activeId);
      if (action === 'select') operationMessage(error.message, true);
      else {
        conflict = error.status === 409;
        message(error.message, true);
      }
    } finally {
      if (session === sessionVersion) {
        busy = false;
        if (action !== 'select') settingsFeedback($('save-message').textContent, $('save-message').classList.contains('error'));
        renderTestingControls();
        controls();
        PelicanLive.invalidate(false);
      }
    }
  }
  function create(copy) {
    if (busy || loading || (!copy && !canDiscard())) return;
    const prefix = Array.from(name.value.trim()).slice(0, 52).join('');
    let candidate = prefix + ' 副本', suffix = 2;
    while (catalog.some(item => item.name === candidate)) candidate = prefix + ' 副本 ' + suffix++;
    edit({name:copy ? candidate : '', content:copy ? editor.value : ''}, '保存后可设为当前');
    name.focus();
    name.select();
  }
  function select(id) {
    if (id && id !== activeId) void mutate('/' + id + '/select', {}, 'select');
  }
  quick.onchange = () => select(Number(quick.value));
  $('select-prompt').onclick = () => select(editing.id);
  $('new-prompt').onclick = () => create(false);
  $('copy-prompt').onclick = () => create(true);
  $('reload-prompt').onclick = () => {
    if (!canDiscard()) return;
    dirty = false;
    if (conflict || failed) void open(true);
    else edit(catalog.find(item => item.id === editing.id) || current());
  };
  $('reset-prompt').onclick = () => {
    if (confirm('恢复内置提示词？此预设的正文和未保存更改将被替换。'))
      void mutate('/' + editing.id + '/reset', {revision:editing.revision}, 'reset');
  };
  $('delete-prompt').onclick = () => {
    if (confirm('删除「' + editing.name + '」及未保存更改？已生成的记录将保留。'))
      void mutate('/' + editing.id + '/delete', {revision:editing.revision}, 'delete');
  };
  form.oninput = () => {
    dirty = true;
    if (!conflict) message(Array.from(name.value.trim()).length > 60 ? '名称最多 60 个字符' : '未保存');
    controls();
  };
  form.onsubmit = event => {
    event.preventDefault();
    if (save.disabled) return;
    const data = {name:name.value.trim(), content:editor.value};
    if (editing.id) data.revision = editing.revision;
    void mutate(editing.id ? '/' + editing.id : '', data, 'save');
  };
  function clear() {
    catalog = [];
    signature = catalogVersion = '';
    activeId = editing = null;
    dirty = busy = loading = conflict = failed = false;
    if (state) delete state.prompts;
    form.reset();
    renderQuick([]);
    renderList();
    message('');
    controls();
  }
  return {open, update, clear, get dirty() { return dirty; }, get busy() { return busy; }};
})();

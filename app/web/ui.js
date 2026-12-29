const $ = id => document.getElementById(id);

window.PelicanUI = (() => {
  const floatingFilter = () => document.querySelector('dialog.filter-options[open]:not(:modal)');
  const opener = panel => document.querySelector('[aria-controls="' + panel.id + '"]');
  function placeFilter(panel) {
    const rect = opener(panel).getBoundingClientRect();
    const {width,height} = panel.getBoundingClientRect();
    const left = Math.min(document.documentElement.clientWidth - width - 16, rect.right - width);
    const top = rect.bottom + height + 12 <= innerHeight ? rect.bottom + 8 : rect.top - height - 8;
    panel.style.left = Math.max(12, left) + 'px';
    panel.style.top = Math.max(12, Math.min(top, innerHeight - height - 12)) + 'px';
  }
  function closeFilters() {
    document.querySelector('dialog.filter-options[open]')?.close();
  }
  window.addEventListener('resize', () => {
    const panel = floatingFilter();
    if (panel) placeFilter(panel);
  });
  window.addEventListener('scroll', () => {
    const panel = floatingFilter();
    if (panel) {
      const rect = opener(panel).getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > innerHeight) panel.close();
      else placeFilter(panel);
    }
  }, {passive:true});
  const closeMenu = menu => {
    menu.open = false;
    if (menu.contains(document.activeElement)) menu.querySelector('summary').focus();
  };
  document.addEventListener('toggle', event => {
    const menu = event.target;
    if (!menu.matches('.dropdown[open]')) return;
    const items = menu.querySelector('[data-menu]');
    items.style.removeProperty('top');
    items.style.removeProperty('bottom');
    if (items.getBoundingClientRect().top < 0) {
      items.style.top = '100%';
      items.style.bottom = 'auto';
    }
  }, true);
  document.addEventListener('pointerdown', event => {
    const panel = floatingFilter();
    if (panel && !panel.contains(event.target) && !opener(panel).contains(event.target)) panel.close();
  },true);
  document.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!event.target.closest('#account-details')) $('account-details').open = false;
    if (button?.matches('[data-dialog]')) $(button.dataset.dialog).showModal();
    if (button?.matches('[data-close],[data-dismiss-filter]')) button.closest('dialog').close();
    if (button?.matches('button[aria-controls]') && button.id !== 'settings-toggle' && button.getAttribute('role') !== 'tab') {
      const expanded = button.getAttribute('aria-expanded') !== 'true';
      button.setAttribute('aria-expanded', String(expanded));
      if (button.classList.contains('record-expand')) button.textContent = expanded ? '收起信息' : '展开信息';
      const target = $(button.getAttribute('aria-controls'));
      if (target.matches('dialog.filter-options')) {
        if (!expanded) target.close();
        else if (matchMedia('(max-width:800px)').matches) target.showModal();
        else {
          target.show();
          placeFilter(target);
        }
      } else {
        target.hidden = !expanded;
        if (expanded && target.id === 'group-catalog') $('group-search').focus({preventScroll:true});
      }
    }
    document.querySelectorAll('.dropdown[open]').forEach(menu => {
      if (!menu.contains(event.target) || event.target.closest('[data-menu] .button')) closeMenu(menu);
    });
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || document.querySelector('dialog:modal')) return;
    const filter = floatingFilter();
    if (filter) {
      event.preventDefault();
      filter.close();
      opener(filter).focus({preventScroll:true});
      return;
    }
    if ($('account-details').open) {
      $('account-details').open = false;
      $('account-details').querySelector('summary').focus();
    }
    document.querySelectorAll('.dropdown[open]').forEach(closeMenu);
  });
  document.addEventListener('focusin', event => {
    const filter = floatingFilter();
    if (filter && !filter.contains(event.target) && !opener(filter).contains(event.target)) filter.close();
    if (!event.target.closest('#account-details')) $('account-details').open = false;
    document.querySelectorAll('.dropdown[open]').forEach(menu => {
      if (!menu.contains(event.target)) menu.open = false;
    });
  });

  // One change event per reset, even when multiple filters are cleared.
  function bindFilters(filters) {
    const panel = filters.querySelector('dialog.filter-options');
    panel.addEventListener('close', () => {
      if (panel.open) return;
      opener(panel).setAttribute('aria-expanded','false');
      panel.style.removeProperty('top');
      panel.style.removeProperty('left');
    });
    matchMedia('(max-width:800px)').addEventListener('change', () => panel.close());
    const chips = filters.querySelector('.filter-chips');
    const quick = $(filters.dataset.filters);
    const inputs = [...(quick?.querySelectorAll('select') || []), ...filters.querySelectorAll('select,input[type=search]')];
    quick?.addEventListener('change', render);
    const active = () => inputs.filter(field => field.value && field.value !== field.options?.[0]?.value);
    function clear(fields) {
      if (!fields.length || fields.some(field => field.disabled)) return;
      fields.forEach(field => field.value = field.options?.[0]?.value ?? '');
      const first = fields[0];
      first.dispatchEvent(new Event(first.type === 'search' ? 'input' : 'change', {bubbles:true}));
      if (!inputs[0].disabled && inputs[0].getClientRects().length) inputs[0].focus();
      else opener(panel).focus();
    }
    function render() {
      const fields = active();
      const signature = JSON.stringify(fields.map(field => [field.id, field.value, field.selectedOptions?.[0]?.textContent]));
      if (chips.dataset.signature === signature) return;
      chips.dataset.signature = signature;
      const buttons = fields.map(field => {
        const button = document.createElement('button');
        button.type = 'button';
        const label = field.selectedOptions?.[0]?.textContent || field.value;
        button.textContent = label + '  ×';
        button.setAttribute('aria-label', '移除筛选 ' + label);
        button.onclick = () => clear([field]);
        return button;
      });
      if (fields.length) {
        const reset = document.createElement('button');
        reset.textContent = '清除全部';
        reset.type = 'button';
        reset.onclick = () => clear(fields);
        buttons.push(reset);
      }
      chips.replaceChildren(...buttons);
    }
    filters.addEventListener('change', event => { if (event.target.matches('select')) render(); });
    filters.addEventListener('input', event => { if (event.target.type === 'search') render(); });
    filters.closest('[data-view]').querySelector('[data-reset-filters]')?.addEventListener('click', () => clear(active()));
    return render;
  }

  const renderers = [...document.querySelectorAll('[data-filters]')].map(bindFilters);
  function renderFilters() { renderers.forEach(render => render()); }

  function setBatch(view, enabled) {
    const button = view.id === 'gallery-content' ? $('batch-mode') : $('history-batch');
    button.setAttribute('aria-pressed', String(enabled));
    button.textContent = enabled ? '退出批量' : '批量管理';
    view.querySelector('.selection').hidden = !enabled;
    view.classList.toggle('selecting', enabled);
    if (!enabled) $(button.dataset.clear).click();
  }
  $('batch-mode').onclick = () => setBatch($('gallery-content'), !$('gallery-content').classList.contains('selecting'));
  $('history-batch').onclick = () => setBatch($('records-content'), !$('records-content').classList.contains('selecting'));

  function switchView(history) {
    const showHistory = history && adminAuthenticated;
    const previous = showHistory ? $('gallery-content') : $('records-content');
    previous.querySelector('dialog[open]')?.close();
    previous.querySelectorAll('.dropdown[open]').forEach(closeMenu);
    document.body.classList.toggle('history-view', showHistory);
    $('gallery-quick').hidden = $('gallery-content').hidden = $('gallery-actions').hidden = showHistory;
    $('records-content').hidden = $('history-actions').hidden = !showHistory;
    $('show-gallery').setAttribute('aria-pressed', String(!showHistory));
    $('show-history').setAttribute('aria-pressed', String(showHistory));
    if (showHistory) {
      void refreshCodex();
      PelicanRecords.open();
    } else if (adminAuthenticated) void refresh();
  }
  $('show-gallery').onclick = () => switchView(false);
  $('show-history').onclick = () => switchView(true);

  // A live refresh can arrive while a menu, checkbox or embedded animation is
  // in use. Keep unchanged DOM nodes, including their focus and native state.
  const rendered = new WeakMap();
  function reconcileRows(parent, rows, context, render, update, heading) {
    const previous = new Map();
    for (const node of parent.children) {
      const key = rendered.get(node);
      if (key) previous.set(key.id, node);
    }
    const template = document.createElement('template');
    const next = [];
    for (const row of rows) {
      const title = heading?.(row);
      if (title) next.push(title);
      const old = previous.get(row.id);
      const before = rendered.get(old);
      const signature = JSON.stringify([context, row]);
      if (before?.signature === signature) {
        next.push(old);
        continue;
      }
      template.innerHTML = render(row);
      const fresh = template.content.firstElementChild;
      const node = old && before.row.started === row.started ? update(old, fresh, before, row) : fresh;
      rendered.set(node, {id:row.id, context, row, signature});
      next.push(node);
    }
    const keep = new Set(next);
    for (const node of [...parent.children]) if (!keep.has(node)) node.remove();
    let cursor = parent.firstElementChild;
    for (const node of next) {
      if (node === cursor) cursor = cursor.nextElementSibling;
      else if (node.parentElement === parent && parent.moveBefore) parent.moveBefore(node, cursor);
      else parent.insertBefore(node, cursor);
    }
  }

  function focusPage(view, target) {
    if (view.hidden || document.querySelector('dialog[open]')) return;
    const focus = document.activeElement;
    if (focus !== document.body && !focus.closest('.gallery-pagination')) return;
    const select = view.classList.contains('selecting') && view.querySelector('input[type=checkbox]:enabled');
    (select || view.querySelector(target))?.focus({preventScroll:true});
    $('workspace').scrollIntoView({block:'start'});
  }

  function confirmAction(title, description, action) {
    const dialog = $('confirm-action');
    if (dialog.open) return Promise.resolve(false);
    const version = sessionVersion;
    $('confirm-title').textContent = title;
    $('confirm-description').textContent = description;
    $('confirm-accept').textContent = action;
    dialog.returnValue = '';
    return new Promise(resolve => {
      dialog.addEventListener('close', () => {
        resolve(dialog.returnValue === 'confirm' && version === sessionVersion && adminAuthenticated);
      }, {once:true});
      dialog.showModal();
    });
  }
  return {renderFilters, switchView, setBatch, closeFilters, confirmAction, reconcileRows, focusPage};
})();

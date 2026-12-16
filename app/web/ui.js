// Shared disclosure controls. Native forms keep their values and validation.
(() => {
  const byId = id => document.getElementById(id);
  const nav = document.querySelector('.nav-toggle');
  const closeMenu = menu => {
    menu.open = false;
    if (menu.contains(document.activeElement)) menu.querySelector('summary').focus();
  };
  document.addEventListener('click', event => {
    const button = event.target.closest('button');
    if (button?.matches('[data-dialog]')) byId(button.dataset.dialog).showModal();
    if (button?.matches('[data-close]')) button.closest('dialog').close();
    if (button?.matches('button[aria-controls]')) {
      const expanded = button.getAttribute('aria-expanded') !== 'true';
      button.setAttribute('aria-expanded', String(expanded));
      const target = byId(button.getAttribute('aria-controls'));
      if (target.matches('dialog.filter-options')) {
        if (!expanded) target.close();
        else if (matchMedia('(max-width:800px)').matches) target.showModal();
        else target.show();
      } else if (button !== nav) target.hidden = !expanded;
    } else if (!event.target.closest('.nav-links')) nav.setAttribute('aria-expanded','false');
    document.querySelectorAll('.dropdown[open]').forEach(menu => {
      if (!menu.contains(event.target) || event.target.closest('[data-menu] .button')) closeMenu(menu);
    });
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || document.querySelector('dialog[open]')) return;
    if (nav.getAttribute('aria-expanded') === 'true') {
      nav.setAttribute('aria-expanded','false');
      nav.focus();
    }
    document.querySelectorAll('.dropdown[open]').forEach(closeMenu);
  });
  document.addEventListener('focusin', event => {
    if (!event.target.closest('.topbar')) nav.setAttribute('aria-expanded','false');
    document.querySelectorAll('.dropdown[open]').forEach(menu => {
      if (!menu.contains(event.target)) menu.open = false;
    });
  });

  // One change event per reset, even when multiple filters are cleared.
  const filters = document.querySelector('[data-filters]');
  if (!filters) return;
  const panel = filters.querySelector('dialog.filter-options');
  panel.addEventListener('close', () => {
    filters.querySelector(`[aria-controls="${panel.id}"]`).setAttribute('aria-expanded','false');
  });
  matchMedia('(max-width:800px)').addEventListener('change', () => panel.close());
  const chips = filters.querySelector('.filter-chips');
  const inputs = [...filters.querySelectorAll('select,input[type=search]')];
  const active = () => inputs.filter(field => field.value && field.value !== field.options?.[0]?.value);
  function clear(fields) {
    if (!fields.length || fields.some(field => field.disabled)) return;
    fields.forEach(field => field.value = field.options?.[0]?.value ?? '');
    const first = fields[0];
    first.dispatchEvent(new Event(first.type === 'search' ? 'input' : 'change', {bubbles:true}));
    filters.querySelector('input[type=search],select').focus();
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
  document.querySelector('[data-reset-filters]')?.addEventListener('click', () => clear(active()));
  const batch = byId('batch-mode');
  batch.onclick = () => {
    const enabled = batch.getAttribute('aria-pressed') !== 'true';
    batch.setAttribute('aria-pressed', String(enabled));
    batch.textContent = enabled ? '退出批量' : '批量管理';
    document.querySelector('.selection').hidden = !enabled;
    document.body.classList.toggle('selecting', enabled);
    if (!enabled) byId(batch.dataset.clear).click();
  };
  window.PelicanUI = {renderFilters:render};
})();
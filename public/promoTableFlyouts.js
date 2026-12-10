const openFlyoutState = {
  kind: null,
  key: null,
  anchor: null,
};

function setTriggerExpanded(anchor, expanded) {
  document.querySelectorAll('.promo-row-menu__trigger, .th-filter-btn').forEach((el) => {
    el.setAttribute('aria-expanded', el === anchor && expanded ? 'true' : 'false');
  });
}

function closeTableFlyouts() {
  document.querySelectorAll('.table-flyout.is-open').forEach((el) => {
    el.classList.remove('is-open');
    el.setAttribute('hidden', '');
  });
  openFlyoutState.kind = null;
  openFlyoutState.key = null;
  openFlyoutState.anchor = null;
  setTriggerExpanded(null, false);
}

function isSameFlyoutToggle(kind, key) {
  return openFlyoutState.kind === kind && openFlyoutState.key === key;
}

function isFlyoutTriggerClick(event) {
  return Boolean(event.target.closest('.promo-row-menu__trigger, .th-filter-btn'));
}

function positionFlyout(flyout, anchorEl) {
  const rect = anchorEl.getBoundingClientRect();
  const margin = 8;
  flyout.style.position = 'fixed';
  const flyoutWidth = Math.max(flyout.offsetWidth, 184);
  flyout.style.width = `${flyoutWidth}px`;

  let top = rect.bottom + margin;
  const estimatedHeight = flyout.offsetHeight || 220;
  if (top + estimatedHeight > window.innerHeight - margin) {
    top = Math.max(margin, rect.top - estimatedHeight - margin);
  }
  flyout.style.top = `${top}px`;

  let left = rect.right - flyoutWidth;
  if (left < margin) left = rect.left;
  if (left + flyoutWidth > window.innerWidth - margin) {
    left = Math.max(margin, window.innerWidth - flyoutWidth - margin);
  }
  flyout.style.left = `${left}px`;
  flyout.style.zIndex = '1200';
}

function openPromoActionsFlyout(event, promoId) {
  event.preventDefault();
  event.stopPropagation();

  const trigger = event.currentTarget;
  const flyout = document.getElementById('promoActionsFlyout');
  if (!flyout) return;

  if (isSameFlyoutToggle('actions', promoId) && flyout.classList.contains('is-open')) {
    closeTableFlyouts();
    return;
  }

  closeTableFlyouts();

  const list = typeof allPromotions !== 'undefined' ? allPromotions : [];
  const promo =
    list.find((p) => {
      const id = typeof getPromoIdSafe === 'function' ? getPromoIdSafe(p) : p.id;
      return id === promoId;
    }) || null;

  if (!promo) return;

  const safeJs = String(promoId).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const enabled = Boolean(promo.enabled);
  const toggleLabel = enabled ? 'Disable' : 'Enable';
  const toggleMod = enabled ? 'warn' : 'success';

  flyout.innerHTML = `
    <p class="table-flyout__title">${escapeHtml(promoId)}</p>
    <ul class="table-flyout__list" role="menu">
      <li><button type="button" class="table-flyout__item" role="menuitem" onclick="closeTableFlyouts(); onActionView('${safeJs}')">${PROMO_ACTION_ICONS.view}<span>View</span></button></li>
      <li><button type="button" class="table-flyout__item table-flyout__item--primary" role="menuitem" onclick="closeTableFlyouts(); onActionEdit('${safeJs}')">${PROMO_ACTION_ICONS.edit}<span>Edit</span></button></li>
      <li><button type="button" class="table-flyout__item" role="menuitem" onclick="closeTableFlyouts(); onActionClone('${safeJs}')">${PROMO_ACTION_ICONS.clone}<span>Clone</span></button></li>
      <li><button type="button" class="table-flyout__item table-flyout__item--${toggleMod}" role="menuitem" onclick="closeTableFlyouts(); onActionToggleEnable('${safeJs}', ${enabled})">${PROMO_ACTION_ICONS.power}<span>${escapeHtml(toggleLabel)}</span></button></li>
      <li><button type="button" class="table-flyout__item table-flyout__item--danger" role="menuitem" onclick="closeTableFlyouts(); onActionSafeDelete('${safeJs}')">${PROMO_ACTION_ICONS.trash}<span>Delete</span></button></li>
    </ul>
  `;

  flyout.removeAttribute('hidden');
  flyout.classList.add('is-open');
  positionFlyout(flyout, trigger);

  openFlyoutState.kind = 'actions';
  openFlyoutState.key = promoId;
  openFlyoutState.anchor = trigger;
  setTriggerExpanded(trigger, true);
}

const COLUMN_FILTER_DEFS = {
  class: {
    label: 'Class',
    options: [
      { value: 'product', label: 'Product' },
      { value: 'order', label: 'Order' },
      { value: 'shipping', label: 'Shipping' },
    ],
  },
  status: {
    label: 'Status',
    options: [
      { value: 'live', label: 'Live' },
      { value: 'off', label: 'Offline' },
    ],
  },
  exclusivity: {
    label: 'Exclusivity',
    options: [
      { value: 'no', label: 'No' },
      { value: 'class', label: 'Class' },
      { value: 'global', label: 'Global' },
    ],
  },
};

const columnFilterSelection = {
  class: new Set(['product', 'order', 'shipping']),
  status: new Set(['live', 'off']),
  exclusivity: new Set(['no', 'class', 'global']),
};

function isColumnFilterActive(column) {
  const def = COLUMN_FILTER_DEFS[column];
  if (!def) return false;
  return columnFilterSelection[column].size < def.options.length;
}

function isAnyTableFilterActive() {
  const search = document.getElementById('searchInput');
  if (search?.value.trim()) return true;
  return Object.keys(COLUMN_FILTER_DEFS).some((col) => isColumnFilterActive(col));
}

function updateColumnFilterIndicators() {
  Object.keys(COLUMN_FILTER_DEFS).forEach((col) => {
    const btn = document.querySelector(`[data-col-filter="${col}"]`);
    if (btn) btn.classList.toggle('th-filter-btn--active', isColumnFilterActive(col));
  });
  const clearBtn = document.getElementById('clearFiltersBtn');
  clearBtn?.classList.toggle('is-active', isAnyTableFilterActive());
}

function openColumnFilterFlyout(event, column) {
  event.preventDefault();
  event.stopPropagation();

  const trigger = event.currentTarget;
  const def = COLUMN_FILTER_DEFS[column];
  if (!def) return;

  const flyout = document.getElementById('columnFilterFlyout');
  if (!flyout) return;

  if (isSameFlyoutToggle('filter', column) && flyout.classList.contains('is-open')) {
    closeTableFlyouts();
    return;
  }

  closeTableFlyouts();

  const selected = columnFilterSelection[column];
  const checks = def.options
    .map(
      (opt) => `
      <label class="col-filter-check">
        <input type="checkbox" data-filter-value="${escapeHtml(opt.value)}" ${
        selected.has(opt.value) ? 'checked' : ''
      } onchange="onColumnFilterChange('${column}', this)" />
        <span>${escapeHtml(opt.label)}</span>
      </label>`
    )
    .join('');

  flyout.innerHTML = `
    <p class="table-flyout__title">${escapeHtml(def.label)}</p>
    <div class="col-filter-options">${checks}</div>
    <div class="table-flyout__footer">
      <button type="button" class="table-flyout__link" onclick="selectAllColumnFilter('${column}')">Select all</button>
      <button type="button" class="table-flyout__link" onclick="clearColumnFilter('${column}')">Clear</button>
    </div>
  `;

  flyout.removeAttribute('hidden');
  flyout.classList.add('is-open');
  positionFlyout(flyout, trigger);

  openFlyoutState.kind = 'filter';
  openFlyoutState.key = column;
  openFlyoutState.anchor = trigger;
  setTriggerExpanded(trigger, true);
}

function onColumnFilterChange(column, inputEl) {
  const value = inputEl.getAttribute('data-filter-value');
  if (!value || !columnFilterSelection[column]) return;
  if (inputEl.checked) {
    columnFilterSelection[column].add(value);
  } else {
    columnFilterSelection[column].delete(value);
  }
  updateColumnFilterIndicators();
  if (typeof renderGrid === 'function') renderGrid();
}

function selectAllColumnFilter(column) {
  const def = COLUMN_FILTER_DEFS[column];
  if (!def) return;
  columnFilterSelection[column] = new Set(def.options.map((o) => o.value));
  updateColumnFilterIndicators();
  closeTableFlyouts();
  if (typeof renderGrid === 'function') renderGrid();
}

function clearColumnFilter(column) {
  columnFilterSelection[column] = new Set();
  updateColumnFilterIndicators();
  const flyout = document.getElementById('columnFilterFlyout');
  flyout?.querySelectorAll('input[type="checkbox"]').forEach((el) => {
    el.checked = false;
  });
  if (typeof renderGrid === 'function') renderGrid();
}

function resetColumnFilterSelectionDefaults() {
  columnFilterSelection.class = new Set(['product', 'order', 'shipping']);
  columnFilterSelection.status = new Set(['live', 'off']);
  columnFilterSelection.exclusivity = new Set(['no', 'class', 'global']);
}

function clearAllTableFilters() {
  if (typeof restoreFullCatalogFromQueryView === 'function') {
    restoreFullCatalogFromQueryView();
  }
  const search = document.getElementById('searchInput');
  if (search) search.value = '';
  resetColumnFilterSelectionDefaults();
  updateColumnFilterIndicators();
  closeTableFlyouts();
  if (typeof renderGrid === 'function') {
    renderGrid._queryMeta = null;
    renderGrid();
  }
  const btn = document.getElementById('clearFiltersBtn');
  btn?.classList.remove('is-active');
}

function matchesColumnFilters(p) {
  const cls = String(p.promotionClass || '').toLowerCase();
  const statusKey = p.enabled ? 'live' : 'off';
  const exclusivityKey = String(p.exclusivity || 'no').toLowerCase();
  const selClass = columnFilterSelection.class;
  const selStatus = columnFilterSelection.status;
  const selExclusivity = columnFilterSelection.exclusivity;
  if (selClass.size > 0 && !selClass.has(cls)) return false;
  if (selStatus.size > 0 && !selStatus.has(statusKey)) return false;
  if (selExclusivity.size > 0 && !selExclusivity.has(exclusivityKey)) return false;
  return true;
}

function wireTableFlyoutDismiss() {
  document.addEventListener(
    'click',
    (e) => {
      if (e.target.closest('.table-flyout')) return;
      if (isFlyoutTriggerClick(e)) return;
      closeTableFlyouts();
    },
    true
  );

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeTableFlyouts();
  });

  const tableScroll = document.querySelector('.promo-table-scroll');
  if (tableScroll) {
    tableScroll.addEventListener(
      'scroll',
      () => {
        if (openFlyoutState.kind) closeTableFlyouts();
      },
      { passive: true }
    );
  }

  window.addEventListener(
    'resize',
    () => {
      if (openFlyoutState.kind) closeTableFlyouts();
    },
    { passive: true }
  );
}
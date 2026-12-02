let crudModalState = {
  mode: null, // 'view' | 'edit' | 'clone' | 'delete'
  targetId: '',
  bsModal: null,
};

function getCrudModalInstance() {
  const el = document.getElementById('promoCrudModal');
  if (!el || !window.bootstrap?.Modal) return null;
  if (!crudModalState.bsModal) {
    crudModalState.bsModal = window.bootstrap.Modal.getOrCreateInstance(el);
  }
  return crudModalState.bsModal;
}

function getPromoIdSafe(promo) {
  if (typeof getPromoId === 'function') return getPromoId(promo);
  return String(promo?.id ?? promo?.promotionId ?? promo?.promotion_id ?? promo?.code ?? '').trim();
}

function getPromoNameSafe(promo) {
  if (typeof getPromoName === 'function') return getPromoName(promo);
  if (!promo) return '(no display name)';
  if (typeof promo.name === 'string') return promo.name || '(no display name)';
  if (promo.name && typeof promo.name === 'object') {
    if (promo.name.default) return promo.name.default;
    const first = Object.values(promo.name).find((v) => typeof v === 'string' && v.trim());
    if (first) return first;
  }
  return '(no display name)';
}

function extractLocalizedText(val) {
  if (!val) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'object') {
    if (typeof val.default === 'string') return val.default;
    const first = Object.values(val).find((v) => typeof v === 'string' && v.trim());
    return typeof first === 'string' ? first : '';
  }
  return '';
}

function normalizePromoClass(rawClass) {
  const v = String(rawClass || 'product').trim().toLowerCase();
  return ['product', 'order', 'shipping'].includes(v) ? v : 'product';
}

function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function setCrudModalAlert(message) {
  const alertEl = document.getElementById('promoCrudAlert');
  if (!alertEl) return;
  if (!message) {
    alertEl.classList.add('d-none');
    alertEl.textContent = '';
    return;
  }
  alertEl.classList.remove('d-none');
  alertEl.textContent = message;
}

function configureCrudModal({ mode, title, submitLabel, submitVariant = 'btn-primary', targetId = '' }) {
  crudModalState.mode = mode;
  crudModalState.targetId = targetId;
  setCrudModalAlert('');

  const titleEl = document.getElementById('promoCrudModalLabel');
  const viewPanel = document.getElementById('promoViewPanel');
  const formPanel = document.getElementById('promoFormPanel');
  const deletePanel = document.getElementById('promoDeletePanel');
  const submitBtn = document.getElementById('promoCrudSubmitBtn');

  if (titleEl) titleEl.textContent = title;

  viewPanel?.classList.toggle('d-none', mode !== 'view');
  formPanel?.classList.toggle('d-none', mode !== 'edit' && mode !== 'clone');
  deletePanel?.classList.toggle('d-none', mode !== 'delete');

  if (submitBtn) {
    const showSubmit = mode === 'edit' || mode === 'clone' || mode === 'delete';
    submitBtn.classList.toggle('d-none', !showSubmit);
    submitBtn.textContent = submitLabel || 'Save';
    submitBtn.className = `btn btn-sm ${submitVariant}${showSubmit ? '' : ' d-none'}`;
    submitBtn.disabled = false;
  }

  const modal = getCrudModalInstance();
  modal?.show();
}

async function refreshExplorerAfterCrud(statusMsg) {
  if (typeof syncPromotionsNow === 'function') {
    await syncPromotionsNow(statusMsg);
    return;
  }
  if (typeof setStatus === 'function') setStatus(statusMsg);
  if (typeof loadPromotions === 'function') await loadPromotions();
}

const PROMO_ACTION_ICONS = {
  view:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M2.25 12s3.75-7.5 9.75-7.5S21.75 12 21.75 12s-3.75 7.5-9.75 7.5S2.25 12 2.25 12Z" stroke="currentColor" stroke-width="1.75"/><circle cx="12" cy="12" r="3" stroke="currentColor" stroke-width="1.75"/></svg>',
  edit:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 20h4l10.5-10.5a2.12 2.12 0 0 0-3-3L5 17v3Z" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"/><path d="m13.5 6.5 3 3" stroke="currentColor" stroke-width="1.75"/></svg>',
  clone:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><rect x="8" y="8" width="12" height="12" rx="2" stroke="currentColor" stroke-width="1.75"/><path d="M6 16H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" stroke="currentColor" stroke-width="1.75"/></svg>',
  power:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M12 3v6" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><path d="M7.5 7.5a7 7 0 1 0 9 0" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/></svg>',
  trash:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M4 7h16" stroke="currentColor" stroke-width="1.75" stroke-linecap="round"/><path d="M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2" stroke="currentColor" stroke-width="1.75"/><path d="M7 7l1 12a1 1 0 0 0 1 .9h6a1 1 0 0 0 1-.9l1-12" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round"/></svg>',
  more:
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true"><circle cx="6" cy="12" r="1.5" fill="currentColor"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/><circle cx="18" cy="12" r="1.5" fill="currentColor"/></svg>',
};

function renderPromoActionButtons(promo) {
  const id = getPromoIdSafe(promo);
  const safeJs = id.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return `
    <button
      type="button"
      class="promo-row-menu__trigger"
      aria-label="Actions for ${escapeHtml(id)}"
      aria-haspopup="menu"
      aria-expanded="false"
      onclick="openPromoActionsFlyout(event, '${safeJs}')"
    ><span class="promo-row-menu__label">Actions</span><span class="promo-row-menu__chev" aria-hidden="true">▾</span></button>
  `;
}

async function onActionView(id) {
  if (!id) return;
  configureCrudModal({
    mode: 'view',
    title: `View Promotion: ${id}`,
    targetId: id,
  });

  document.getElementById('viewPromoId').textContent = id;
  document.getElementById('viewPromoName').textContent = 'Loading...';
  document.getElementById('viewPromoClass').textContent = '-';
  document.getElementById('viewPromoEnabled').textContent = '-';
  document.getElementById('viewPromoSearchable').textContent = '-';
  document.getElementById('viewPromoExclusivity').textContent = '-';
  document.getElementById('viewPromoArchived').textContent = '-';
  document.getElementById('viewPromoCallout').textContent = '-';
  document.getElementById('viewPromoJson').textContent = 'Fetching SCAPI details...';

  const data = await crudViewPromotion(id);
  if (!data || data.error) {
    const errMsg = data?.error || 'Failed to load promotion.';
    setCrudModalAlert(errMsg);
    document.getElementById('viewPromoJson').textContent = errMsg;
    return;
  }

  document.getElementById('viewPromoId').textContent = String(data.id || id);
  document.getElementById('viewPromoName').textContent = getPromoNameSafe(data);
  document.getElementById('viewPromoClass').textContent = String(data.promotionClass || '-');
  document.getElementById('viewPromoEnabled').textContent = Boolean(data.enabled) ? 'Yes' : 'No';
  document.getElementById('viewPromoSearchable').textContent =
    typeof data.searchable === 'boolean' ? (data.searchable ? 'Yes' : 'No') : 'Default';
  document.getElementById('viewPromoExclusivity').textContent = String(data.exclusivity || 'Default');
  document.getElementById('viewPromoArchived').textContent = Boolean(data.archived) ? 'Yes' : 'No';
  document.getElementById('viewPromoCallout').textContent = extractLocalizedText(data.calloutMsg) || '-';
  document.getElementById('viewPromoJson').textContent = JSON.stringify(data, null, 2);
}

async function populateFormFromPromotion(id, mode) {
  const cached = Array.isArray(allPromotions)
    ? allPromotions.find((p) => getPromoIdSafe(p) === id) || {}
    : {};

  let fullRecord = cached;
  try {
    const fetched = await crudViewPromotion(id);
    if (fetched && !fetched.error) {
      fullRecord = { ...cached, ...fetched };
    }
  } catch {
    // Fall back to cached row if inspect fails
  }

  const isClone = mode === 'clone';
  const isEdit = mode === 'edit';
  const idInput = document.getElementById('crudPromoId');
  const idHelp = document.getElementById('crudPromoIdHelp');

  if (idInput) {
    idInput.value = isClone ? `${id}_copy` : id;
    idInput.readOnly = !isClone;
  }
  if (idHelp) {
    idHelp.textContent = isClone
      ? 'Enter a new unique Promotion ID for the cloned promotion.'
      : 'Promotion ID is locked when editing an existing promotion.';
  }

  const baseName = getPromoNameSafe(fullRecord);
  const nameEl = document.getElementById('crudPromoName');
  const classEl = document.getElementById('crudPromoClass');
  const exclEl = document.getElementById('crudPromoExclusivity');
  const calloutEl = document.getElementById('crudPromoCallout');
  const discountEl = document.getElementById('crudPromoDiscountNote');
  const enabledEl = document.getElementById('crudPromoEnabled');
  const searchableEl = document.getElementById('crudPromoSearchable');
  const archivedEl = document.getElementById('crudPromoArchived');

  if (nameEl) nameEl.value = isClone ? `${baseName} (Copy)` : baseName;
  if (classEl) classEl.value = normalizePromoClass(fullRecord.promotionClass);
  if (exclEl) exclEl.value = String(fullRecord.exclusivity || '');
  if (calloutEl) calloutEl.value = extractLocalizedText(fullRecord.calloutMsg);
  if (discountEl) discountEl.value = String(fullRecord.discountSummary || '');

  // Only populate enabled/searchable in clone mode (or if inputs still exist)
  if (enabledEl) {
    enabledEl.checked = isClone ? false : Boolean(fullRecord.enabled);
  }
  if (searchableEl && !isEdit) {
    searchableEl.checked = Boolean(fullRecord.searchable);
  }
  if (archivedEl) {
    archivedEl.checked = Boolean(fullRecord.archived);
  }
}

async function onActionEdit(id) {
  if (!id) return;
  configureCrudModal({
    mode: 'edit',
    title: `Edit Promotion: ${id}`,
    submitLabel: 'Save Changes',
    submitVariant: 'btn-primary',
    targetId: id,
  });
  await populateFormFromPromotion(id, 'edit');
}

async function onActionClone(id) {
  if (!id) return;
  configureCrudModal({
    mode: 'clone',
    title: `Clone Promotion from: ${id}`,
    submitLabel: 'Create Clone',
    submitVariant: 'btn-info text-dark',
    targetId: id,
  });
  await populateFormFromPromotion(id, 'clone');
}

async function onActionToggleEnable(id, currentEnabled) {
  if (!id) return;
  const cached = Array.isArray(allPromotions)
    ? allPromotions.find((p) => getPromoIdSafe(p) === id) || {}
    : {};

  const targetEnabled = !Boolean(currentEnabled);
  const name = getPromoNameSafe(cached);
  const promotionClass = normalizePromoClass(cached.promotionClass);
  const exclusivity = String(cached.exclusivity || '').trim();
  const calloutMsg = extractLocalizedText(cached.calloutMsg);

  if (typeof setStatus === 'function') {
    setStatus(`${targetEnabled ? 'Enabling' : 'Disabling'} ${id}...`);
  }

  const payload = {
    promotionId: id,
    name: name === '(no display name)' ? id : name,
    promotionClass,
    enabled: targetEnabled,
    searchable: typeof cached.searchable === 'boolean' ? cached.searchable : undefined,
    archived: typeof cached.archived === 'boolean' ? cached.archived : undefined,
    exclusivity: ['no', 'class', 'global'].includes(exclusivity) ? exclusivity : undefined,
    calloutMsg: calloutMsg || undefined,
  };

  const result = await crudSavePromotion(payload);
  if (!result || result.error) {
    alert(`Status update failed: ${result?.error || 'Unknown error'}`);
    if (typeof setStatus === 'function') setStatus('Status update failed');
    return;
  }

  await refreshExplorerAfterCrud(`${targetEnabled ? 'Enabled' : 'Disabled'} ${id}`);
}

function onActionSafeDelete(id) {
  if (!id) return;
  const inputEl = document.getElementById('crudDeleteConfirmInput');
  const labelEl = document.getElementById('deleteTargetId');
  if (labelEl) labelEl.textContent = id;
  if (inputEl) inputEl.value = '';

  configureCrudModal({
    mode: 'delete',
    title: `Safe Delete: ${id}`,
    submitLabel: 'Confirm Delete',
    submitVariant: 'btn-danger',
    targetId: id,
  });
}

async function handleCrudModalSubmit(event) {
  event.preventDefault();
  setCrudModalAlert('');

  const mode = crudModalState.mode;
  const submitBtn = document.getElementById('promoCrudSubmitBtn');
  if (submitBtn) submitBtn.disabled = true;

  try {
    if (mode === 'edit' || mode === 'clone') {
      const isEdit = mode === 'edit';
      const promotionId = document.getElementById('crudPromoId')?.value.trim() || '';
      const name = document.getElementById('crudPromoName')?.value.trim() || '';
      const promotionClass = normalizePromoClass(document.getElementById('crudPromoClass')?.value);
      const exclusivityRaw = document.getElementById('crudPromoExclusivity')?.value.trim() || '';
      const calloutMsg = document.getElementById('crudPromoCallout')?.value.trim() || '';
      const discountNote = document.getElementById('crudPromoDiscountNote')?.value.trim() || '';
      const archived = Boolean(document.getElementById('crudPromoArchived')?.checked);

      const enabled = isEdit
        ? undefined
        : Boolean(document.getElementById('crudPromoEnabled')?.checked);
      const searchable = isEdit
        ? undefined
        : Boolean(document.getElementById('crudPromoSearchable')?.checked);

      if (!promotionId || !name) {
        setCrudModalAlert('Promotion ID and Display Name are required.');
        if (submitBtn) submitBtn.disabled = false;
        return;
      }

      const rawPayload = {
        promotionId,
        name,
        promotionClass,
        archived,
        exclusivity: ['no', 'class', 'global'].includes(exclusivityRaw)
          ? exclusivityRaw
          : undefined,
        calloutMsg: calloutMsg || undefined,
        discountNote: discountNote || undefined,
        ...(isEdit ? {} : { enabled}),
      };

      const payload = Object.fromEntries(
        Object.entries(rawPayload).filter(([, v]) => v !== undefined)
      );

      const result = await crudSavePromotion(payload);

      if (!result || result.error) {
        setCrudModalAlert(result?.error || 'Failed to save promotion.');
        if (submitBtn) submitBtn.disabled = false;
        return;
      }

      const successMessage = isEdit
        ? `Success: Promotion "${promotionId}" updated.`
        : `Success: Promotion "${promotionId}" cloned.`;

      getCrudModalInstance()?.hide();
      showCrudSuccessMessage(successMessage);
      await refreshExplorerAfterCrud(
        isEdit ? `Updated ${promotionId}` : `Cloned to ${promotionId}`
      );
      return;
    }

    if (mode === 'delete') {
      const expectedId = crudModalState.targetId;
      const typedId = document.getElementById('crudDeleteConfirmInput').value.trim();

      if (typedId !== expectedId) {
        setCrudModalAlert(`Please type the exact Promotion ID "${expectedId}" to confirm deletion.`);
        if (submitBtn) submitBtn.disabled = false;
        return;
      }

      const result = await crudRemovePromotion(expectedId);
      if (!result || result.error) {
        setCrudModalAlert(result?.error || 'Failed to delete promotion.');
        if (submitBtn) submitBtn.disabled = false;
        return;
      }

      getCrudModalInstance()?.hide();
      await refreshExplorerAfterCrud(
        isEdit ? `Updated ${promotionId}` : `Cloned to ${promotionId}`
      );
      showCrudSuccessMessage(successMessage);
      await refreshExplorerAfterCrud(`Deleted ${expectedId}`);
    }
  } catch (err) {
    setCrudModalAlert(err instanceof Error ? err.message : String(err));
    if (submitBtn) submitBtn.disabled = false;
  }
}

function hideCrudSuccessBanner() {
  const banner = document.getElementById('promoCrudSuccessBanner');
  if (!banner) return;
  window.clearTimeout(banner._toastTimer);
  banner._toastTimer = null;
  banner.classList.add('d-none');
  banner.classList.remove('show');
  banner.style.display = 'none';
}

function showCrudSuccessMessage(message) {
  let banner = document.getElementById('promoCrudSuccessBanner');

  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'promoCrudSuccessBanner';
    banner.setAttribute('role', 'alert');

    const headerEl =
      document.querySelector('header') ||
      document.querySelector('nav.navbar') ||
      document.querySelector('.navbar');

    const wrapper = document.createElement('div');
    wrapper.id = 'promoCrudSuccessWrapper';
    wrapper.className = 'container-fluid px-3 mt-2';
    wrapper.appendChild(banner);

    if (headerEl && headerEl.parentNode) {
      headerEl.insertAdjacentElement('afterend', wrapper);
    } else if (document.body.firstChild) {
      document.body.insertBefore(wrapper, document.body.firstChild);
    } else {
      document.body.appendChild(wrapper);
    }
  }

  window.clearTimeout(banner._toastTimer);

  banner.className =
    'alert alert-success fade show w-100 d-flex align-items-center justify-content-between py-2 px-3 mb-0';
  banner.style.display = 'flex';
  banner.innerHTML = `
    <span>${escapeHtml(message)}</span>
    <button type="button" class="btn-close ms-3" aria-label="Close"></button>
  `;

  const closeBtn = banner.querySelector('.btn-close');
  if (closeBtn) {
    closeBtn.addEventListener('click', hideCrudSuccessBanner, { once: true });
  }

  banner._toastTimer = window.setTimeout(() => {
    hideCrudSuccessBanner();
  }, 5000);
}
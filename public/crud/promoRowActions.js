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

  const dialog = document.getElementById('promoCrudDialog');
  dialog?.classList.toggle('modal-xl', mode === 'view');
  dialog?.classList.toggle('promo-sheet--view', mode === 'view');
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

async function refreshExplorerAfterCrud(statusMsg, change) {
  if (typeof setStatus === 'function') setStatus(statusMsg);
  if (change?.deletedId && typeof removeCatalogPromotion === 'function') {
    removeCatalogPromotion(change.deletedId);
    return;
  }
  if (change?.promotion && typeof patchCatalogPromotion === 'function') {
    patchCatalogPromotion(change.promotion);
    return;
  }
  if (typeof refreshPromotionCatalogFromServer === 'function') {
    await refreshPromotionCatalogFromServer({ forceRefresh: false });
  } else if (typeof loadPromotions === 'function') {
    await loadPromotions({ forceRefresh: false });
  }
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

let promoView = null;

function beginPromoView(promotionId) {
  promoView = { id: promotionId, done: {}, pending: {} };
  return promoView;
}

function isCurrentView(session) {
  return promoView === session;
}

function loadViewSlot(session, slot, factory) {
  if (Object.prototype.hasOwnProperty.call(session.done, slot)) return Promise.resolve(session.done[slot]);
  if (!session.pending[slot]) {
    session.pending[slot] = Promise.resolve()
      .then(factory)
      .then((value) => {
        if (value && value.error) throw new Error(value.error);
        if (isCurrentView(session)) session.done[slot] = value;
        return value;
      })
      .finally(() => {
        delete session.pending[slot];
      });
  }
  return session.pending[slot];
}

function activeViewSection() {
  return document.querySelector('[data-view-section].is-active')?.getAttribute('data-view-section') || 'overview';
}

function activeApiTabName() {
  return document.querySelector('[data-view-api-tab].is-active')?.getAttribute('data-view-api-tab') || 'promotion';
}

function setSectionBusy(section, busy, title) {
  if (!section) return;
  section.classList.toggle('is-loading', busy);
  let loader = section.querySelector(':scope > .section-loader');
  if (busy && !loader) {
    loader = document.createElement('div');
    loader.className = 'section-loader';
    loader.innerHTML = '<div class="catalog-loader__card" role="status"><div class="catalog-loader__ring" aria-hidden="true"></div><div class="catalog-loader__copy"><p class="catalog-loader__title"></p><p class="catalog-loader__text">Waiting for Salesforce</p></div></div>';
    section.appendChild(loader);
  }
  if (!loader) return;
  const titleEl = loader.querySelector('.catalog-loader__title');
  if (titleEl && title) titleEl.textContent = title;
  loader.hidden = !busy;
}

function setApiPanePlaceholder(id, text) {
  const host = document.getElementById(id);
  if (host) host.innerHTML = `<p class="promo-view__placeholder">${escapeHtml(text)}</p>`;
}

function campaignIdFromPromotion(promo) {
  const assignment = promo?.assignmentInformation;
  if (assignment && typeof assignment === 'object') {
    if (typeof assignment.campaignId === 'string' && assignment.campaignId.trim()) return assignment.campaignId.trim();
    if (Array.isArray(assignment.activeCampaignAssignments)) {
      for (const row of assignment.activeCampaignAssignments) {
        if (row && typeof row.campaignId === 'string' && row.campaignId.trim()) return row.campaignId.trim();
      }
    }
  }
  return typeof promo?.campaignId === 'string' ? promo.campaignId.trim() : '';
}

function couponIdsFromCommercial(commercial) {
  const ids = [...(commercial?.campaign?.coupons || []), ...(commercial?.assignment?.coupons || [])];
  const seen = new Set();
  const out = [];
  ids.forEach((id) => {
    const clean = String(id || '').trim();
    if (!clean || seen.has(clean) || out.length >= 8) return;
    seen.add(clean);
    out.push(clean);
  });
  return out;
}

function resetPromoViewChrome(id) {
  const title = document.getElementById('viewPromoTitle');
  const status = document.getElementById('viewPromoStatus');
  const kicker = document.getElementById('viewPromoKicker');
  if (title) title.textContent = id;
  if (kicker) kicker.textContent = 'Promotion';
  if (status) status.textContent = 'Loading promotion…';
  renderAttributeTable(document.getElementById('viewSystemAttrs'), []);
  renderAttributeTable(document.getElementById('viewCustomAttrs'), []);
  setHostHtml('viewPromoChips', '');
  setHostHtml('viewDiscountSummary', '<p class="promo-view__placeholder">Discount rule loads when this tab is opened.</p>');
  setPromoApiText('viewDiscountRaw', '');
  const discountStatus = document.getElementById('viewDiscountStatus');
  if (discountStatus) discountStatus.textContent = '';
  setHostHtml('viewCommercial', '<p class="promo-view__placeholder">Campaign details load when this tab is opened.</p>');
  setHostHtml('viewCoupons', '<p class="promo-view__placeholder">Coupons load when this tab is opened.</p>');
  setHostHtml('viewCustomerGroups', '<p class="promo-view__placeholder">Customer groups load when this tab is opened.</p>');
  setApiPanePlaceholder('viewApiPromotion', 'Request and response appear after getPromotion returns.');
  setApiPanePlaceholder('viewApiDiscount', 'Discount rule loads when this tab is opened.');
  setApiPanePlaceholder('viewApiRefined', 'Refined fields load with getPromotion.');
  showPromotionApiTab('promotion', { skipLoad: true });
}

function renderPromotionOverview(data) {
  const raw = { ...(data.promotion || {}) };
  const systemRows = [];
  const customRows = [];
  Object.keys(raw)
    .sort()
    .forEach((key) => {
      const row = { key, html: renderAttrValue(raw[key], key) };
      if (key.startsWith('c_')) customRows.push(row);
      else if (!key.startsWith('_')) systemRows.push(row);
    });
  renderAttributeTable(document.getElementById('viewSystemAttrs'), systemRows);
  if (customRows.length) renderAttributeTable(document.getElementById('viewCustomAttrs'), customRows);
  else setHostHtml('viewCustomAttrs', '<p class="promo-view__empty">No custom attributes on this promotion.</p>');

  const requestedId = String(data.promotionId || raw.id || '').trim();
  const name = getPromoNameSafe(raw);
  const displayName = name && name !== '(no display name)' && name !== requestedId ? name : '';
  const title = document.getElementById('viewPromoTitle');
  if (title && requestedId) title.textContent = requestedId;
  const kicker = document.getElementById('viewPromoKicker');
  if (kicker) kicker.textContent = displayName || 'Promotion';
  renderViewChips(raw);
  const call = data.call;
  const status = document.getElementById('viewPromoStatus');
  if (status) status.textContent = `getPromotion ${call?.status || 200} · ${call?.durationMs ?? '—'} ms`;
  renderApiPane('viewApiPromotion', call, raw);
  const refinedHost = document.getElementById('viewApiRefined');
  if (refinedHost) {
    refinedHost.innerHTML = `<p class="promo-view__meta">Normalized fields used by search and chat. Same getPromotion request.</p><pre class="code-block promo-json-scroll">${escapeHtml(JSON.stringify(data.refined || {}, null, 2))}</pre>`;
  }
}

function viewErrorMessage(err) {
  return err instanceof Error ? err.message : String(err || 'Request failed.');
}

async function loadPromotionPane(session, busyEl) {
  if (session.done.promotion) {
    renderPromotionOverview(session.done.promotion);
    return session.done.promotion;
  }
  if (busyEl) setSectionBusy(busyEl, true, 'Loading promotion');
  const status = document.getElementById('viewPromoStatus');
  if (status) status.textContent = 'Loading promotion…';
  try {
    const data = await loadViewSlot(session, 'promotion', () => crudGetPromotion(session.id));
    if (!isCurrentView(session)) return data;
    renderPromotionOverview(data);
    return data;
  } catch (err) {
    if (isCurrentView(session)) {
      const message = viewErrorMessage(err);
      setCrudModalAlert(message);
      if (status) status.textContent = message;
    }
    throw err;
  } finally {
    if (busyEl && isCurrentView(session)) setSectionBusy(busyEl, false);
  }
}

async function ensureCampaign(session) {
  if (session.done.campaign) return session.done.campaign;
  const promo = await loadViewSlot(session, 'promotion', () => crudGetPromotion(session.id));
  if (!isCurrentView(session)) return { commercial: {} };
  const campaignId = campaignIdFromPromotion(promo.promotion);
  if (!campaignId) {
    session.done.campaign = { commercial: {} };
    return session.done.campaign;
  }
  return loadViewSlot(session, 'campaign', () => crudGetCampaign(session.id, campaignId));
}

async function presentOverview(session) {
  try {
    await loadPromotionPane(session, document.getElementById('viewSectionOverview'));
  } catch {
    /* reported on the promotion header */
  }
}

async function presentDiscount(session) {
  if (session.done.discount) {
    renderDiscountRule(session.done.discount.discountRule, session.done.discount.call);
    renderApiPane('viewApiDiscount', session.done.discount.call, session.done.discount.discountRule?.body);
    return;
  }
  const discountSection = document.getElementById('viewSectionDiscount');
  const apiPane = document.getElementById('viewApiDiscount');
  setSectionBusy(discountSection, true, 'Loading discount rule');
  setSectionBusy(apiPane, true, 'Loading discount rule');
  try {
    const data = await loadViewSlot(session, 'discount', () => crudGetDiscountRule(session.id));
    if (!isCurrentView(session)) return;
    renderDiscountRule(data.discountRule, data.call);
    renderApiPane('viewApiDiscount', data.call, data.discountRule?.body);
  } catch (err) {
    if (!isCurrentView(session)) return;
    const result = { ok: false, error: viewErrorMessage(err) };
    renderDiscountRule(result, null);
    if (apiPane) apiPane.innerHTML = `<p class="promo-view__empty">${escapeHtml(result.error)}</p>`;
  } finally {
    if (isCurrentView(session)) {
      setSectionBusy(discountSection, false);
      setSectionBusy(apiPane, false);
    }
  }
}

async function presentCampaign(session) {
  const sectionId = activeViewSection() === 'customerGroups' ? 'viewSectionCustomerGroups' : 'viewSectionCommercial';
  const section = document.getElementById(sectionId);
  if (!session.done.campaign) {
    setSectionBusy(section, true, sectionId === 'viewSectionCustomerGroups' ? 'Loading customer groups' : 'Loading campaign');
  }
  try {
    const data = await ensureCampaign(session);
    if (!isCurrentView(session)) return;
    renderCommercial(data.commercial);
    renderCustomerGroups(data.commercial);
  } catch (err) {
    if (!isCurrentView(session)) return;
    const html = `<p class="promo-view__placeholder">${escapeHtml(viewErrorMessage(err))}</p>`;
    setHostHtml('viewCommercial', html);
    setHostHtml('viewCustomerGroups', html);
  } finally {
    if (isCurrentView(session)) {
      setSectionBusy(document.getElementById('viewSectionCommercial'), false);
      setSectionBusy(document.getElementById('viewSectionCustomerGroups'), false);
    }
  }
}

async function presentCoupons(session) {
  if (session.done.coupons) {
    renderCoupons(session.done.coupons);
    return;
  }
  const section = document.getElementById('viewSectionCoupons');
  if (!session.done.campaign) setSectionBusy(section, true, 'Loading campaign');
  try {
    const campaign = await ensureCampaign(session);
    if (!isCurrentView(session)) return;
    const ids = couponIdsFromCommercial(campaign.commercial);
    if (!ids.length) {
      session.done.coupons = { coupons: [], couponErrors: campaign.commercial?.couponErrors };
      renderCoupons(session.done.coupons);
      return;
    }
    setSectionBusy(section, true, 'Loading coupons');
    const loaded = await loadViewSlot(session, 'coupons', () => crudGetCoupons(ids));
    if (!isCurrentView(session)) return;
    renderCoupons({ coupons: loaded.coupons, couponErrors: loaded.couponErrors });
  } catch (err) {
    if (!isCurrentView(session)) return;
    setHostHtml('viewCoupons', `<p class="promo-view__placeholder">${escapeHtml(viewErrorMessage(err))}</p>`);
  } finally {
    if (isCurrentView(session)) setSectionBusy(section, false);
  }
}

async function presentApi(session) {
  if (activeApiTabName() === 'discount') {
    await presentDiscount(session);
    return;
  }
  try {
    await loadPromotionPane(session, session.done.promotion ? null : document.getElementById('viewSectionApi'));
  } catch {
    /* reported on the promotion header */
  }
}

function onActionView(id) {
  if (!id) return;
  configureCrudModal({
    mode: 'view',
    title: `View Promotion: ${id}`,
    targetId: id,
  });
  beginPromoView(id);
  resetPromoViewChrome(id);
  showPromotionViewSection('overview');
}

const ATTR_LABELS = {
  id: 'Promotion ID',
  name: 'Name',
  calloutMsg: 'Callout message',
  assignmentInformation: 'Assignment',
  promotionClass: 'Class',
  enabled: 'Enabled',
  archived: 'Archived',
  exclusivity: 'Exclusivity',
  searchable: 'Searchable',
  creationDate: 'Created',
  lastModified: 'Last modified',
  currencyCode: 'Currency',
  disableGloballyExcluded: 'Ignore global exclusions',
  tags: 'Tags',
  campaignId: 'Campaign',
  scheduleType: 'Schedule type',
  schedule: 'Schedule',
  active: 'Active',
  activeCampaignAssignments: 'Campaign assignments',
  description: 'Description',
  promotionId: 'Promotion ID',
  startDate: 'Start',
  endDate: 'End',
};

function labelForAttrKey(key) {
  if (ATTR_LABELS[key]) return ATTR_LABELS[key];
  const raw = key.startsWith('c_') ? key.slice(2) : key;
  const spaced = raw
    .replace(/[_-]+/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .trim();
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

function renderAttrKey(key) {
  const label = escapeHtml(labelForAttrKey(key));
  if (!key.startsWith('c_')) return label;
  return `${label}<span class="promo-attr-key">${escapeHtml(key)}</span>`;
}

function isLocaleKey(key) {
  return key === 'default' || /^[a-z]{2}(-[A-Za-z]{2})?$/.test(key);
}

function isLocalizedMap(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => isLocaleKey(key));
}

function isMarkupText(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length > 0 && keys.every((key) => key === 'markup' || key === 'source');
}

function markupText(value) {
  if (typeof value.markup === 'string' && value.markup.trim()) return value.markup;
  return typeof value.source === 'string' ? value.source : '';
}

function formatTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function renderLocalizedMap(value) {
  const locales = ['default', ...Object.keys(value).filter((key) => key !== 'default').sort()];
  const rows = locales
    .filter((locale) => locale in value)
    .map((locale) => {
      const entry = value[locale];
      const text = typeof entry === 'string' ? entry : isMarkupText(entry) ? markupText(entry) : '';
      const label = locale === 'default' ? 'Default' : locale;
      return `<div class="promo-attr-locale"><span>${escapeHtml(label)}</span><span>${escapeHtml(text || '—')}</span></div>`;
    })
    .join('');
  return `<div class="promo-attr-locales">${rows}</div>`;
}

function renderAttrFacts(value) {
  const entries = Object.entries(value).filter(([, entry]) => entry !== undefined);
  if (!entries.length) return '<span class="promo-attr-muted">None</span>';
  return `<dl class="promo-attr-facts">${entries
    .map(
      ([key, entry]) =>
        `<div><dt>${escapeHtml(labelForAttrKey(key))}</dt><dd>${renderAttrValue(entry, key)}</dd></div>`
    )
    .join('')}</dl>`;
}

function renderAttrValue(value, key) {
  if (value == null || value === '') return '<span class="promo-attr-muted">—</span>';
  if (typeof value === 'boolean') return escapeHtml(value ? 'Yes' : 'No');
  if (typeof value === 'number') return escapeHtml(String(value));
  if (typeof value === 'string') return escapeHtml(formatTimestamp(value) || value);
  if (isMarkupText(value)) return escapeHtml(markupText(value) || '—');
  if (isLocalizedMap(value)) return renderLocalizedMap(value);
  if (Array.isArray(value)) {
    if (!value.length) return '<span class="promo-attr-muted">None</span>';
    const primitive = value.every((item) => item == null || ['string', 'number', 'boolean'].includes(typeof item));
    if (primitive) {
      return `<ul class="promo-view__pills">${value
        .map((item) => `<li>${escapeHtml(item == null ? '—' : String(item))}</li>`)
        .join('')}</ul>`;
    }
    return `<div class="promo-attr-stack">${value
      .map((item, index) => {
        const title =
          item && typeof item === 'object'
            ? item.campaignId || item.id || item.name || `${labelForAttrKey(key || 'Item')} ${index + 1}`
            : `${labelForAttrKey(key || 'Item')} ${index + 1}`;
        const body = item && typeof item === 'object' ? renderAttrFacts(item) : renderAttrValue(item);
        return `<section class="promo-attr-card"><p class="promo-attr-card__title">${escapeHtml(String(title))}</p>${body}</section>`;
      })
      .join('')}</div>`;
  }
  if (typeof value === 'object') {
    if (!Object.keys(value).length) {
      return `<span class="promo-attr-muted">${key === 'schedule' ? 'No dates' : 'None'}</span>`;
    }
    return renderAttrFacts(value);
  }
  return escapeHtml(String(value));
}

function renderAttributeTable(host, rows) {
  if (!host) return;
  if (!rows.length) {
    host.innerHTML = '<p class="promo-view__empty">No attributes.</p>';
    return;
  }
  host.innerHTML = `<table class="promo-attr-table"><tbody>${rows
    .map((row) => `<tr><th>${renderAttrKey(row.key)}</th><td>${row.html}</td></tr>`)
    .join('')}</tbody></table>`;
}

function setPromoApiText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function setHostHtml(id, html) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

function renderViewChips(raw) {
  const className = raw.promotionClass ? String(raw.promotionClass) : '';
  const chips = [
    className ? { text: className.charAt(0).toUpperCase() + className.slice(1), tone: 'class' } : null,
    typeof raw.enabled === 'boolean'
      ? { text: raw.enabled ? 'Enabled' : 'Disabled', tone: raw.enabled ? 'live' : 'off' }
      : null,
    raw.exclusivity
      ? {
          text: `${String(raw.exclusivity).charAt(0).toUpperCase()}${String(raw.exclusivity).slice(1)} exclusivity`,
          tone: 'exclusivity',
        }
      : null,
    typeof raw.archived === 'boolean'
      ? { text: raw.archived ? 'Archived' : 'Active record', tone: raw.archived ? 'archived' : 'record' }
      : null,
  ].filter(Boolean);
  setHostHtml(
    'viewPromoChips',
    chips.map((chip) => `<span class="promo-view__chip promo-view__chip--${chip.tone}">${escapeHtml(chip.text)}</span>`).join('')
  );
}

function renderStatusMark(on, yes, no) {
  const live = Boolean(on);
  return `<span class="promo-status ${live ? 'is-on' : 'is-off'}">${escapeHtml(live ? yes : no)}</span>`;
}

function formatWhen(value) {
  if (!value) return '';
  return formatTimestamp(value) || String(value);
}

function formatScheduleRange(start, end) {
  const opened = formatWhen(start);
  const closed = formatWhen(end);
  if (!opened && !closed) return 'Always on';
  return `${opened || 'Open'} → ${closed || 'Open'}`;
}

function friendlyApiError(result, call) {
  const raw = String(result?.error || call?.error || '').trim();
  if (!raw) return 'This API did not return a document.';
  try {
    const parsed = JSON.parse(raw);
    return parsed.detail || parsed.title || raw;
  } catch {
    return raw;
  }
}

function resourceStatusLine(result, call) {
  if (!result && !call) return 'Not requested';
  const status = call?.status || result?.status || '—';
  const ms = call?.durationMs ?? '—';
  if (result?.ok === false || call?.ok === false) return `${status} · ${ms} ms`;
  return `${status} · ${ms} ms`;
}

function renderIdList(values) {
  if (!Array.isArray(values) || !values.length) return '<p class="promo-view__empty">None</p>';
  return `<ul class="promo-view__pills">${values
    .map((item) => `<li>${escapeHtml(typeof item === 'string' ? item : JSON.stringify(item))}</li>`)
    .join('')}</ul>`;
}

function renderDiscountBlock(label, value) {
  if (value == null) return '';
  if (!Array.isArray(value) && typeof value === 'object' && !Object.keys(value).length) return '';
  const inner = Array.isArray(value)
    ? renderIdList(value)
    : `<pre class="code-block promo-json-scroll">${escapeHtml(JSON.stringify(value, null, 2))}</pre>`;
  return `<section class="promo-view__block"><h4>${escapeHtml(label)}</h4>${inner}</section>`;
}

function discountFact(label, value) {
  if (value == null || value === '') return '';
  const text = typeof value === 'boolean' ? (value ? 'Yes' : 'No') : String(value);
  return `<div><dt>${escapeHtml(label)}</dt><dd>${escapeHtml(text)}</dd></div>`;
}

function formatDiscountMoney(amount) {
  if (!amount || typeof amount !== 'object') return '';
  const currency = amount.currencyMnemonic || '';
  if (amount.value == null) return currency;
  return currency ? `${amount.value} ${currency}` : String(amount.value);
}

function formatDiscountValue(discount) {
  if (!discount || typeof discount !== 'object') return '';
  const type = String(discount.type || 'discount');
  if (discount.percentage != null) return `${discount.percentage}% · ${type}`;
  if (discount.amount) return `${formatDiscountMoney(discount.amount)} · ${type}`;
  if (discount.priceBookId) return `${discount.priceBookId} · ${type}`;
  if (Array.isArray(discount.bonusProducts) && discount.bonusProducts.length) {
    return `${type} · ${discount.bonusProducts.join(', ')}`;
  }
  return type;
}

function renderQualifierCondition(condition) {
  if (!condition || typeof condition !== 'object') return '';
  const bits = [condition.type, condition.operator, condition.attributeId, condition.optionId].filter(Boolean);
  if (condition.catalogId) bits.push(`catalog ${condition.catalogId}`);
  const values = Array.isArray(condition.values)
    ? condition.values.map((value) => (typeof value === 'string' || typeof value === 'number' ? String(value) : JSON.stringify(value)))
    : [];
  const label = `${bits.join(' · ')}${values.length ? `: ${values.join(', ')}` : ''}`;
  return `<li>${escapeHtml(label)}</li>`;
}

function renderConditionGroups(label, groups) {
  if (!Array.isArray(groups) || !groups.length) return '';
  const lists = groups
    .map((group) => {
      const conditions = Array.isArray(group?.conditions) ? group.conditions : [];
      if (!conditions.length) return '';
      return `<ul class="promo-view__pills">${conditions.map(renderQualifierCondition).join('')}</ul>`;
    })
    .filter(Boolean)
    .join('');
  if (!lists) return '';
  return `<section class="promo-view__block"><h4>${escapeHtml(label)}</h4>${lists}</section>`;
}

function renderProductSpecification(spec) {
  if (!spec || typeof spec !== 'object') return '<p class="promo-view__empty">None</p>';
  const html = `${renderConditionGroups('Included', spec.includedProducts)}${renderConditionGroups('Excluded', spec.excludedProducts)}`;
  return html || '<p class="promo-view__empty">None</p>';
}

function renderPromotionRule(rule) {
  const facts = [
    discountFact('Class', rule.promotionClass),
    discountFact('Discount', formatDiscountValue(rule.discount)),
    discountFact('Max applications', rule.maxApplications),
    discountFact('Identical products', rule.identicalProducts),
    discountFact('Prorate', rule.prorate),
    discountFact('Disable global excluded products', rule.disableGlobalExcludedProducts),
    discountFact('Discount only qualifying products', rule.discountOnlyQualifyingProducts),
    discountFact('Exclude discounted products', rule.excludeDiscountedProducts),
    discountFact('Enable upsells', rule.enableUpsells),
    discountFact('Upsell threshold', formatDiscountMoney(rule.upsellThreshold)),
    discountFact('Prohibit nonqualifying products', rule.prohibitNonqualifyingProducts),
  ].join('');
  const tiers = Array.isArray(rule.tiers) && rule.tiers.length
    ? `<section class="promo-view__block"><h4>Tiers</h4><ul class="promo-view__pills">${rule.tiers
        .map((tier) => {
          const line = `${tier?.conditionType || 'threshold'} ${tier?.threshold ?? ''} → ${formatDiscountValue(tier?.discount) || '—'}`;
          return `<li>${escapeHtml(line)}</li>`;
        })
        .join('')}</ul></section>`
    : '';
  const bogo = rule.bogo && typeof rule.bogo === 'object'
    ? `<section class="promo-view__block"><h4>BOGO</h4><dl class="promo-view__facts">${discountFact('Threshold', rule.bogo.threshold)}${discountFact('Eligible quantity', rule.bogo.eligibleQuantity)}${discountFact('Exact eligible quantity', rule.bogo.requireExactEligibleQuantity)}${discountFact('Discount', formatDiscountValue(rule.bogo.discount))}</dl></section>`
    : '';
  const shippingIds = rule.shippingMethodQualifiers?.methodIds;
  const shipping = Array.isArray(shippingIds)
    ? `<section class="promo-view__block"><h4>Shipping methods</h4>${renderIdList(shippingIds)}</section>`
    : '';
  const known = new Set([
    'promotionClass',
    'discount',
    'tiers',
    'bogo',
    'maxApplications',
    'identicalProducts',
    'prorate',
    'disableGlobalExcludedProducts',
    'discountOnlyQualifyingProducts',
    'excludeDiscountedProducts',
    'enableUpsells',
    'upsellThreshold',
    'shippingMethodQualifiers',
    'prohibitNonqualifyingProducts',
  ]);
  const extras = Object.keys(rule)
    .filter((key) => !known.has(key))
    .map((key) => renderDiscountBlock(key, rule[key]))
    .join('');
  const factsHtml = facts ? `<dl class="promo-view__facts">${facts}</dl>` : '';
  return `${factsHtml}${tiers}${bogo}${shipping}${extras}` || '<p class="promo-view__empty">The promotion rule had no fields.</p>';
}

function parseSalesforceFault(result, call) {
  const raw = String(result?.error || call?.error || '').trim();
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function discountRuleNotServed(result, call) {
  const fault = parseSalesforceFault(result, call);
  const status = Number(result?.status || call?.status);
  return status === 404 && String(fault?.type || '').includes('promotion-not-found');
}

function renderDiscountRule(result, call) {
  const status = document.getElementById('viewDiscountStatus');
  const body = result?.body && typeof result.body === 'object' ? result.body : null;
  const fault = parseSalesforceFault(result, call);
  const notServed = discountRuleNotServed(result, call);
  if (status) {
    status.textContent = notServed
      ? `${resourceStatusLine(result, call)} · rule not returned`
      : resourceStatusLine(result, call);
  }
  setPromoApiText('viewDiscountRaw', JSON.stringify(body ?? fault ?? result ?? {}, null, 2));
  const requestUrl = call?.url
    ? `<p class="promo-view__meta">${escapeHtml(call.method || 'GET')} ${escapeHtml(call.url)}</p>`
    : '';
  if (notServed) {
    const where = [fault?.promotionId, fault?.siteId].filter(Boolean).join(' on ');
    const target = where ? ` for ${where}` : '';
    setHostHtml(
      'viewDiscountSummary',
      `<p class="promo-view__note">This promotion exists. Salesforce did not return its discount rule.</p>
      <p class="promo-view__lede">The discount-rule request${escapeHtml(target)} returned promotion-not-found. On this instance that endpoint does not serve the rule configured in Business Manager, even when the promotion details load. The discount amount, qualifying products, and tiers are not part of getPromotion.</p>
      ${requestUrl}`
    );
    return;
  }
  if (!result?.ok || !body) {
    const title = fault?.title ? `${fault.title}. ` : '';
    const detail = fault?.detail || friendlyApiError(result, call);
    setHostHtml(
      'viewDiscountSummary',
      `${requestUrl}<p class="promo-view__empty">${escapeHtml(`${title}${detail}`)}</p>`
    );
    return;
  }

  const rule = body.promotionRule && typeof body.promotionRule === 'object'
    ? body.promotionRule
    : body.discountRule && typeof body.discountRule === 'object'
      ? body.discountRule
      : null;
  const known = new Set([
    'promotionRule',
    'discountRule',
    'qualifyingProducts',
    'discountedProducts',
    'excludedProducts',
    'paymentMethodQualifiers',
  ]);
  const paymentIds = body.paymentMethodQualifiers?.methodIds;
  const sections = [
    `<section class="promo-view__block"><h4>Promotion rule</h4>${rule ? renderPromotionRule(rule) : '<p class="promo-view__empty">No promotionRule was returned.</p>'}</section>`,
    `<section class="promo-view__block"><h4>Qualifying products</h4>${renderProductSpecification(body.qualifyingProducts)}</section>`,
    `<section class="promo-view__block"><h4>Discounted products</h4>${renderProductSpecification(body.discountedProducts)}</section>`,
    `<section class="promo-view__block"><h4>Excluded products</h4>${renderProductSpecification(body.excludedProducts)}</section>`,
    `<section class="promo-view__block"><h4>Payment methods</h4>${
      Array.isArray(paymentIds)
        ? renderIdList(paymentIds)
        : body.paymentMethodQualifiers
          ? `<pre class="code-block promo-json-scroll">${escapeHtml(JSON.stringify(body.paymentMethodQualifiers, null, 2))}</pre>`
          : '<p class="promo-view__empty">None</p>'
    }</section>`,
    ...Object.keys(body)
      .filter((key) => !known.has(key))
      .map((key) => renderDiscountBlock(key, body[key])),
  ];
  setHostHtml('viewDiscountSummary', `${requestUrl}${sections.join('')}`);
}

function renderFactList(label, values) {
  const items = Array.isArray(values) ? values.filter(Boolean) : [];
  return `<div><dt>${escapeHtml(label)}</dt><dd>${items.length ? escapeHtml(items.join(', ')) : 'None'}</dd></div>`;
}

function renderCommercial(context) {
  if (!context || !context.campaignId) {
    setHostHtml('viewCommercial', '<p class="promo-view__placeholder">This promotion has no campaign assignment.</p>');
    return;
  }
  const campaign = context.campaign || {};
  const custom = Object.entries(campaign)
    .filter(([key, value]) => key.startsWith('c_') && value != null && value !== '')
    .map(([key, value]) => `<div><dt>${escapeHtml(labelForAttrKey(key))}</dt><dd>${escapeHtml(typeof value === 'string' ? value : JSON.stringify(value))}</dd></div>`)
    .join('');
  const assignments = Array.isArray(context.assignments) ? context.assignments : [];
  const assignment = context.assignment || {};
  const assignmentBits = [
    assignment.rank != null ? `Rank ${assignment.rank}` : '',
    typeof assignment.enabled === 'boolean' ? (assignment.enabled ? 'Enabled' : 'Disabled') : '',
    assignment.couponsBased ? 'Coupon based' : '',
    assignment.customerGroupsBased ? 'Customer-group based' : '',
    assignment.sourceCodeBased ? 'Source-code based' : '',
  ].filter(Boolean);
  const assignedHtml = assignments.length
    ? `<ul class="promo-view__pills">${assignments
        .slice(0, 40)
        .map((row) => `<li>${escapeHtml(`${row.promotionId || ''}${row.rank != null ? ` · rank ${row.rank}` : ''}`)}</li>`)
        .join('')}</ul>`
    : '<p class="promo-view__empty">No assigned promotions returned.</p>';
  const description = campaign.description ? `<p class="promo-view__lede">${escapeHtml(campaign.description)}</p>` : '';
  setHostHtml(
    'viewCommercial',
    `<article class="promo-view__panel">
      <header class="promo-view__panel-head">
        <div>
          <p class="promo-view__eyebrow">Campaign</p>
          <h4>${escapeHtml(context.campaignId)}</h4>
          ${description}
        </div>
        ${renderStatusMark(campaign.enabled, 'Enabled', 'Disabled')}
      </header>
      <dl class="promo-view__facts">
        <div><dt>Schedule</dt><dd>${escapeHtml(formatScheduleRange(campaign.startDate, campaign.endDate))}</dd></div>
        <div><dt>Created</dt><dd>${escapeHtml(formatWhen(campaign.creationDate) || 'None')}</dd></div>
        <div><dt>Last modified</dt><dd>${escapeHtml(formatWhen(campaign.lastModified) || 'None')}</dd></div>
        ${renderFactList('Customer groups', campaign.customerGroups?.length ? campaign.customerGroups : ['Everyone'])}
        ${renderFactList('Source code groups', campaign.sourceCodeGroups)}
        ${renderFactList('Campaign coupons', campaign.coupons)}
        ${custom}
        <div><dt>This assignment</dt><dd>${assignmentBits.length ? escapeHtml(assignmentBits.join(' · ')) : 'Not returned'}</dd></div>
      </dl>
    </article>
    <article class="promo-view__panel">
      <header class="promo-view__panel-head">
        <div>
          <p class="promo-view__eyebrow">Campaign</p>
          <h4>Assigned promotions</h4>
        </div>
        <span class="promo-view__count">${assignments.length}</span>
      </header>
      ${assignedHtml}
    </article>
    ${context.campaignError ? `<p class="promo-view__placeholder">${escapeHtml(context.campaignError)}</p>` : ''}`
  );
}

function couponTypeLabel(type) {
  const labels = {
    single_code: 'Single code',
    multiple_codes: 'Multiple codes',
    system_codes: 'System codes',
  };
  return labels[type] || type || 'Unknown';
}

function formatCouponValue(value) {
  if (value == null || value === '') return 'None';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((item) => formatCouponValue(item)).join(', ') || 'None';
  if (typeof value === 'object') {
    return Object.entries(value)
      .filter(([, entry]) => entry != null && entry !== '')
      .map(([key, entry]) => `${labelForAttrKey(key)}: ${formatCouponValue(entry)}`)
      .join('; ') || 'None';
  }
  return String(value);
}

function renderCouponCard(coupon) {
  const skip = new Set([
    'couponId',
    'description',
    'enabled',
    'type',
    'creationDate',
    'lastModified',
    'totalCodesCount',
    'exportedCodeCount',
    'redemptionCount',
    'redemptionLimits',
    'singleCode',
  ]);
  const extra = Object.entries(coupon)
    .filter(([key, value]) => !skip.has(key) && value != null && value !== '')
    .map(([key, value]) => `<div><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(formatCouponValue(value))}</dd></div>`)
    .join('');
  const description = coupon.description ? `<p class="promo-view__lede">${escapeHtml(coupon.description)}</p>` : '';
  return `<article class="promo-view__panel">
    <header class="promo-view__panel-head">
      <div>
        <p class="promo-view__eyebrow">Coupon</p>
        <h4>${escapeHtml(coupon.couponId || 'Coupon')}</h4>
        ${description}
      </div>
      ${renderStatusMark(coupon.enabled, 'Enabled', 'Disabled')}
    </header>
    <dl class="promo-view__facts">
      <div><dt>Type</dt><dd>${escapeHtml(couponTypeLabel(coupon.type))}</dd></div>
      <div><dt>Created</dt><dd>${escapeHtml(formatWhen(coupon.creationDate) || 'None')}</dd></div>
      <div><dt>Last modified</dt><dd>${escapeHtml(formatWhen(coupon.lastModified) || 'None')}</dd></div>
      <div><dt>Total codes</dt><dd>${escapeHtml(coupon.totalCodesCount != null ? String(coupon.totalCodesCount) : 'None')}</dd></div>
      <div><dt>Exported codes</dt><dd>${escapeHtml(coupon.exportedCodeCount != null ? String(coupon.exportedCodeCount) : 'None')}</dd></div>
      <div><dt>Redemptions</dt><dd>${escapeHtml(coupon.redemptionCount != null ? String(coupon.redemptionCount) : '0')}</dd></div>
      <div><dt>Redemption limits</dt><dd>${escapeHtml(formatCouponValue(coupon.redemptionLimits))}</dd></div>
      ${extra}
    </dl>
  </article>`;
}

function renderCoupons(context) {
  const coupons = Array.isArray(context?.coupons) ? context.coupons : [];
  const errors = Array.isArray(context?.couponErrors) ? context.couponErrors : [];
  if (!coupons.length && !errors.length) {
    setHostHtml('viewCoupons', '<p class="promo-view__placeholder">Coupons not configured.</p>');
    return;
  }
  const cards = coupons.map((coupon) => renderCouponCard(coupon)).join('');
  const errorHtml = errors.length
    ? `<p class="promo-view__empty">${escapeHtml(errors.join(' '))}</p>`
    : '';
  setHostHtml('viewCoupons', `${cards}${errorHtml}`);
}

function customerGroupTypeLabel(type) {
  const labels = { system: 'System', dynamic: 'Dynamic', static: 'Static' };
  return labels[type] || type || 'Unknown';
}

function renderCustomerGroupCard(group) {
  const skip = new Set(['id', 'description', 'type', 'memberCount', 'rule', 'creationDate', 'lastModified', 'inDeletion', 'implicitDefault']);
  const extra = Object.entries(group)
    .filter(([key, value]) => !skip.has(key) && value != null && value !== '')
    .map(([key, value]) => `<div><dt>${escapeHtml(key)}</dt><dd>${escapeHtml(formatCouponValue(value))}</dd></div>`)
    .join('');
  const rule = group.rule && typeof group.rule === 'object' ? group.rule.description : '';
  const members = group.implicitDefault
    ? 'All customers'
    : group.memberCount != null
      ? String(group.memberCount)
      : '';
  const description = group.description && group.description !== group.id ? group.description : '';
  const lede = description ? `<p class="promo-view__lede">${escapeHtml(description)}</p>` : '';
  return `<article class="promo-view__panel">
    <header class="promo-view__panel-head">
      <div>
        <p class="promo-view__eyebrow">Customer group</p>
        <h4>${escapeHtml(group.id || 'Everyone')}</h4>
        ${lede}
      </div>
      <span class="promo-view__chip promo-view__chip--class">${escapeHtml(customerGroupTypeLabel(group.type))}</span>
    </header>
    <dl class="promo-view__facts">
      ${members ? `<div><dt>Members</dt><dd>${escapeHtml(members)}</dd></div>` : ''}
      ${rule ? `<div><dt>Rule</dt><dd>${escapeHtml(rule)}</dd></div>` : ''}
      ${group.creationDate ? `<div><dt>Created</dt><dd>${escapeHtml(formatWhen(group.creationDate))}</dd></div>` : ''}
      ${group.lastModified ? `<div><dt>Last modified</dt><dd>${escapeHtml(formatWhen(group.lastModified))}</dd></div>` : ''}
      ${group.inDeletion ? '<div><dt>Marked for deletion</dt><dd>Yes</dd></div>' : ''}
      ${extra}
    </dl>
  </article>`;
}

function renderCustomerGroups(context) {
  const groups = Array.isArray(context?.customerGroups) && context.customerGroups.length
    ? context.customerGroups
    : [{ id: 'Everyone', description: 'Everyone', type: 'system', implicitDefault: true }];
  const note = groups.some((group) => group.implicitDefault)
    ? '<p class="promo-view__note">No customer group is assigned. Salesforce Commerce qualifies every customer through the system group Everyone.</p>'
    : '';
  const error = context?.customerGroupError
    ? `<p class="promo-view__empty">${escapeHtml(context.customerGroupError)}</p>`
    : '';
  setHostHtml('viewCustomerGroups', `${note}${groups.map((group) => renderCustomerGroupCard(group)).join('')}${error}`);
}

function renderApiPane(hostId, call, fallbackBody) {
  const host = document.getElementById(hostId);
  if (!host) return;
  const request = call?.request || { method: 'GET', note: 'Request details were not returned.' };
  const response = call?.response ?? fallbackBody ?? {};
  host.innerHTML = `<p class="promo-view__meta">${escapeHtml(resourceStatusLine(null, call))}</p>
    <p class="promo-detail-heading">Request</p>
    <pre class="code-block promo-json-scroll">${escapeHtml(JSON.stringify(request, null, 2))}</pre>
    <p class="promo-detail-heading">Response</p>
    <pre class="code-block promo-json-scroll">${escapeHtml(typeof response === 'string' ? response : JSON.stringify(response, null, 2))}</pre>`;
}

function showPromotionViewSection(section) {
  ['overview', 'commercial', 'coupons', 'customerGroups', 'discount', 'api'].forEach((name) => {
    document.getElementById(`viewSection${name.charAt(0).toUpperCase()}${name.slice(1)}`)?.classList.toggle('d-none', name !== section);
  });
  document.querySelectorAll('[data-view-section]').forEach((button) => {
    button.classList.toggle('is-active', button.getAttribute('data-view-section') === section);
  });
  const session = promoView;
  if (!session) return;
  const run = section === 'overview'
    ? presentOverview(session)
    : section === 'discount'
      ? presentDiscount(session)
      : section === 'commercial' || section === 'customerGroups'
        ? presentCampaign(session)
        : section === 'coupons'
          ? presentCoupons(session)
          : section === 'api'
            ? presentApi(session)
            : null;
  run?.catch(() => {});
}

function showPromotionApiTab(tab, options) {
  const panes = {
    promotion: 'viewApiPromotion',
    discount: 'viewApiDiscount',
    refined: 'viewApiRefined',
  };
  Object.entries(panes).forEach(([name, id]) => {
    document.getElementById(id)?.classList.toggle('d-none', name !== tab);
  });
  document.querySelectorAll('[data-view-api-tab]').forEach((button) => {
    button.classList.toggle('is-active', button.getAttribute('data-view-api-tab') === tab);
  });
  if (options?.skipLoad || !promoView) return;
  if (tab === 'discount') {
    presentDiscount(promoView).catch(() => {});
    return;
  }
  if (!promoView.done.promotion) presentApi(promoView).catch(() => {});
}

async function populateFormFromPromotion(id, mode) {
  const cached = Array.isArray(allPromotions)
    ? allPromotions.find((p) => getPromoIdSafe(p) === id) || {}
    : {};

  let fullRecord = cached;
  try {
    const fetched = await crudGetPromotion(id);
    if (fetched && !fetched.error && fetched.promotion) {
      fullRecord = { ...cached, ...fetched.promotion };
    }
  } catch {
    // Fall back to the catalog row when getPromotion fails.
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
  if (typeof beginCatalogLoad === 'function') {
    beginCatalogLoad('Updating promotion', `${targetEnabled ? 'Enabling' : 'Disabling'} ${id}`);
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

  try {
    const result = await crudSavePromotion(payload);
    if (!result || result.error) {
      alert(`Status update failed: ${result?.error || 'Unknown error'}`);
      if (typeof setStatus === 'function') setStatus('Status update failed');
      return;
    }

    await refreshExplorerAfterCrud(`${targetEnabled ? 'Enabled' : 'Disabled'} ${id}`, { promotion: result });
  } finally {
    if (typeof endCatalogLoad === 'function') endCatalogLoad();
  }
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
  if (typeof beginCatalogLoad === 'function' && (mode === 'edit' || mode === 'clone' || mode === 'delete')) {
    beginCatalogLoad(mode === 'delete' ? 'Deleting promotion' : 'Saving promotion', 'Writing the change to Salesforce');
  }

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
        isEdit ? `Updated ${promotionId}` : `Cloned to ${promotionId}`,
        { promotion: result }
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
      showCrudSuccessMessage(`Success: Promotion "${expectedId}" deleted.`);
      await refreshExplorerAfterCrud(`Deleted ${expectedId}`, { deletedId: expectedId });
    }
  } catch (err) {
    setCrudModalAlert(err instanceof Error ? err.message : String(err));
    if (submitBtn) submitBtn.disabled = false;
  } finally {
    if (typeof endCatalogLoad === 'function') endCatalogLoad();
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
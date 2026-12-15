let crudModalState = {
  mode: null, // 'view' | 'delete'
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
  const deletePanel = document.getElementById('promoDeletePanel');
  const submitBtn = document.getElementById('promoCrudSubmitBtn');

  if (titleEl) titleEl.textContent = title;

  const dialog = document.getElementById('promoCrudDialog');
  dialog?.classList.toggle('modal-xl', mode === 'view');
  dialog?.classList.toggle('promo-sheet--view', mode === 'view');
  viewPanel?.classList.toggle('d-none', mode !== 'view');
  deletePanel?.classList.toggle('d-none', mode !== 'delete');

  if (submitBtn) {
    const showSubmit = mode === 'view' || mode === 'delete';
    submitBtn.classList.toggle('d-none', !showSubmit);
    submitBtn.textContent = submitLabel || (mode === 'view' ? 'Save changes' : 'Save');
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

function renderPromoActionButtons(promo) {
  const id = getPromoIdSafe(promo);
  const safeJs = id.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  return `<button type="button" class="promo-delete-btn" onclick="onActionSafeDelete('${safeJs}')">Delete</button>`;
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
  setHostHtml('viewOverview', '<p class="promo-view__placeholder">Loading promotion…</p>');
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
  if (promoView) promoView.record = raw;
  setHostHtml('viewOverview', renderOverviewDocument(raw));
  syncEnableToggle(raw);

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
    title: id,
    submitLabel: 'Save changes',
    submitVariant: 'btn-primary',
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

const OVERVIEW_KEY_ORDER = [
  'id',
  'promotionId',
  'name',
  'description',
  'calloutMsg',
  'callout',
  'promotionClass',
  'enabled',
  'exclusivity',
  'archived',
  'rank',
  'active',
  'campaignId',
  'currencyCode',
  'disableGloballyExcluded',
  'tags',
  'creationDate',
  'lastModified',
];

function compareOverviewKeys(a, b) {
  const left = OVERVIEW_KEY_ORDER.indexOf(a);
  const right = OVERVIEW_KEY_ORDER.indexOf(b);
  if (left !== -1 || right !== -1) {
    if (left === -1) return 1;
    if (right === -1) return -1;
    return left - right;
  }
  return a.localeCompare(b);
}

function overviewFact(label, html) {
  return `<div><dt>${escapeHtml(label)}</dt><dd>${html}</dd></div>`;
}

function overviewScalarHtml(value) {
  if (value == null || value === '') return 'None';
  if (typeof value === 'boolean') return escapeHtml(value ? 'Yes' : 'No');
  if (typeof value === 'number') return escapeHtml(String(value));
  if (typeof value === 'string') return escapeHtml(formatTimestamp(value) || value);
  if (isMarkupText(value)) return escapeHtml(markupText(value) || 'None');
  return 'None';
}

function isOverviewScalar(value) {
  if (value == null || value === '') return true;
  if (typeof value === 'boolean' || typeof value === 'number' || typeof value === 'string') return true;
  return isMarkupText(value);
}

function overviewRecordTitle(record, fallback) {
  const candidate = record?.campaignId || record?.id || record?.promotionId || record?.name;
  if (typeof candidate === 'string' && candidate.trim()) return candidate;
  if (candidate && typeof candidate === 'object' && typeof candidate.default === 'string' && candidate.default.trim()) {
    return candidate.default;
  }
  return fallback;
}

function walkOverviewRecord(record, nested) {
  const facts = [];
  const panels = [];
  if (!record || typeof record !== 'object' || Array.isArray(record)) return { facts, panels };
  Object.keys(record)
    .sort(compareOverviewKeys)
    .forEach((key) => {
      if (key.startsWith('_')) return;
      const value = record[key];
      const label = labelForAttrKey(key);
      if (isOverviewScalar(value)) {
        facts.push({ label, html: overviewScalarHtml(value) });
        return;
      }
      if (isLocalizedMap(value)) {
        const locales = ['default', ...Object.keys(value).filter((locale) => locale !== 'default').sort()];
        locales
          .filter((locale) => locale in value)
          .forEach((locale) => {
            const entry = value[locale];
            const text = typeof entry === 'string' ? entry : isMarkupText(entry) ? markupText(entry) : '';
            facts.push({
              label: locale === 'default' ? label : `${label} · ${locale}`,
              html: escapeHtml(formatTimestamp(text) || text || 'None'),
            });
          });
        return;
      }
      if (Array.isArray(value)) {
        if (!value.length) {
          facts.push({ label, html: 'None' });
          return;
        }
        const primitive = value.every((item) => item == null || ['string', 'number', 'boolean'].includes(typeof item));
        if (primitive) {
          facts.push({
            label,
            html: `<ul class="promo-view__pills">${value
              .map((item) => `<li>${escapeHtml(item == null || item === '' ? 'None' : String(item))}</li>`)
              .join('')}</ul>`,
          });
          return;
        }
        value.forEach((item, index) => {
          if (!item || typeof item !== 'object' || Array.isArray(item)) {
            facts.push({ label: `${label} ${index + 1}`, html: overviewScalarHtml(item) });
            return;
          }
          const walked = walkOverviewRecord(item, true);
          panels.push({
            eyebrow: label,
            title: overviewRecordTitle(item, `${label} ${index + 1}`),
            facts: walked.facts,
            panels: walked.panels,
          });
        });
        return;
      }
      const walked = walkOverviewRecord(value, true);
      if (!walked.facts.length && !walked.panels.length) {
        facts.push({ label, html: key === 'schedule' ? 'No dates' : 'None' });
        return;
      }
      if (nested) {
        walked.facts.forEach((fact) => {
          facts.push({ label: `${label} · ${fact.label}`, html: fact.html });
        });
        panels.push(...walked.panels);
        return;
      }
      panels.push({
        eyebrow: 'Overview',
        title: label,
        facts: walked.facts,
        panels: walked.panels,
      });
    });
  return { facts, panels };
}

function overviewPanel(eyebrow, title, facts) {
  if (!facts?.length) return '';
  return `<article class="promo-view__panel">
    <header class="promo-view__panel-head">
      <div>
        <p class="promo-view__eyebrow">${escapeHtml(eyebrow)}</p>
        <h4>${escapeHtml(title)}</h4>
      </div>
    </header>
    <dl class="promo-view__facts">${facts.map((fact) => overviewFact(fact.label, fact.html)).join('')}</dl>
  </article>`;
}

function renderOverviewPanels(panels) {
  if (!panels?.length) return '';
  return panels
    .map((panel) => `${overviewPanel(panel.eyebrow, panel.title, panel.facts)}${renderOverviewPanels(panel.panels)}`)
    .join('');
}

const OVERVIEW_EDITOR_KEYS = new Set([
  'name',
  'calloutMsg',
  'promotionClass',
  'exclusivity',
  'archived',
  'enabled',
  'disableGloballyExcluded',
  'searchable',
  'tags',
  'id',
  'creationDate',
  'lastModified',
  'currencyCode',
  'assignmentInformation',
]);

function localeDisplayText(entry) {
  if (typeof entry === 'string') return entry;
  if (isMarkupText(entry)) {
    if (typeof entry.source === 'string') return entry.source;
    return markupText(entry);
  }
  return '';
}

function localeRows(value) {
  if (typeof value === 'string') return [{ locale: 'default', text: value }];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return [{ locale: 'default', text: '' }];
  const locales = ['default', ...Object.keys(value).filter((locale) => locale !== 'default').sort()];
  const rows = locales
    .filter((locale) => locale in value)
    .map((locale) => ({ locale, text: localeDisplayText(value[locale]) }));
  return rows.length ? rows : [{ locale: 'default', text: '' }];
}

function localeEditorPanel(title, field, value) {
  const rows = localeRows(value)
    .map(
      (row) => `<label class="promo-locale-row">
        <span>${escapeHtml(row.locale === 'default' ? 'Default' : row.locale)}</span>
        <input type="text" data-locale-field="${field}" data-locale="${escapeHtml(row.locale)}" value="${escapeHtml(row.text)}" />
      </label>`
    )
    .join('');
  return `<article class="promo-view__panel">
    <header class="promo-view__panel-head">
      <div>
        <p class="promo-view__eyebrow">Translations</p>
        <h4>${escapeHtml(title)}</h4>
      </div>
    </header>
    <div class="promo-locale-editor">${rows}</div>
  </article>`;
}

function selectOptions(values, selected) {
  return values
    .map((value) => `<option value="${value}"${value === selected ? ' selected' : ''}>${value}</option>`)
    .join('');
}

function editableFieldsPanel(raw) {
  const klass = normalizePromoClass(raw.promotionClass);
  const exclusivity = ['no', 'class', 'global'].includes(String(raw.exclusivity)) ? String(raw.exclusivity) : 'no';
  const checks = [
    ['archived', 'Archived', Boolean(raw.archived)],
    ['disableGloballyExcluded', 'Ignore global exclusions', Boolean(raw.disableGloballyExcluded)],
  ];
  if (typeof raw.searchable === 'boolean') checks.push(['searchable', 'Searchable', raw.searchable]);
  return `<article class="promo-view__panel">
    <header class="promo-view__panel-head">
      <div>
        <p class="promo-view__eyebrow">Promotion</p>
        <h4>Editable fields</h4>
      </div>
    </header>
    <div class="promo-edit-grid">
      <label class="promo-field"><span>Class</span><select data-edit="promotionClass">${selectOptions(['product', 'order', 'shipping'], klass)}</select></label>
      <label class="promo-field"><span>Exclusivity</span><select data-edit="exclusivity">${selectOptions(['no', 'class', 'global'], exclusivity)}</select></label>
      ${checks
        .map(
          ([key, label, checked]) =>
            `<label class="promo-check"><input type="checkbox" data-edit="${key}"${checked ? ' checked' : ''} /> ${escapeHtml(label)}</label>`
        )
        .join('')}
      <label class="promo-field promo-field--wide"><span>Tags</span><input type="text" data-edit="tags" value="${escapeHtml(Array.isArray(raw.tags) ? raw.tags.join(', ') : '')}" placeholder="Comma-separated" /></label>
    </div>
  </article>`;
}

function customEditorPanel(raw) {
  const keys = Object.keys(raw).filter((key) => key.startsWith('c_')).sort();
  if (!keys.length) return '<p class="promo-view__empty">No custom attributes on this promotion.</p>';
  const inputs = [];
  const complex = {};
  keys.forEach((key) => {
    const value = raw[key];
    const label = labelForAttrKey(key);
    if (typeof value === 'boolean') {
      inputs.push(
        `<label class="promo-check"><input type="checkbox" data-custom="${escapeHtml(key)}"${value ? ' checked' : ''} /> ${escapeHtml(label)}</label>`
      );
      return;
    }
    if (typeof value === 'number' || typeof value === 'string' || value == null) {
      const type = typeof value === 'number' ? 'number' : 'text';
      inputs.push(
        `<label class="promo-field"><span>${escapeHtml(label)}</span><input type="${type}" data-custom="${escapeHtml(key)}" value="${escapeHtml(value == null ? '' : String(value))}" /></label>`
      );
      return;
    }
    complex[key] = value;
  });
  const walked = walkOverviewRecord(complex);
  return `<article class="promo-view__panel">
    <header class="promo-view__panel-head">
      <div>
        <p class="promo-view__eyebrow">Site extensions</p>
        <h4>Custom attributes</h4>
      </div>
    </header>
    <div class="promo-edit-grid">${inputs.join('')}</div>
  </article>${overviewPanel('Overview', 'Custom details', walked.facts)}${renderOverviewPanels(walked.panels)}`;
}

function renderOverviewDocument(raw) {
  const leftover = {};
  Object.keys(raw).forEach((key) => {
    if (key.startsWith('_') || key.startsWith('c_') || OVERVIEW_EDITOR_KEYS.has(key)) return;
    leftover[key] = raw[key];
  });
  const extra = walkOverviewRecord(leftover);
  const assignment = raw.assignmentInformation && typeof raw.assignmentInformation === 'object'
    ? walkOverviewRecord({ assignmentInformation: raw.assignmentInformation })
    : { panels: [] };
  const recordFacts = [
    raw.id ? { label: 'Promotion ID', html: escapeHtml(String(raw.id)) } : null,
    raw.creationDate ? { label: 'Created', html: escapeHtml(formatWhen(raw.creationDate) || String(raw.creationDate)) } : null,
    raw.lastModified ? { label: 'Last modified', html: escapeHtml(formatWhen(raw.lastModified) || String(raw.lastModified)) } : null,
    raw.currencyCode ? { label: 'Currency', html: escapeHtml(String(raw.currencyCode)) } : null,
  ].filter(Boolean);
  return [
    editableFieldsPanel(raw),
    localeEditorPanel('Names', 'name', raw.name),
    localeEditorPanel('Callout messages', 'calloutMsg', raw.calloutMsg),
    customEditorPanel(raw),
    overviewPanel('Record', 'System details', recordFacts.concat(extra.facts)),
    renderOverviewPanels(extra.panels),
    renderOverviewPanels(assignment.panels),
  ].filter(Boolean).join('');
}

function syncEnableToggle(raw) {
  const input = document.getElementById('promoEnabledToggle');
  const label = document.getElementById('promoEnableToggleLabel');
  const live = Boolean(raw?.enabled);
  if (input) input.checked = live;
  if (label) label.textContent = live ? 'Live' : 'Offline';
  input?.closest('.promo-enable')?.classList.toggle('is-live', live);
}

function readLocaleField(field) {
  const map = {};
  document.querySelectorAll(`[data-locale-field="${field}"]`).forEach((input) => {
    const locale = input.getAttribute('data-locale') || 'default';
    map[locale] = input.value;
  });
  return map;
}

function collectOverviewPayload(enabled) {
  const record = promoView?.record || {};
  const exclusivity = document.querySelector('[data-edit="exclusivity"]')?.value || '';
  const customAttributes = {};
  document.querySelectorAll('[data-custom]').forEach((input) => {
    const key = input.getAttribute('data-custom');
    if (!key) return;
    if (input.type === 'checkbox') customAttributes[key] = input.checked;
    else if (input.type === 'number') customAttributes[key] = input.value === '' ? 0 : Number(input.value);
    else customAttributes[key] = input.value;
  });
  const checked = (name) => Boolean(document.querySelector(`[data-edit="${name}"]`)?.checked);
  const payload = {
    promotionId: String(record.id || promoView?.id || ''),
    name: readLocaleField('name'),
    calloutMsg: readLocaleField('calloutMsg'),
    promotionClass: normalizePromoClass(document.querySelector('[data-edit="promotionClass"]')?.value),
    exclusivity: ['no', 'class', 'global'].includes(exclusivity) ? exclusivity : undefined,
    archived: checked('archived'),
    disableGloballyExcluded: checked('disableGloballyExcluded'),
    searchable: document.querySelector('[data-edit="searchable"]') ? checked('searchable') : undefined,
    tags: String(document.querySelector('[data-edit="tags"]')?.value || '')
      .split(',')
      .map((tag) => tag.trim())
      .filter(Boolean),
    enabled: typeof enabled === 'boolean' ? enabled : Boolean(document.getElementById('promoEnabledToggle')?.checked),
    customAttributes,
  };
  if (!payload.tags.length && !(Array.isArray(record.tags) && record.tags.length)) delete payload.tags;
  if (typeof serverManagedPromotions !== 'undefined' && serverManagedPromotions) {
    for (const key of ['archived', 'disableGloballyExcluded', 'searchable']) {
      if (payload[key] === Boolean(record[key])) delete payload[key];
    }
    if (!Object.values(payload.calloutMsg).some((text) => text.trim())
      && !record.calloutMsg) delete payload.calloutMsg;
  }
  return payload;
}

async function saveOverviewPromotion(enabled, busyTitle) {
  const section = document.getElementById('viewSectionOverview');
  const submitBtn = document.getElementById('promoCrudSubmitBtn');
  const toggle = document.getElementById('promoEnabledToggle');
  if (submitBtn) submitBtn.disabled = true;
  if (toggle) toggle.disabled = true;
  setSectionBusy(section, true, busyTitle);
  setCrudModalAlert('');
  try {
    const payload = collectOverviewPayload(enabled);
    if (!payload.promotionId || !Object.values(payload.name).some((text) => String(text || '').trim())) {
      setCrudModalAlert('A promotion name is required.');
      return null;
    }
    const result = await crudSavePromotion(payload);
    if (!result || result.error) {
      setCrudModalAlert(result?.error || 'Failed to update promotion.');
      return null;
    }
    const next = {
      ...(promoView?.record || {}),
      ...result,
      name: payload.name,
      ...(payload.calloutMsg ? { calloutMsg: payload.calloutMsg } : {}),
      enabled: payload.enabled,
      promotionClass: payload.promotionClass,
      exclusivity: payload.exclusivity,
      ...(payload.archived !== undefined ? { archived: payload.archived } : {}),
      ...(payload.tags ? { tags: payload.tags } : {}),
      ...(payload.customAttributes || {}),
    };
    if (promoView) promoView.record = next;
    const scroller = document.querySelector('#promoCrudDialog .modal-body');
    const scrollTop = scroller ? scroller.scrollTop : 0;
    setHostHtml('viewOverview', renderOverviewDocument(next));
    if (scroller) scroller.scrollTop = scrollTop;
    renderViewChips(next);
    syncEnableToggle(next);
    if (typeof patchCatalogPromotion === 'function') patchCatalogPromotion(next);
    return next;
  } catch (err) {
    setCrudModalAlert(err instanceof Error ? err.message : String(err));
    return null;
  } finally {
    setSectionBusy(section, false);
    if (submitBtn) submitBtn.disabled = false;
    if (toggle) toggle.disabled = false;
  }
}

function onModalToggleEnable(input) {
  const live = Boolean(input.checked);
  const label = document.getElementById('promoEnableToggleLabel');
  if (label) label.textContent = live ? 'Live' : 'Offline';
  input.closest('.promo-enable')?.classList.toggle('is-live', live);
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
    typeof raw.exclusivity === 'string' && raw.exclusivity
      ? {
          text: `${raw.exclusivity.charAt(0).toUpperCase()}${raw.exclusivity.slice(1)} exclusivity`,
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
  if (mode === 'view') {
    const saved = await saveOverviewPromotion(undefined, 'Saving promotion');
    if (saved && typeof setStatus === 'function') setStatus(`Updated ${saved.id || promoView?.id || 'promotion'}`);
    return;
  }
  if (submitBtn) submitBtn.disabled = true;
  if (typeof beginCatalogLoad === 'function' && mode === 'delete') {
    beginCatalogLoad('Deleting promotion', 'Writing the change to Salesforce');
  }

  try {
    if (mode === 'delete') {
      const expectedId = crudModalState.targetId;
      const typedId = document.getElementById('crudDeleteConfirmInput').value.trim();

      if (typedId !== expectedId) {
        setCrudModalAlert(`Please type the exact Promotion ID "${expectedId}" to confirm deletion.`);
        if (submitBtn) submitBtn.disabled = false;
        return;
      }

      const result = await crudRemovePromotion(expectedId, typedId);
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
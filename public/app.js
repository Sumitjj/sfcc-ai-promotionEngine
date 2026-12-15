let allPromotions = [];
const CHAT_SESSION_KEY = 'promoBuddy.sessionId';
const CHAT_SESSION_ID = /^[A-Za-z0-9_-]{8,80}$/;

function chatSessionId() {
  let id = localStorage.getItem(CHAT_SESSION_KEY);
  if (!CHAT_SESSION_ID.test(id || '')) {
    id = sessionStorage.getItem(CHAT_SESSION_KEY);
  }
  if (!CHAT_SESSION_ID.test(id || '')) {
    id = crypto.randomUUID();
  }
  localStorage.setItem(CHAT_SESSION_KEY, id);
  return id;
}
let currentChatTurn = null;
let pendingConfirmation = null;
let fullCatalogPromotions = null;
let viewingQueryResults = false;
let lastCatalogTotal = null;

function openSettingsModal() {
  const el = document.getElementById('settingsModal');
  if (!el) return;
  bootstrap.Modal.getOrCreateInstance(el).show();
}

function toggleMobileChat() {
  const shell = document.getElementById('dashboard');
  const chat = document.getElementById('workspaceChat');
  const toggle = document.getElementById('chatToggle');
  const open = shell?.classList.toggle('chat-drawer-open');
  if (toggle) toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (open && chat) chat.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

async function refreshPromotionCatalogFromServer({ forceRefresh = false } = {}) {
  await loadPromotions({ forceRefresh });
}

let catalogLoadDepth = 0;

function setCatalogLoadCopy(title, text) {
  const titleEl = document.getElementById('catalogLoaderTitle');
  const textEl = document.getElementById('catalogLoaderText');
  if (title && titleEl) titleEl.textContent = title;
  if (text && textEl) textEl.textContent = text;
}

function beginCatalogLoad(title, text) {
  catalogLoadDepth += 1;
  setCatalogLoadCopy(title, text);
  const loader = document.getElementById('catalogLoader');
  if (!loader) return;
  loader.hidden = false;
  loader.setAttribute('aria-busy', 'true');
}

function endCatalogLoad() {
  catalogLoadDepth = Math.max(0, catalogLoadDepth - 1);
  if (catalogLoadDepth > 0) return;
  const loader = document.getElementById('catalogLoader');
  if (!loader) return;
  loader.hidden = true;
  loader.setAttribute('aria-busy', 'false');
}

function pulseKpiCards() {
  document.querySelectorAll('.kpi-card').forEach((el) => {
    el.classList.remove('is-updated');
    void el.offsetWidth;
    el.classList.add('is-updated');
  });
}

function isCacheEnabled() {
  const el = document.getElementById('cfgCacheEnabled');
  return !el || el.checked;
}

function onCacheToggleChange() {
  localStorage.setItem('promoBuddy.cacheEnabled', isCacheEnabled() ? '1' : '0');
}

let serverManagedPromotions = false;

function getConfigs() {
  if (serverManagedPromotions) return { cacheEnabled: isCacheEnabled() };
  return {
    cacheEnabled: isCacheEnabled(),
    sfccConfig: {
      basicAuth: document.getElementById('cfgBasicAuth').value.trim() || undefined,
      shortCode: document.getElementById('cfgShortCode').value.trim(),
      orgId: document.getElementById('cfgOrgId').value.trim(),
      siteId: document.getElementById('cfgSiteId').value.trim(),
      tenantId: document.getElementById('cfgTenantId').value.trim(),
    },
  };
}

function setStatus(msg, tone = 'ready') {
  const el = document.getElementById('statusText');
  if (!el) return;
  el.textContent = msg;
  el.classList.remove('is-busy', 'is-error');
  if (tone === 'busy') el.classList.add('is-busy');
  if (tone === 'error') el.classList.add('is-error');
}

function startChatTurn() {
  const box = document.getElementById('chatBox');
  currentChatTurn = document.createElement('div');
  currentChatTurn.className = 'chat-turn';
  box.appendChild(currentChatTurn);
}

function appendWelcomeMessage() {
  const box = document.getElementById('chatBox');
  const el = document.createElement('div');
  el.className = 'chat-welcome';
  el.innerHTML = `
    <strong>Promotion assistant</strong>
    <p>Ask with any combination of status, class, and field values. Example: enabled order promotions whose callout contains a word.</p>
    <p>Matches stay in the catalog. I only filter after a field name is clear.</p>
  `;
  box.appendChild(el);
  currentChatTurn = null;
}

function renderChatMarkdown(content, text) {
  if (!window.marked) {
    content.textContent = text;
    return;
  }
  const parsed = document.createElement('template');
  parsed.innerHTML = marked.parse(text, { breaks: true, gfm: true });
  const allowed = new Set([
    'P', 'BR', 'EM', 'STRONG', 'S', 'UL', 'OL', 'LI', 'BLOCKQUOTE', 'PRE', 'CODE', 'HR',
    'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TABLE', 'THEAD', 'TBODY', 'TR', 'TH', 'TD', 'A',
  ]);
  function copy(parent, node) {
    if (node.nodeType === Node.TEXT_NODE) {
      parent.append(document.createTextNode(node.textContent));
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE || !allowed.has(node.tagName)) return;
    const element = document.createElement(node.tagName.toLowerCase());
    if (node.tagName === 'A') {
      try {
        const url = new URL(node.getAttribute('href') || '', location.origin);
        if (url.protocol === 'https:' || url.origin === location.origin) element.href = url.href;
      } catch {
        // Keep the label when the destination is invalid.
      }
    }
    for (const child of node.childNodes) copy(element, child);
    parent.append(element);
  }
  content.replaceChildren();
  for (const node of parsed.content.childNodes) copy(content, node);
}

function addMessage(text, role, isMarkdown = false) {
  const box = document.getElementById('chatBox');

  if (role === 'user') {
    startChatTurn();
    const div = document.createElement('div');
    div.className = 'msg-user';
    div.textContent = text;
    currentChatTurn.appendChild(div);
  } else {
    const turn = currentChatTurn || box;
    const block = document.createElement('div');
    block.className = 'msg-bot-block';

    const avatar = document.createElement('div');
    avatar.className = 'msg-bot-avatar';
    avatar.setAttribute('aria-hidden', 'true');
    avatar.textContent = 'AI';

    const content = document.createElement('div');
    content.className = 'msg-bot-content';
    if (isMarkdown) {
      renderChatMarkdown(content, text);
    } else {
      content.textContent = text;
    }

    block.appendChild(avatar);
    block.appendChild(content);
    turn.appendChild(block);
  }

  box.scrollTop = box.scrollHeight;
}

async function clearChat() {
  const previous = chatSessionId();
  await fetch('/api/chat/clear', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sessionId: previous }),
  }).catch(() => {});
  localStorage.setItem(CHAT_SESSION_KEY, crypto.randomUUID());
  pendingConfirmation = null;
  currentChatTurn = null;
  document.getElementById('chatBox').innerHTML = '';
  appendWelcomeMessage();
}

async function restoreChat() {
  const box = document.getElementById('chatBox');
  if (box) box.innerHTML = '';
  currentChatTurn = null;
  pendingConfirmation = null;
  try {
    const res = await fetch(`/api/chat/history?sessionId=${encodeURIComponent(chatSessionId())}`);
    const data = await res.json();
    if (data.sessionId) localStorage.setItem(CHAT_SESSION_KEY, data.sessionId);
    const turns = Array.isArray(data.turns) ? data.turns : [];
    if (!turns.length) {
      appendWelcomeMessage();
      return;
    }
    for (const turn of turns) {
      const fromUser = turn.role === 'user';
      addMessage(String(turn.text || ''), fromUser ? 'user' : 'bot', !fromUser);
    }
    if (data.pendingConfirmation) {
      pendingConfirmation = data.pendingConfirmation;
      renderConfirmationActions(data.pendingConfirmation);
    }
  } catch {
    appendWelcomeMessage();
  }
}

function formatCacheStatusLine(data) {
  const c = data.cache || {};
  const parts = [`${allPromotions?.length ?? data.hits?.length ?? 0} promotions`];
  if (c.storage && c.storage !== 'none') parts.push(`cache: ${c.storage}`);
  if (c.stale) parts.push('stale');
  if (c.source === 'cache') parts.push('local');
  if (c.message) return c.message;
  return parts.join(' · ');
}

function writeKpiValue(id, next) {
  const el = document.getElementById(id);
  if (!el) return;
  const target = Number(next);
  const current = Number(String(el.textContent).replace(/[^\d.-]/g, ''));
  const from = Number.isFinite(current) ? current : 0;
  if (!Number.isFinite(target) || from === target) {
    el.textContent = String(next);
    return;
  }
  const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (reduceMotion) {
    el.textContent = String(target);
    return;
  }
  const start = performance.now();
  const duration = 720;
  const step = (now) => {
    const t = Math.min(1, (now - start) / duration);
    const eased = 1 - Math.pow(1 - t, 3);
    el.textContent = String(Math.round(from + (target - from) * eased));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function paintCatalogFromCurrent() {
  const enabledCount = allPromotions.filter((p) => p.enabled).length;
  const disabledCount = allPromotions.filter((p) => !p.enabled).length;
  const productCount = allPromotions.filter((p) => p.promotionClass === 'product').length;
  const orderCount = allPromotions.filter((p) => p.promotionClass === 'order').length;
  const shippingCount = allPromotions.filter((p) => p.promotionClass === 'shipping').length;
  const total = viewingQueryResults ? allPromotions.length : (lastCatalogTotal ?? allPromotions.length);

  writeKpiValue('kpiTotal', total);
  writeKpiValue('kpiEnabled', enabledCount);
  writeKpiValue('kpiDisabled', disabledCount);
  writeKpiValue('kpiProduct', productCount);
  writeKpiValue('kpiOrder', orderCount);
  writeKpiValue('kpiShipping', shippingCount);
  pulseKpiCards();
  renderGrid();
}

function applyPromotionListPayload(data) {
  allPromotions = data.hits || [];
  if (!data.queryMode) {
    viewingQueryResults = false;
    fullCatalogPromotions = null;
    lastCatalogTotal = data.total ?? allPromotions.length;
  }
  renderGrid._queryMeta = data.queryMode ? data.queryMeta || null : null;
  paintCatalogFromCurrent();
}

function mergePromotionRecord(list, promo) {
  const id = String(promo.id);
  const index = list.findIndex((row) => String(row.id) === id);
  if (index < 0) return [...list, promo];
  const next = list.slice();
  next[index] = { ...list[index], ...promo, id };
  return next;
}

function patchCatalogPromotion(promo) {
  if (!promo || typeof promo !== 'object') return;
  const id = String(promo.id || promo.promotionId || '').trim();
  if (!id) return;
  const { scapiTrace: _trace, ...rest } = promo;
  const next = { ...rest, id };
  allPromotions = mergePromotionRecord(allPromotions, next);
  if (Array.isArray(fullCatalogPromotions)) {
    fullCatalogPromotions = mergePromotionRecord(fullCatalogPromotions, next);
  }
  if (!viewingQueryResults) lastCatalogTotal = allPromotions.length;
  paintCatalogFromCurrent();
}

function removeCatalogPromotion(id) {
  const clean = String(id || '').trim();
  if (!clean) return;
  const before = allPromotions.length;
  allPromotions = allPromotions.filter((row) => String(row.id) !== clean);
  if (Array.isArray(fullCatalogPromotions)) {
    fullCatalogPromotions = fullCatalogPromotions.filter((row) => String(row.id) !== clean);
  }
  if (!viewingQueryResults && allPromotions.length < before) {
    lastCatalogTotal = Math.max(0, (lastCatalogTotal ?? before) - 1);
  }
  paintCatalogFromCurrent();
}

function restoreFullCatalogFromQueryView() {
  if (!viewingQueryResults || !fullCatalogPromotions?.length) {
    viewingQueryResults = false;
    return false;
  }
  viewingQueryResults = false;
  applyPromotionListPayload({
    hits: fullCatalogPromotions,
    total: lastCatalogTotal ?? fullCatalogPromotions.length,
  });
  fullCatalogPromotions = null;
  return true;
}

function applyExplorerQueryFromChat(data) {
  const hits = data.explorerHits;
  if (!Array.isArray(hits)) return;

  if (!viewingQueryResults && allPromotions.length > 0) {
    fullCatalogPromotions = allPromotions.slice();
    lastCatalogTotal = lastCatalogTotal ?? allPromotions.length;
  }
  viewingQueryResults = true;

  const catalogTotal = data.catalogTotal ?? lastCatalogTotal ?? hits.length;
  applyPromotionListPayload({
    hits,
    total: hits.length,
    queryMode: true,
    queryMeta: {
      returnedCount: data.returnedCount ?? hits.length,
      catalogTotal,
    },
  });
}

async function loadPromotions({ forceRefresh = false } = {}) {
  const cfg = getConfigs().sfccConfig;
  const badge = document.getElementById('targetBadge');
  if (badge) badge.textContent = `${cfg.siteId} · ${cfg.orgId}`;
  const refreshing = forceRefresh || !isCacheEnabled();
  setStatus(refreshing ? 'Syncing promotions' : 'Loading promotions', 'busy');
  beginCatalogLoad(
    refreshing ? 'Syncing promotions' : 'Loading promotions',
  );
  try {
    const res = await fetch('/api/promotions/list', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sfccConfig: cfg, forceRefresh: refreshing, allowStale: isCacheEnabled(), cacheEnabled: isCacheEnabled() }),
    });
    const data = await res.json();
    if (data.error) {
      setStatus(data.error, 'error');
      return;
    }
    applyPromotionListPayload(data);
    const statusMsg = data.cache?.message || formatCacheStatusLine(data);
    setStatus(statusMsg);
  } finally {
    endCatalogLoad();
  }
}

function classBadge(cls) {
  const c = String(cls || '').toLowerCase();
  const map = {
    product: 'class-tag class-tag--product',
    order: 'class-tag class-tag--order',
    shipping: 'class-tag class-tag--shipping',
  };
  const klass = map[c] || 'class-tag';
  const label = c ? c.charAt(0).toUpperCase() + c.slice(1) : '—';
  return `<span class="${klass}">${label}</span>`;
}

function statusBadge(enabled) {
  if (enabled) {
    return '<span class="status-chip status-chip--live"><span class="status-chip__dot"></span>Live</span>';
  }
  return '<span class="status-chip status-chip--off"><span class="status-chip__dot"></span>Offline</span>';
}

function exclusivityBadge(value) {
  const key = String(value || 'no').toLowerCase();
  const labels = { no: 'No', class: 'Class', global: 'Global' };
  const label = labels[key] || key;
  return `<span class="exclusivity-chip exclusivity-chip--${escapeGridHtml(key)}">${escapeGridHtml(label)}</span>`;
}

function assignmentLabel(promo) {
  const names = [];
  const add = (value) => {
    const clean = String(value || '').trim();
    if (clean && !names.includes(clean)) names.push(clean);
  };
  const assignment = promo?.assignmentInformation;
  if (assignment && typeof assignment === 'object') {
    add(assignment.campaignId);
    if (Array.isArray(assignment.activeCampaignAssignments)) {
      assignment.activeCampaignAssignments.forEach((row) => add(row?.campaignId));
    }
  }
  add(promo?.campaignId);
  return names.join(', ');
}

function catalogCustomKeys(promotions) {
  const keys = new Set();
  promotions.forEach((promo) => {
    Object.keys(promo).forEach((key) => {
      if (!key.startsWith('c_')) return;
      const value = promo[key];
      if (value == null || value === '') return;
      keys.add(key);
    });
  });
  return [...keys].sort();
}

function customAttributeText(value) {
  if (value == null || value === '') return '';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return String(value);
  if (typeof value === 'string') return value;
  if (typeof value === 'object' && value.default != null) return String(value.default);
  return '';
}

function syncCatalogColumns(keys) {
  const table = document.querySelector('.promo-table');
  if (!table) return;
  const colgroup = table.querySelector('colgroup');
  const head = table.querySelector('thead tr');
  colgroup?.querySelectorAll('[data-dynamic-col]').forEach((el) => el.remove());
  head?.querySelectorAll('[data-dynamic-col]').forEach((el) => el.remove());
  const actionsCol = colgroup?.querySelector('.col-actions');
  const actionsTh = head?.querySelector('.col-actions');
  keys.forEach((key) => {
    const label = typeof labelForAttrKey === 'function' ? labelForAttrKey(key) : key;
    const col = document.createElement('col');
    col.className = 'col-custom';
    col.dataset.dynamicCol = key;
    if (actionsCol) colgroup.insertBefore(col, actionsCol);
    else colgroup?.appendChild(col);
    const th = document.createElement('th');
    th.scope = 'col';
    th.className = 'col-custom';
    th.dataset.dynamicCol = key;
    th.title = key;
    th.textContent = label;
    if (actionsTh) head.insertBefore(th, actionsTh);
    else head?.appendChild(th);
  });
}

function catalogColumnCount() {
  return document.querySelectorAll('.promo-table thead th').length || 7;
}

function escapeGridHtml(str) {
  if (typeof escapeHtml === 'function') return escapeHtml(str);
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function updatePromoGridMeta(shown, total, queryMeta) {
  const meta = document.getElementById('promoGridMeta');
  if (!meta) return;
  if (!total) {
    meta.textContent = 'Sync to load promotions from your site';
    return;
  }
  if (queryMeta?.catalogTotal != null) {
    const siteTotal = queryMeta.catalogTotal;
    if (shown === total) {
      meta.textContent = `Query results: ${total} promotion${total === 1 ? '' : 's'} (${siteTotal} on site) — Clear filters for full catalog`;
      return;
    }
    meta.textContent = `Query results: ${shown} of ${total} shown (${siteTotal} on site) — Clear filters for full catalog`;
    return;
  }
  if (shown === total) {
    meta.textContent = `Showing all ${total} promotion${total === 1 ? '' : 's'}`;
    return;
  }
  meta.textContent = `Showing ${shown} of ${total} promotions (filtered)`;
}

function promotionRowHtml(p, customKeys) {
  const nameStr = typeof p.name === 'string' ? p.name : p.name?.default || '(no display name)';
  const safeId = escapeGridHtml(p.id);
  const safeJs = String(p.id).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const safeName = escapeGridHtml(nameStr);
  const campaign = assignmentLabel(p);
  const customCells = (customKeys || []).map((key) => {
    const text = customAttributeText(p[key]);
    const shown = text ? escapeGridHtml(text) : '<span class="cell-muted">—</span>';
    return `<td class="col-custom" title="${text ? escapeGridHtml(text) : ''}">${shown}</td>`;
  }).join('');
  return `
    <tr class="promo-row">
      <td class="col-id">
        <button type="button" class="promo-id-btn" title="View ${safeId}" onclick="onActionView('${safeJs}')">${safeId}</button>
      </td>
      <td class="col-name">
        <span class="promo-name" title="${safeName}">${safeName}</span>
      </td>
      <td class="col-class">${classBadge(p.promotionClass)}</td>
      <td class="col-status">${statusBadge(p.enabled)}</td>
      <td class="col-exclusivity">${exclusivityBadge(p.exclusivity)}</td>
      <td class="col-assignment" title="${escapeGridHtml(campaign)}">${campaign ? escapeGridHtml(campaign) : '<span class="cell-muted">—</span>'}</td>
      ${customCells}
      <td class="col-actions">${renderPromoActionButtons(p)}</td>
    </tr>`;
}

function renderGrid() {
  const q = document.getElementById('searchInput').value.toLowerCase();
  const tbody = document.getElementById('promoGridBody');

  const filtered = allPromotions.filter((p) => {
    const nameStr = typeof p.name === 'string' ? p.name : p.name?.default || '';
    const matchQ = !q || p.id.toLowerCase().includes(q) || nameStr.toLowerCase().includes(q);
    const matchCols = typeof matchesColumnFilters === 'function' ? matchesColumnFilters(p) : true;
    return matchQ && matchCols;
  });

  if (typeof updateColumnFilterIndicators === 'function') {
    updateColumnFilterIndicators();
  }

  const customKeys = catalogCustomKeys(allPromotions);
  syncCatalogColumns(customKeys);
  const colSpan = catalogColumnCount();
  const queryMeta = renderGrid._queryMeta;
  updatePromoGridMeta(filtered.length, allPromotions.length, queryMeta);

  if (allPromotions.length === 0) {
    tbody.innerHTML = `
      <tr class="promo-table-empty">
        <td colspan="${colSpan}">
          <div class="promo-empty-state">
            <p class="promo-empty-state__title">No promotions loaded</p>
            <p class="promo-empty-state__text">Use <strong>Sync</strong> to pull the catalog from SFCC.</p>
          </div>
        </td>
      </tr>`;
    return;
  }

  if (filtered.length === 0) {
    tbody.innerHTML = `
      <tr class="promo-table-empty">
        <td colspan="${colSpan}">
          <div class="promo-empty-state">
            <p class="promo-empty-state__title">No matches</p>
            <p class="promo-empty-state__text">Try clearing search or broadening your filters.</p>
          </div>
        </td>
      </tr>`;
    return;
  }

  tbody.innerHTML = filtered.map((promo) => promotionRowHtml(promo, customKeys)).join('');
}

function resizeChatInput(input) {
  input.style.height = 'auto';
  const next = Math.min(input.scrollHeight, 160);
  input.style.height = `${next}px`;
  input.style.overflowY = input.scrollHeight > 160 ? 'auto' : 'hidden';
}

function wireChatComposer() {
  const input = document.getElementById('chatInput');
  if (!input) return;
  input.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' || event.isComposing) return;
    if (event.shiftKey) {
      event.preventDefault();
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? input.value.length;
      input.value = `${input.value.slice(0, start)}\n${input.value.slice(end)}`;
      input.selectionStart = input.selectionEnd = start + 1;
      resizeChatInput(input);
      return;
    }
    event.preventDefault();
    input.form?.requestSubmit();
  });
  input.addEventListener('input', () => resizeChatInput(input));
}

async function sendQuickPrompt(text, resetHistory = false) {
  if (resetHistory) await clearChat();
  const input = document.getElementById('chatInput');
  if (input) {
    input.value = text;
    input.focus();
  }
  await handleChatSubmit(new Event('submit'));
}

function renderConfirmationActions(confirmation) {
  if (!confirmation?.options?.length || !currentChatTurn) return;
  const wrap = document.createElement('div');
  wrap.className = 'chat-confirm';
  for (const option of confirmation.options) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'chat-confirm__btn';
    btn.textContent = `Use ${option.attributeKey} = ${option.value} (${option.promotionCount})`;
    btn.addEventListener('click', () => {
      submitConfirmation({
        attributeKey: option.attributeKey,
        operator: option.operator,
        value: option.value,
      });
    });
    wrap.appendChild(btn);
  }
  const decline = document.createElement('button');
  decline.type = 'button';
  decline.className = 'chat-confirm__btn chat-confirm__btn--muted';
  decline.textContent = 'None of these';
  decline.addEventListener('click', () => submitConfirmation({ decline: true }));
  wrap.appendChild(decline);
  currentChatTurn.appendChild(wrap);
  document.getElementById('chatBox').scrollTop = document.getElementById('chatBox').scrollHeight;
}

function consumeSseBuffer(buffer, onEvent) {
  const parts = buffer.split('\n\n');
  const rest = parts.pop() ?? '';
  for (const part of parts) {
    if (!part.trim()) continue;
    let event = 'message';
    const dataLines = [];
    for (const line of part.split('\n')) {
      if (line.startsWith('event:')) event = line.slice(6).trim();
      else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
    }
    if (!dataLines.length) continue;
    onEvent(event, JSON.parse(dataLines.join('\n')));
  }
  return rest;
}

function openBotStream() {
  const box = document.getElementById('chatBox');
  const turn = currentChatTurn || box;
  const block = document.createElement('div');
  block.className = 'msg-bot-block';
  const avatar = document.createElement('div');
  avatar.className = 'msg-bot-avatar';
  avatar.setAttribute('aria-hidden', 'true');
  avatar.textContent = 'AI';
  const content = document.createElement('div');
  content.className = 'msg-bot-content';
  block.appendChild(avatar);
  block.appendChild(content);
  turn.appendChild(block);
  let raw = '';
  return {
    append(text) {
      raw += text;
      content.textContent = raw;
      box.scrollTop = box.scrollHeight;
    },
    finish(markdown) {
      if (window.marked) renderChatMarkdown(content, markdown);
      else content.textContent = markdown;
      box.scrollTop = box.scrollHeight;
    },
    showInterpretation(text) {
      if (!text) return;
      const details = document.createElement('details');
      details.className = 'chat-interpret';
      const summary = document.createElement('summary');
      summary.textContent = 'How this was interpreted';
      const pre = document.createElement('pre');
      pre.textContent = text;
      details.append(summary, pre);
      content.appendChild(details);
      box.scrollTop = box.scrollHeight;
    },
  };
}

async function applyChatResult(data) {
  if (data.sessionId) localStorage.setItem(CHAT_SESSION_KEY, data.sessionId);
  pendingConfirmation = data.awaitingConfirmation ? data.confirmation : null;
  if (data.awaitingConfirmation) renderConfirmationActions(data.confirmation);
  const routeNote = data.awaitingConfirmation
    ? 'Waiting for confirmation'
    : data.route === 'direct_promotion_query'
      ? 'Ready · SCAPI direct'
      : data.route === 'agent_crud'
        ? 'Ready · catalog updated'
        : 'Ready';
  setStatus(routeNote);
  if (data.route === 'agent_crud') {
    await refreshPromotionCatalogFromServer({ forceRefresh: false });
  } else if (!data.explorerAlreadyApplied && data.route === 'direct_promotion_query' && !data.awaitingConfirmation && Array.isArray(data.explorerHits)) {
    if (typeof resetColumnFilterSelectionDefaults === 'function') {
      resetColumnFilterSelectionDefaults();
    }
    const search = document.getElementById('searchInput');
    if (search) search.value = '';
    if (typeof updateColumnFilterIndicators === 'function') updateColumnFilterIndicators();
    applyExplorerQueryFromChat(data);
  }
}

async function postChat(message, extra) {
  setStatus('Processing…', 'busy');
  beginCatalogLoad('Updating results', 'Matching promotions in the catalog');
  let catalogReady = false;
  const releaseCatalog = () => {
    if (catalogReady) return;
    catalogReady = true;
    endCatalogLoad();
  };
  const stream = openBotStream();
  try {
    const res = await fetch('/api/chat/stream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        sessionId: chatSessionId(),
        pendingConfirmation,
        ...extra,
        ...getConfigs(),
      }),
    });
    if (!res.ok || !res.body) {
      const data = await res.json().catch(() => ({ error: 'Chat failed' }));
      stream.finish(`**Error:** ${data.error || 'Chat failed'}`);
      setStatus('Error', 'error');
      return;
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let result = null;
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      buffer += decoder.decode(chunk.value, { stream: true });
      buffer = consumeSseBuffer(buffer, (event, data) => {
        if (event === 'status' && data.stage) {
          setStatus(data.stage, 'busy');
          setCatalogLoadCopy('Updating results', data.stage === 'planning' ? 'Reading the request' : 'Matching promotions in the catalog');
        } else if (event === 'catalog' && Array.isArray(data.explorerHits)) {
          if (typeof resetColumnFilterSelectionDefaults === 'function') resetColumnFilterSelectionDefaults();
          const search = document.getElementById('searchInput');
          if (search) search.value = '';
          if (typeof updateColumnFilterIndicators === 'function') updateColumnFilterIndicators();
          applyExplorerQueryFromChat(data);
          releaseCatalog();
        } else if (event === 'token' && data.text) stream.append(data.text);
        else if (event === 'error') {
          stream.finish(`**Error:** ${data.error || 'Chat failed'}`);
          setStatus('Error', 'error');
        } else if (event === 'result') result = data;
      });
    }
    if (result) {
      stream.finish(result.reply || '');
      stream.showInterpretation(result.interpretation);
      result.explorerAlreadyApplied = catalogReady;
      await applyChatResult(result);
    }
  } finally {
    releaseCatalog();
  }
}

async function submitConfirmation(choice) {
  const label = choice.decline ? 'None of these' : `Use ${choice.attributeKey} = ${choice.value}`;
  addMessage(label, 'user', false);
  await postChat(label, { confirmationChoice: choice });
}

async function handleChatSubmit(e) {
  e.preventDefault();
  const input = document.getElementById('chatInput');
  const message = input.value.trim();
  if (!message) return;
  input.value = '';
  resizeChatInput(input);
  addMessage(message, 'user', false);
  await postChat(message);
}

(async function init() {
  if (typeof wireTableFlyoutDismiss === 'function') wireTableFlyoutDismiss();
  const res = await fetch('/api/defaults');
  const d = await res.json();
  if (!res.ok) {
    setStatus(d.error || 'Could not load configuration', 'error');
    return;
  }
  serverManagedPromotions = d.mutationConfirmations === true;
  if (serverManagedPromotions) {
    for (const id of ['cfgBasicAuth', 'cfgShortCode', 'cfgOrgId', 'cfgSiteId', 'cfgTenantId']) {
      document.getElementById(id).disabled = true;
    }
  }
  document.getElementById('cfgShortCode').value = d.shortCode;
  document.getElementById('cfgOrgId').value = d.orgId;
  document.getElementById('cfgSiteId').value = d.siteId;
  if (d.tenantId) document.getElementById('cfgTenantId').value = d.tenantId;
  document.getElementById('cfgModel').value = d.model;
  const keyStatus = document.getElementById('cfgKeyStatus');
  if (keyStatus) {
    keyStatus.textContent = d.hasEnvApiKey
      ? 'Gemini key is configured on the server.'
      : 'GEMINI_API_KEY is not set on the server.';
  }
  const cacheToggle = document.getElementById('cfgCacheEnabled');
  if (cacheToggle) cacheToggle.checked = localStorage.getItem('promoBuddy.cacheEnabled') !== '0';
  const badge = document.getElementById('targetBadge');
  if (badge) badge.textContent = `${d.siteId} · ${d.orgId}`;
  wireChatComposer();
  restoreChat();
  loadPromotions();
})();
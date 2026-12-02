let allPromotions = [];
let chatHistory = [];
let settingsOpen = false;
let currentChatTurn = null;

const PAGE_TITLES = {
  explorer: 'Promotions Buddy',
  assistant: 'AI Assistant',
};

function toggleSidebar() {
  document.getElementById('dashboard')?.classList.toggle('sidebar-open');
}

function closeSidebar() {
  document.getElementById('dashboard')?.classList.remove('sidebar-open');
}

function navigateDashboard(page) {
  const tabId = page === 'assistant' ? 'assistant-tab' : 'explorer-tab';
  const tabEl = document.getElementById(tabId);
  if (tabEl) bootstrap.Tab.getOrCreateInstance(tabEl).show();

  settingsOpen = false;
  updateSettingsBarUI();
  syncNavWithActiveTab();

  closeSidebar();
}

function pulseKpiCards() {
  document.querySelectorAll('.kpi-card').forEach((el) => {
    el.classList.remove('is-updated');
    void el.offsetWidth;
    el.classList.add('is-updated');
  });
}

function syncNavWithActiveTab() {
  const assistantActive = document.getElementById('assistantPane')?.classList.contains('active');
  const page = assistantActive ? 'assistant' : 'explorer';
  document.getElementById('navExplorer')?.classList.toggle('is-active', page === 'explorer' && !settingsOpen);
  document.getElementById('navAssistant')?.classList.toggle('is-active', page === 'assistant' && !settingsOpen);
  document.getElementById('navSettings')?.classList.toggle('is-active', settingsOpen);
  const title = document.getElementById('pageTitle');
  if (!title) return;
  if (settingsOpen) {
    title.textContent = 'Configuration';
    return;
  }
  title.textContent = PAGE_TITLES[page];
}

function toggleSettingsBar() {
  settingsOpen = !settingsOpen;
  updateSettingsBarUI();
  syncNavWithActiveTab();
}

function closeSettingsBar() {
  settingsOpen = false;
  updateSettingsBarUI();
  syncNavWithActiveTab();
}

function updateSettingsBarUI() {
  const body = document.getElementById('settingsHorizontalBody');
  const arrow = document.getElementById('settingsArrow');
  const closeBtn = document.getElementById('settingsCloseBtn');
  const panel = document.getElementById('settingsPanel');
  const toggleBtn = document.getElementById('settingsToggleBtn');

  if (settingsOpen) {
    body.classList.remove('d-none');
    closeBtn.classList.remove('d-none');
    panel?.classList.add('is-open');
    if (arrow) arrow.textContent = '▾';
    toggleBtn?.setAttribute('aria-expanded', 'true');
  } else {
    body.classList.add('d-none');
    closeBtn.classList.add('d-none');
    panel?.classList.remove('is-open');
    if (arrow) arrow.textContent = '▸';
    toggleBtn?.setAttribute('aria-expanded', 'false');
  }
}

function getConfigs() {
  return {
    llmConfig: {
      apiKey: document.getElementById('cfgApiKey').value.trim() || undefined,
      model: document.getElementById('cfgModel').value.trim() || undefined,
    },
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
  <p class="mb-0 mt-1">Search and filter via SCAPI (including custom attributes), inspect promotions, or create and update them with guided confirmations.</p>
    <ul>
      <li>Plain language filters — e.g. <em>promo type as App</em> or <em>promo test is enabled</em></li>
      <li>Explorer tab for full grid view and CRUD actions</li>
    </ul>
  `;
  box.appendChild(el);
  currentChatTurn = null;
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
    if (isMarkdown && window.marked) {
      content.innerHTML = marked.parse(text, { breaks: true, gfm: true });
    } else {
      content.textContent = text;
    }

    block.appendChild(avatar);
    block.appendChild(content);
    turn.appendChild(block);
  }

  box.scrollTop = box.scrollHeight;
}

function appendToCurrentTurn(node) {
  const turn = currentChatTurn || document.getElementById('chatBox');
  turn.appendChild(node);
  document.getElementById('chatBox').scrollTop = document.getElementById('chatBox').scrollHeight;
}

function clearChat() {
  chatHistory = [];
  currentChatTurn = null;
  document.getElementById('chatBox').innerHTML = '';
  appendWelcomeMessage();
}

async function testConnection() {
  setStatus('Testing connection…', 'busy');
  const res = await fetch('/api/test-connection', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(getConfigs()),
  });
  const data = await res.json();
  if (data.ok) {
    setStatus(data.message);
  } else {
    setStatus(data.error || 'Connection failed', 'error');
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

function applyPromotionListPayload(data) {
  allPromotions = data.hits || [];
  const enabledCount = allPromotions.filter((p) => p.enabled).length;
  const disabledCount = allPromotions.filter((p) => !p.enabled).length;
  const productCount = allPromotions.filter((p) => p.promotionClass === 'product').length;
  const orderCount = allPromotions.filter((p) => p.promotionClass === 'order').length;
  const shippingCount = allPromotions.filter((p) => p.promotionClass === 'shipping').length;

  document.getElementById('kpiTotal').textContent = data.total ?? allPromotions.length;
  document.getElementById('kpiEnabled').textContent = enabledCount;
  document.getElementById('kpiDisabled').textContent = disabledCount;
  document.getElementById('kpiProduct').textContent = productCount;
  document.getElementById('kpiOrder').textContent = orderCount;
  document.getElementById('kpiShipping').textContent = shippingCount;
  pulseKpiCards();
  renderGrid();
}

async function loadPromotions({ forceRefresh = false, verifyVersion = false } = {}) {
  const cfg = getConfigs().sfccConfig;
  const badge = document.getElementById('targetBadge');
  if (badge) badge.textContent = `${cfg.siteId} · ${cfg.orgId}`;
  setStatus(forceRefresh ? 'Syncing promotions…' : 'Loading catalog…', 'busy');
  const res = await fetch('/api/promotions/list', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sfccConfig: cfg, forceRefresh, verifyVersion, allowStale: true }),
  });
  const data = await res.json();
  if (data.error) {
    setStatus(data.error, 'error');
    return;
  }
  applyPromotionListPayload(data);
  const statusMsg = data.cache?.message || formatCacheStatusLine(data);
  setStatus(statusMsg);
}

async function fetchUpdatedPromotions() {
  const cfg = getConfigs().sfccConfig;
  setStatus('Checking SFCC for catalog changes…', 'busy');
  const res = await fetch('/api/promotions/fetch-updated', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ sfccConfig: cfg }),
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    setStatus(data.error || 'Fetch updated failed', 'error');
    return;
  }
  applyPromotionListPayload(data);
  if (data.updated) {
    setStatus(data.message || `Updated — ${data.total} promotions loaded from SFCC`);
  } else {
    setStatus(data.message || `Up to date — ${data.total} promotions (local cache)`);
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
  return '<span class="status-chip status-chip--off"><span class="status-chip__dot"></span>Disabled</span>';
}

function archiveBadge(archived) {
  if (archived) {
    return '<span class="archive-chip archive-chip--yes">Archived</span>';
  }
  return '<span class="archive-chip archive-chip--no">Active record</span>';
}

function escapeGridHtml(str) {
  if (typeof escapeHtml === 'function') return escapeHtml(str);
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function updatePromoGridMeta(shown, total) {
  const meta = document.getElementById('promoGridMeta');
  if (!meta) return;
  if (!total) {
    meta.textContent = 'Sync to load promotions from your site';
    return;
  }
  if (shown === total) {
    meta.textContent = `Showing all ${total} promotion${total === 1 ? '' : 's'}`;
    return;
  }
  meta.textContent = `Showing ${shown} of ${total} promotions (filtered)`;
}

function renderGrid() {
  const q = document.getElementById('searchInput').value.toLowerCase();
  const tbody = document.getElementById('promoGridBody');
  tbody.innerHTML = '';

  const filtered = allPromotions.filter((p) => {
    const nameStr = typeof p.name === 'string' ? p.name : p.name?.default || '';
    const matchQ = !q || p.id.toLowerCase().includes(q) || nameStr.toLowerCase().includes(q);
    const matchCols = typeof matchesColumnFilters === 'function' ? matchesColumnFilters(p) : true;
    return matchQ && matchCols;
  });

  if (typeof updateColumnFilterIndicators === 'function') {
    updateColumnFilterIndicators();
  }
  if (typeof closeTableFlyouts === 'function') {
    closeTableFlyouts();
  }

  updatePromoGridMeta(filtered.length, allPromotions.length);

  if (allPromotions.length === 0) {
    tbody.innerHTML = `
      <tr class="promo-table-empty">
        <td colspan="6">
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
        <td colspan="6">
          <div class="promo-empty-state">
            <p class="promo-empty-state__title">No matches</p>
            <p class="promo-empty-state__text">Try clearing search or broadening your filters.</p>
          </div>
        </td>
      </tr>`;
    return;
  }

  for (const p of filtered) {
    const nameStr = typeof p.name === 'string' ? p.name : p.name?.default || '(no display name)';
    const safeId = escapeGridHtml(p.id);
    const safeJs = String(p.id).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    const safeName = escapeGridHtml(nameStr);
    const tr = document.createElement('tr');
    tr.className = 'promo-row';
    tr.innerHTML = `
      <td class="col-id">
        <button type="button" class="promo-id-btn" title="View ${safeId}" onclick="onActionView('${safeJs}')">${safeId}</button>
      </td>
      <td class="col-name">
        <span class="promo-name" title="${safeName}">${safeName}</span>
      </td>
      <td class="col-class">${classBadge(p.promotionClass)}</td>
      <td class="col-status">${statusBadge(p.enabled)}</td>
      <td class="col-archived">${archiveBadge(p.archived)}</td>
      <td class="col-actions">${renderPromoActionButtons(p)}</td>
    `;
    tbody.appendChild(tr);
  }
}

async function deletePromo(id) {
  if (!confirm(`Delete promotion "${id}" from Salesforce B2C Commerce?`)) return;
  const res = await fetch('/api/promotions/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ promotionId: id, ...getConfigs() }),
  });
  const data = await res.json();
  if (data.error) {
    alert(`Delete failed: ${data.error}`);
  } else {
    setStatus(`Deleted ${id}`);
    loadPromotions();
  }
}

async function sendQuickPrompt(text, resetHistory = false) {
  navigateDashboard('assistant');
  if (resetHistory) clearChat();
  document.getElementById('chatInput').value = text;
  await handleChatSubmit(new Event('submit'));
}

async function handleChatSubmit(e) {
  e.preventDefault();
  const input = document.getElementById('chatInput');
  const message = input.value.trim();
  if (!message) return;
  input.value = '';
  addMessage(message, 'user', false);
  setStatus('Processing…', 'busy');

  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, history: chatHistory, ...getConfigs() }),
  });
  const data = await res.json();
  if (data.error) {
    addMessage(`**Error:** ${data.error}`, 'bot', true);
    setStatus('Error', 'error');
  } else {
    chatHistory = data.history;
    addMessage(data.reply, 'bot', true);
    if (typeof renderScapiTraceAccordion === 'function') {
      appendToCurrentTurn(
        renderScapiTraceAccordion({
          scapiTrace: data.scapiTrace,
          intent: data.intent,
          parseSource: data.parseSource,
          route: data.route,
          attributeCatalog: data.attributeCatalog,
        })
      );
    }
  const routeNote =
      data.route === 'direct_promotion_query'
        ? 'Ready · SCAPI direct'
        : 'Ready';
    setStatus(routeNote);
  }
}

function wireDashboardTabs() {
  const explorerTab = document.getElementById('explorer-tab');
  const assistantTab = document.getElementById('assistant-tab');
  explorerTab?.addEventListener('shown.bs.tab', () => {
    settingsOpen = false;
    updateSettingsBarUI();
    syncNavWithActiveTab();
  });
  assistantTab?.addEventListener('shown.bs.tab', () => {
    settingsOpen = false;
    updateSettingsBarUI();
    syncNavWithActiveTab();
  });
}

(async function init() {
  if (typeof wireTableFlyoutDismiss === 'function') wireTableFlyoutDismiss();
  wireDashboardTabs();
  const res = await fetch('/api/defaults');
  const d = await res.json();
  document.getElementById('cfgShortCode').value = d.shortCode;
  document.getElementById('cfgOrgId').value = d.orgId;
  document.getElementById('cfgSiteId').value = d.siteId;
  if (d.tenantId) document.getElementById('cfgTenantId').value = d.tenantId;
  document.getElementById('cfgModel').value = d.model;
  const badge = document.getElementById('targetBadge');
  if (badge) badge.textContent = `${d.siteId} · ${d.orgId}`;
  appendWelcomeMessage();
  loadPromotions();
})();
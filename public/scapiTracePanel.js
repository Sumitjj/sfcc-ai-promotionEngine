function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function formatJsonBlock(value) {
  const raw = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return escapeHtml(raw ?? '');
}

function renderScapiTraceAccordion(meta) {
  const el = document.createElement('div');
  el.className = 'scapi-trace-panel';

  const calls = Array.isArray(meta?.scapiTrace) ? meta.scapiTrace : [];
  const intent = meta?.intent;
  const parseSource = meta?.parseSource || 'n/a';
  const attributeCatalog = Array.isArray(meta?.attributeCatalog) ? meta.attributeCatalog : [];

  const summaryBits = [`${calls.length} request${calls.length === 1 ? '' : 's'}`];
  if (parseSource !== 'n/a') summaryBits.push(parseSource);

  el.innerHTML = `
    <details class="scapi-trace-details">
      <summary class="scapi-trace-summary">
        <span class="scapi-trace-title">API trace</span>
        <span class="scapi-trace-meta">${escapeHtml(summaryBits.join(' · '))}</span>
      </summary>
      <div class="scapi-trace-body">
        ${
          intent
            ? `<p class="scapi-section-label">Resolved intent</p><pre class="scapi-trace-pre">${formatJsonBlock(intent)}</pre>`
            : ''
        }
        ${
          attributeCatalog.length
            ? `<p class="scapi-section-label">Attributes from search</p><pre class="scapi-trace-pre">${formatJsonBlock(attributeCatalog)}</pre>`
            : ''
        }
        <p class="scapi-section-label">SCAPI calls</p>
        <div class="scapi-call-list"></div>
      </div>
    </details>
  `;

  const list = el.querySelector('.scapi-call-list');

  if (!calls.length) {
    list.innerHTML = '<p class="text-muted small mb-0">No trace for this turn (CRUD agent path).</p>';
    return el;
  }

  calls.forEach((call, index) => {
    const item = document.createElement('details');
    item.className = 'scapi-call-item';
    item.open = index === 0 && calls.length <= 2;
    const ok = call.ok;
    item.innerHTML = `
      <summary class="scapi-call-summary">
        <span class="scapi-method">${escapeHtml(call.method)}</span>
        <span>${escapeHtml(call.label || call.id || '')}</span>
        <span class="${ok ? 'text-success' : 'text-danger'}">${call.status}</span>
        <span class="text-muted">${call.durationMs}ms</span>
      </summary>
      <div class="scapi-call-body">
        <div class="mb-2"><span class="scapi-section-label mb-0">URL</span><br/><code class="scapi-url">${escapeHtml(call.url)}</code></div>
        ${
          call.requestBody
            ? `<span class="scapi-section-label">Request</span><pre class="scapi-trace-pre">${formatJsonBlock(call.requestBody)}</pre>`
            : ''
        }
        ${
          call.error
            ? `<span class="scapi-section-label">Error</span><pre class="scapi-trace-pre">${escapeHtml(call.error)}</pre>`
            : `<span class="scapi-section-label">Response</span><pre class="scapi-trace-pre">${formatJsonBlock(call.responseBody)}</pre>`
        }
      </div>
    `;
    list.appendChild(item);
  });

  if (calls.length > 2) {
    const note = document.createElement('p');
    note.className = 'text-muted small mt-2 mb-0';
    note.textContent = 'Large searches may use paginated promotionsSearch only — no per-row GET.';
    list.appendChild(note);
  }

  return el;
}
async function parseJsonSafe(response) {
  const text = await response.text();
  if (!text) {
    return response.ok ? { ok: true } : { error: `HTTP ${response.status}` };
  }
  try {
    const parsed = JSON.parse(text);
    if (!response.ok && !parsed.error) {
      return { ...parsed, error: `HTTP ${response.status}` };
    }
    return parsed;
  } catch {
    return { error: text || `HTTP ${response.status}` };
  }
}

async function crudViewPromotion(promotionId) {
  const res = await fetch('/api/promotions/inspect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ promotionId, ...getConfigs() }),
  });
  return parseJsonSafe(res);
}

async function crudSavePromotion(promotionInput) {
  const res = await fetch('/api/promotions/upsert', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ promotion: promotionInput, ...getConfigs() }),
  });
  return parseJsonSafe(res);
}

async function crudRemovePromotion(promotionId) {
  const res = await fetch('/api/promotions/delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ promotionId, ...getConfigs() }),
  });
  return parseJsonSafe(res);
}
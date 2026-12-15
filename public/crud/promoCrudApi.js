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

function crudPost(path, body) {
  return fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...body, ...getConfigs() }),
  }).then(parseJsonSafe);
}

function crudGetPromotion(promotionId) {
  return crudPost('/api/promotions/get', { promotionId });
}

function crudGetDiscountRule(promotionId) {
  return crudPost('/api/promotions/discount-rule', { promotionId });
}

function crudGetCampaign(promotionId, campaignId) {
  return crudPost('/api/promotions/campaign', { promotionId, campaignId });
}

function crudGetCoupons(couponIds) {
  return crudPost('/api/promotions/coupons', { couponIds });
}

async function crudSavePromotion(promotionInput) {
  const body = { promotion: promotionInput };
  const result = await crudPost('/api/promotions/upsert', body);
  if (!result?.awaitingConfirmation) return result;
  const preview = result.confirmation;
  if (!preview?.token || !window.confirm(
    `${preview.operation} ${preview.promotionId}?\n\n${JSON.stringify(preview.changes, null, 2)}`
  )) return { error: 'Change cancelled.' };
  return crudPost('/api/promotions/upsert', { ...body, confirmationToken: preview.token });
}

async function crudRemovePromotion(promotionId, typedPromotionId) {
  const result = await crudPost('/api/promotions/delete', { promotionId });
  if (!result?.awaitingConfirmation) return result;
  const preview = result.confirmation;
  if (!preview?.token || !window.confirm(`Permanently delete ${preview.promotionId}?`)) {
    return { error: 'Deletion cancelled.' };
  }
  return crudPost('/api/promotions/delete', {
    promotionId, typedPromotionId, confirmationToken: preview.token,
  });
}

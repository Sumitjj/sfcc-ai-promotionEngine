const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.resolve(__dirname, '../public/crud/promoCrudApi.js'), 'utf8');

function harness(confirm) {
  const calls = [];
  const context = vm.createContext({
    window: { confirm },
    getConfigs: () => ({}),
    fetch: async (route, options) => {
      const body = JSON.parse(options.body);
      calls.push({ route, body });
      const data = body.confirmationToken ? { id: 'p1', deleted: true } : {
        awaitingConfirmation: true,
        confirmation: { operation: 'delete', promotionId: 'p1', token: 'fixture', changes: {} },
      };
      return { ok: true, text: async () => JSON.stringify(data) };
    },
  });
  vm.runInContext(source, context);
  return { calls, context };
}

test('cancelling the server preview does not send a write', async () => {
  const { calls, context } = harness(() => false);
  const result = await vm.runInContext("crudSavePromotion({promotionId:'p1', enabled:true})", context);
  assert.equal(result.error, 'Change cancelled.');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].body.confirmationToken, undefined);
});

test('confirmed deletion sends the server token and typed target', async () => {
  const { calls, context } = harness(() => true);
  const result = await vm.runInContext("crudRemovePromotion('p1','p1')", context);
  assert.equal(result.deleted, true);
  assert.deepEqual(calls, [
    { route: '/api/promotions/delete', body: { promotionId: 'p1' } },
    { route: '/api/promotions/delete',
      body: { promotionId: 'p1', typedPromotionId: 'p1', confirmationToken: 'fixture' } },
  ]);
});

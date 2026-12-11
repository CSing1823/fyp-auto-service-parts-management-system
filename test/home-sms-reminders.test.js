const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');

// Normalise line endings: with core.autocrlf the checkout is CRLF and the '\n' anchors below would miss.
const source = fs.readFileSync(require.resolve('../server.js'), 'utf8').replace(/\r\n/g, '\n');
const processor = source.slice(source.indexOf('function processDueSmsReminders('), source.indexOf('  return result;\n}', source.indexOf('function processDueSmsReminders(')) + '  return result;\n}'.length);
const routeSignature = "app.post('/api/service-reminders/process-sms'";
const middlewareStart = source.indexOf(routeSignature);
const middleware = source.slice(middlewareStart, source.indexOf('\n});', middlewareStart) + '\n});'.length);
const route = source.slice(source.lastIndexOf(routeSignature), source.indexOf("app.post('/api/service-reminders/:id/retry'"));
const settings = source.slice(source.indexOf('const homeSmsReminderBatchLimit'), source.indexOf('const fixedPasswordResetEmail'));

function fixture({ closed = false, held = false, providerError, stale = 0, due = 1, readMs = 0, holdMs = 0, sendMs = 0, env = {} } = {}) {
  const limits = [];
  const states = new Map(Array.from({ length: due }, (_, i) => [`due${i}`, 'Pending']));
  let elapsed = 0;
  let sends = 0;
  let completions = 0;
  const handlers = [];
  const collection = {
    find(filter) {
      const kind = filter.smsReminderProcessingUntil ? 'modern' : filter.reminderDate ? 'due' : 'legacy';
      let limit = Infinity;
      const rows = kind === 'due'
        ? [...states].filter(([, state]) => state === 'Pending').map(([_id]) => ({ _id }))
        : Array.from({ length: stale }, (_, i) => ({ _id: `${kind}${i}` }));
      return {
        sort() { return this; },
        limit(n) { limit = n; limits.push([kind, n]); return this; },
        async toArray() {
          if (kind === 'due') elapsed += readMs;
          return rows.slice(0, limit);
        }
      };
    },
    async findOne(filter) { return filter.reminderDate && [...states.values()].includes('Pending') ? {} : null; },
    async findOneAndUpdate({ _id }) {
      if (states.get(_id) !== 'Pending') return null;
      states.set(_id, 'Processing');
      return { _id };
    },
    async updateMany(filter) { return { modifiedCount: filter._id?.$in.length ?? stale }; },
    async updateOne(filter, update) {
      if (states.has(filter._id)) states.set(filter._id, update.$set.smsReminderStatus);
      return { matchedCount: 1, modifiedCount: 1 };
    }
  };
  vm.runInNewContext(`${settings}\n${processor}\n${middleware}\n${route}`, {
    app: { post(path, callback) { handlers.push(callback); } },
    process: { env },
    maintenance: {
      async runOpen(callback) {
        if (closed) throw Object.assign(new Error('closed'), { statusCode: 503 });
        return callback();
      },
      collection: () => collection,
      start: async () => ({}),
      complete: async () => { completions++; }
    },
    mongoose: {},
    reminderHeld: async () => { elapsed += holdMs; return held; },
    getCurrentIsoDate: () => '2026-12-05',
    smsReminderProcessingLeaseMs: 120000,
    smsReminderRequestTimeoutMs: 8_000,
    performance: { now: () => elapsed },
    vehiclesServicesCollectionName: 'Services',
    console: { error() {} },
    crypto,
    async sendSmsReminder() {
      sends++;
      elapsed += sendMs;
      if (providerError) throw Object.assign(new Error('provider outcome'), { smsOutcome: providerError });
      return { provider: 'test', messageId: 'test' };
    }
  });
  return {
    limits,
    get state() { return states.get('due0'); },
    get sends() { return sends; },
    get completions() { return completions; },
    async run() {
      const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(body) { this.body = body; } };
      const request = { body: { trigger: 'home', batchLimit: 100 } };
      handlers[0](request, response, () => {});
      await handlers[1](request, response);
      return response;
    }
  };
}

test('Home uses server-owned limits for due, modern stale and legacy stale rows', async () => {
  const f = fixture({ stale: 15, due: 25 });
  const res = await f.run();
  assert.deepEqual(f.limits, [['modern', 5], ['legacy', 5], ['due', 20]]);
  assert.equal(res.body.unknownCount, 10);
  assert.equal(res.body.sentCount, 20);
  assert.equal(res.body.hasMore, true);
});

test('Home completes zero, fewer than twenty, and exactly twenty eligible candidates when time permits', async () => {
  for (const due of [0, 7, 20]) {
    const f = fixture({ due });
    const res = await f.run();
    assert.equal(res.body.dueCount, due);
    assert.equal(res.body.claimedCount, due);
    assert.equal(res.body.sentCount, due);
    assert.equal(res.body.hasMore, false);
    assert.equal(f.sends, due);
  }
});

test('Vercel defaults to safe deferral until a valid longer budget is configured', async () => {
  for (const value of [undefined, '20e3', '240001', '1000000']) {
    const f = fixture({ env: { VERCEL: '1', FYP_HOME_SMS_EXECUTION_BUDGET_MS: value } });
    assert.equal((await f.run()).body.budgetExhausted, true);
    assert.equal(f.limits.length, 0);
    assert.equal(f.sends, 0);
  }
  const f = fixture({ env: { VERCEL_ENV: 'preview', FYP_HOME_SMS_EXECUTION_BUDGET_MS: '30000' } });
  assert.equal((await f.run()).body.sentCount, 1);
});

test('Home accepts the exact 240-second budget ceiling', async () => {
  const f = fixture({
    readMs: 219_999,
    env: { VERCEL: '1', FYP_HOME_SMS_EXECUTION_BUDGET_MS: '240000' }
  });
  assert.equal((await f.run()).body.sentCount, 1);
});

test('Home stops before claiming when reads or recovery checks consume the reserve', async () => {
  for (const timing of [{ readMs: 10_000 }, { holdMs: 10_000 }]) {
    const f = fixture(timing);
    const res = await f.run();
    assert.equal(res.body.budgetExhausted, true);
    assert.equal(res.body.hasMore, true);
    assert.equal(res.body.claimedCount, 0);
    assert.equal(f.state, 'Pending');
    assert.equal(f.sends, 0);
  }
});

test('Home settles an in-flight result before deferring further claims', async () => {
  const f = fixture({ due: 3, readMs: 9_999, sendMs: 20_500 });
  const res = await f.run();
  assert.equal(res.body.sentCount, 1);
  assert.equal(f.state, 'Sent');
  assert.equal(f.completions, 1);
  assert.equal(res.body.claimedCount, 1);
  assert.equal(res.body.budgetExhausted, true);
  assert.equal(res.body.hasMore, true);
});

test('concurrent Home requests send only for the winning atomic claim', async () => {
  const f = fixture();
  const responses = await Promise.all([f.run(), f.run()]);
  assert.equal(f.sends, 1);
  assert.equal(responses.reduce((total, res) => total + res.body.claimedCount, 0), 1);
});

test('Home observes maintenance closure and recovery holds before sending', async () => {
  const closed = fixture({ closed: true });
  assert.equal((await closed.run()).statusCode, 503);
  assert.equal(closed.limits.length, 0);
  assert.equal(closed.sends, 0);
  const held = fixture({ held: true });
  assert.equal((await held.run()).body.skippedCount, 1);
  assert.equal(held.sends, 0);
});

test('Home distinguishes rejected and uncertain provider outcomes', async () => {
  for (const [providerError, status, counter] of [['failed', 'Failed', 'failedCount'], ['unknown', 'Unknown', 'unknownCount']]) {
    const f = fixture({ providerError });
    assert.equal((await f.run()).body[counter], 1);
    assert.equal(f.state, status);
    assert.equal((await f.run()).body.claimedCount, 0);
    assert.equal(f.sends, 1);
  }
});

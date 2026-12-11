"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const html = fs.readFileSync(path.join(__dirname, "..", "public", "home.html"), "utf8");
const script = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].at(-1)[1];

function openHome(session, apiFetch) {
  const listeners = new Map();
  const context = {
    requireAuth: () => session,
    window: { apiFetch },
    document: {
      querySelector: () => ({
        addEventListener: (event, listener) => listeners.set(event, listener)
      })
    }
  };
  vm.runInNewContext(script, context);
  return listeners;
}

const flush = () => new Promise(setImmediate);

test("Home asynchronously requests reminder processing only after the staff session is confirmed", async () => {
  const calls = [];
  let confirm;
  const session = new Promise((resolve) => { confirm = resolve; });
  const apiFetch = async (...request) => { calls.push(request); return { ok: true }; };
  const listeners = openHome(session, apiFetch);
  assert.equal(listeners.has("click"), true);
  assert.equal(calls.length, 0);
  confirm({ role: "Staff" });
  await flush();
  assert.equal(calls.length, 1);
  const [url, options] = calls[0];
  assert.equal(url, "/api/service-reminders/process-sms");
  assert.equal(options.method, "POST");
  assert.equal(options.headers["Content-Type"], "application/json");
  assert.deepEqual(JSON.parse(options.body), { trigger: "home" });
  await flush();
  assert.equal(calls.length, 1);
});

test("Home requests once for an already authenticated visit and tolerates failed responses", async () => {
  const session = Promise.resolve({ role: "Admin" });
  for (const respond of [() => ({ ok: false, status: 503 }), () => { throw new Error("offline"); }]) {
    let requests = 0;
    openHome(session, async () => { requests += 1; return respond(); });
    await flush();
    assert.equal(requests, 1);
  }
});

test("Unauthenticated Home visits never request reminder processing", async () => {
  let requests = 0;
  const apiFetch = async () => { requests += 1; };
  openHome(Promise.resolve(null), apiFetch);
  openHome(Promise.reject(new Error("session check failed")), apiFetch);
  await flush();
  assert.equal(requests, 0);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createWatcher, INSTANCE_ENDPOINT } = require("../public/js/dev-backend-reload.js");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const response = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

function makeWatcher(t, { hostname = "127.0.0.1", fetchImpl } = {}) {
  const calls = [];
  let intervalCallback = null;
  let timerId = 0;
  let clearCount = 0;
  let reloadCount = 0;
  const watcher = createWatcher({
    location: { hostname, reload() { reloadCount += 1; } },
    reload: () => { reloadCount += 1; },
    fetchImpl: async (...args) => { calls.push(args); return fetchImpl(...args); },
    setInterval(callback, delay) { intervalCallback = callback; assert.equal(delay, 2500); return ++timerId; },
    clearInterval(id) { assert.equal(id, timerId); clearCount += 1; }
  });
  t.after(() => watcher.stop());
  return {
    watcher,
    calls,
    tick: async () => { intervalCallback?.(); await new Promise((resolve) => setImmediate(resolve)); },
    reloads: () => reloadCount,
    clears: () => clearCount
  };
}

test("the first ready backend response establishes a baseline without reloading", async (t) => {
  const f = makeWatcher(t, { fetchImpl: async () => response(200, { instanceId: "backend-instance-0001", ready: true }) });
  f.watcher.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.reloads(), 0);
  assert.equal(f.watcher.snapshot().instanceId, "backend-instance-0001");
  assert.equal(f.calls[0][0], INSTANCE_ENDPOINT);
  assert.equal(f.calls[0][1].credentials, "omit");
  assert.equal(f.calls[0][1].cache, "no-store");
});

test("a changed backend instance ID reloads the local page once", async (t) => {
  let instanceId = "backend-instance-0001";
  const f = makeWatcher(t, { fetchImpl: async () => response(200, { instanceId, ready: true }) });
  f.watcher.start();
  await new Promise((resolve) => setImmediate(resolve));
  instanceId = "backend-instance-0002";
  await f.watcher.check();
  await f.watcher.check();
  assert.equal(f.reloads(), 1);
  assert.equal(f.watcher.snapshot().stopped, true);
  assert.equal(f.clears(), 1);
});

test("a backend outage followed by readiness reloads even when the ID is unchanged", async (t) => {
  let available = true;
  const f = makeWatcher(t, { fetchImpl: async () => {
    if (!available) throw new TypeError("backend restarting");
    return response(200, { instanceId: "backend-instance-0001", ready: true });
  } });
  f.watcher.start();
  await new Promise((resolve) => setImmediate(resolve));
  available = false;
  await f.watcher.check();
  assert.equal(f.watcher.snapshot().unavailable, true);
  available = true;
  await f.watcher.check();
  assert.equal(f.reloads(), 1);
});

test("frontend is not polled outside loopback", async (t) => {
  let requests = 0;
  const f = makeWatcher(t, { hostname: "chai-huah-auto-service.vercel.app", fetchImpl: async () => { requests += 1; return response(200, {}); } });
  assert.equal(f.watcher.enabled, false);
  f.watcher.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 0);
  assert.equal(f.reloads(), 0);
});

test("localhost frontend alias is not polled because it is not the approved development Origin", async (t) => {
  let requests = 0;
  const f = makeWatcher(t, { hostname: "localhost", fetchImpl: async () => { requests += 1; return response(200, {}); } });
  assert.equal(f.watcher.enabled, false);
  f.watcher.start();
  await f.watcher.check();
  assert.equal(requests, 0);
});

test("endpoint absence or rejected origin stops polling", async (t) => {
  const f = makeWatcher(t, { fetchImpl: async () => response(404, {}) });
  f.watcher.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.watcher.snapshot().stopped, true);
  assert.equal(f.clears(), 1);
});

test("shared protected pages and standalone access pages load the development watcher", () => {
  const auth = read("public/js/auth.js");
  const liveServer = JSON.parse(read(".vscode/settings.json"));
  assert.equal(liveServer["liveServer.settings.port"], 5501);
  assert.equal(liveServer["liveServer.settings.root"], "/public");
  assert.match(auth, /dev-backend-reload\.js/);
  assert.match(auth, /window\.location\.hostname === "127\.0\.0\.1"/);
  for (const page of ["public/login.html", "public/privileged-login.html", "public/privileged-reset.html", "public/backup-recovery.html"]) {
    assert.match(read(page), /js\/dev-backend-reload\.js/);
  }
  const script = read("public/js/dev-backend-reload.js");
  assert.match(script, /LOCAL_HOSTS/);
  assert.match(script, /targetAddressSpace\s*=\s*"loopback"/);
});

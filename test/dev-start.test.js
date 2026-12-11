"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const { EventEmitter, once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { execFileSync, spawn, spawnSync } = require("node:child_process");
const {
  PORTABLE_NODE,
  DEVELOPMENT_FLAG,
  ALLOWED_ORIGINS,
  buildDevelopmentEnvironment,
  buildNodemonArgs,
  resolveNodeExecutable,
  isProductionEnvironment,
  acquireInstanceLock,
  checkPortAvailable,
  createDevelopmentSupervisor,
  startProductionBackend,
  isAgentHealthy
} = require("../scripts/dev-start");

function tempDirectory(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "fyp-dev-start-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

const LOCK_SCRIPT = require.resolve("../scripts/dev-start");
const OLD_PID = 31324;
const NEW_PID = 31325;
const originalOwner = { image: "node.exe", instance: "win32:639319675076607096" };
const replacementOwner = { image: "node.exe", instance: "win32:639319675086607096" };

function seedLock(filename, fields = {}) {
  const record = { version: 2, pid: OLD_PID, runId: randomUUID(), startedAt: new Date().toISOString(),
    owner: originalOwner, ...fields };
  const raw = `${JSON.stringify(record)}\n`;
  fs.writeFileSync(filename, raw, { flag: "wx" });
  return raw;
}

function readArchives(filename) {
  const directory = path.dirname(filename);
  const prefix = `${path.basename(filename)}.stale-`;
  return fs.readdirSync(directory).filter((name) => name.startsWith(prefix))
    .map((name) => fs.readFileSync(path.join(directory, name), "utf8"));
}

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.stdout = null;
    this.stderr = null;
    this.exitCode = null;
    this.killed = false;
    this.signals = [];
  }

  kill(signal) {
    this.signals.push(signal);
    this.killed = true;
    queueMicrotask(() => {
      this.exitCode = 0;
      this.emit("exit", 0, null);
      this.emit("close", 0, null);
    });
    return true;
  }
}

test("development environment is child-scoped and pins the exact local origins and ports", () => {
  const inherited = { NODE_ENV: "test", PATH: "original-path" };
  const configured = buildDevelopmentEnvironment(inherited);
  assert.equal(configured.NODE_ENV, "development");
  assert.equal(configured.PORT, "3000");
  assert.equal(configured[DEVELOPMENT_FLAG], "true");
  assert.equal(configured[ALLOWED_ORIGINS], "http://127.0.0.1:5501,https://chai-huah-auto-service.vercel.app");
  assert.equal(inherited.NODE_ENV, "test");
  assert.equal(inherited[DEVELOPMENT_FLAG], undefined);
});

test("local development resolves the portable Node 22 runtime and rejects other runtimes when absent", () => {
  assert.equal(resolveNodeExecutable({ existsSync: (filename) => filename === PORTABLE_NODE, version: "v24.0.0" }), PORTABLE_NODE);
  assert.equal(resolveNodeExecutable({ existsSync: () => false, version: "v22.23.5", execPath: "node22" }), "node22");
  assert.throws(() => resolveNodeExecutable({ existsSync: () => false, version: "v24.0.0" }), /Node\.js 22/);
});

test("hosted and production environments are separated from local development", () => {
  assert.equal(isProductionEnvironment({ NODE_ENV: "production" }), true);
  assert.equal(isProductionEnvironment({ VERCEL: "1" }), true);
  assert.equal(isProductionEnvironment({ VERCEL_ENV: "preview" }), true);
  assert.equal(isProductionEnvironment({ NODE_ENV: "development" }), false);
});

test("Nodemon watches only relevant source and ignores runtime output while using graceful SIGTERM", () => {
  const backend = buildNodemonArgs("backend");
  const agent = buildNodemonArgs("agent");
  assert.ok(backend.includes("server.js"));
  assert.ok(backend.includes("scripts/privileged-access.js"));
  assert.ok(backend.includes("scripts/dev-readiness.js"));
  assert.ok(agent.includes("scripts/local-backup-agent.js"));
  assert.ok(agent.includes("scripts/backup-lib.js"));
  for (const args of [backend, agent]) {
    assert.ok(args.includes("SIGTERM"));
    assert.ok(args.includes("backups/**"));
    assert.ok(args.includes("**/*.archive.gz"));
    assert.ok(args.includes("**/*.jsonl"));
    assert.ok(args.includes("**/*.lock"));
  }
  assert.equal(agent.includes("scripts/backup-database.js"), false);
  assert.equal(agent.includes("scripts/restore-database.js"), false);
});

test("atomic startup lock rejects a second owner and releases only its own record", (t) => {
  const directory = tempDirectory(t);
  const filename = path.join(directory, "npm-start.lock");
  const first = acquireInstanceLock({ filename, pid: process.pid });
  assert.throws(() => acquireInstanceLock({ filename, pid: process.pid }), /already running/);
  assert.equal(first.release(), true);
  assert.equal(fs.existsSync(filename), false);
});

test("a terminated supervisor's real process identity is recovered and archived", (t) => {
  const filename = path.join(tempDirectory(t), "npm-start.lock");
  execFileSync(process.execPath, ["-e", "require(process.argv[1]).acquireInstanceLock({ filename: process.argv[2] });",
    LOCK_SCRIPT, filename], { stdio: "pipe" });
  const stale = fs.readFileSync(filename, "utf8");
  const lock = acquireInstanceLock({ filename });
  assert.deepEqual(readArchives(filename), [stale]);
  assert.notEqual(JSON.parse(stale).runId, lock.runId);
  assert.equal(lock.release(), true);
});

test("Windows PID reuse is detected even when both process images are Node.exe", (t) => {
  const filename = path.join(tempDirectory(t), "npm-start.lock");
  const stale = seedLock(filename);
  const lock = acquireInstanceLock({ filename, pid: NEW_PID, inspect: () => replacementOwner });
  assert.deepEqual(readArchives(filename), [stale]);
  assert.equal(JSON.parse(fs.readFileSync(filename, "utf8")).pid, NEW_PID);
  assert.equal(lock.release(), true);
});

test("a legacy lock pointing to Windows Service Host is archived even when process creation time is protected", (t) => {
  const filename = path.join(tempDirectory(t), "npm-start.lock");
  const stale = seedLock(filename, { version: undefined, owner: undefined });
  const inspect = (pid) => pid === OLD_PID ? { image: "svchost.exe", instance: null, platform: "win32" } : replacementOwner;
  const lock = acquireInstanceLock({ filename, pid: NEW_PID, inspect });
  assert.deepEqual(readArchives(filename), [stale]);
  assert.equal(lock.release(), true);
});

test("malformed, unverified and live legacy ownership fail closed", (t) => {
  const directory = tempDirectory(t);
  const cases = [
    ["truncated", (file) => fs.writeFileSync(file, '{"pid":'), () => null, /malformed/],
    ["invalid-identity", (file) => seedLock(file, { owner: { image: "node.exe", instance: "invalid" } }),
      () => replacementOwner, /malformed/],
    ["unavailable-probe", seedLock, () => { throw new Error("Access denied"); }, /Cannot verify/],
    ["protected-identity", seedLock, () => ({ image: "node.exe", instance: null, platform: "win32" }), /Cannot verify/],
    ["unexpected-image", seedLock, () => ({ ...originalOwner, image: "different.exe" }), /Cannot verify/],
    ["live-legacy", (file) => seedLock(file, { version: undefined, owner: undefined }), () => originalOwner, /live legacy/]
  ];
  for (const [name, seed, inspect, expected] of cases) {
    const filename = path.join(directory, `${name}.lock`);
    seed(filename);
    const prior = fs.readFileSync(filename, "utf8");
    assert.throws(() => acquireInstanceLock({ filename, pid: NEW_PID, inspect }), expected);
    assert.equal(fs.readFileSync(filename, "utf8"), prior);
    assert.deepEqual(readArchives(filename), []);
  }
});

test("concurrent supervisors serialize stale-lock recovery and only one acquires the lock", { timeout: 15000 }, async (t) => {
  const filename = path.join(tempDirectory(t), "npm-start.lock");
  const stale = seedLock(filename, { pid: 0x7ffffffe });
  const program = `
    const { acquireInstanceLock } = require(process.argv[1]);
    process.send("ready");
    process.once("message", () => {
      try {
        const lock = acquireInstanceLock({ filename: process.argv[2] });
        process.send({ runId: lock.runId });
        process.once("message", () => { lock.release(); process.disconnect(); });
      } catch (error) {
        process.send({ error: error.message });
        process.disconnect();
      }
    });
  `;
  const children = Array.from({ length: 2 }, () => spawn(process.execPath, ["-e", program, LOCK_SCRIPT, filename],
    { stdio: ["ignore", "ignore", "ignore", "ipc"] }));
  t.after(() => {
    for (const child of children) if (child.connected) child.disconnect();
  });
  const exits = children.map((child) => once(child, "exit"));
  await Promise.all(children.map((child) => once(child, "message")));
  const responses = children.map((child) => once(child, "message"));
  for (const child of children) child.send("acquire");
  const results = (await Promise.all(responses)).map(([message]) => message);
  const winningIndex = results.findIndex((result) => result.runId);
  assert.ok(winningIndex >= 0, JSON.stringify(results));
  assert.match(results[1 - winningIndex].error, /already running/);
  assert.equal(JSON.parse(fs.readFileSync(filename, "utf8")).runId, results[winningIndex].runId);
  assert.deepEqual(readArchives(filename), [stale]);
  children[winningIndex].send("release");
  await Promise.all(exits);
  assert.equal(fs.existsSync(filename), false);
});

test("a process interrupted before atomic publication leaves no canonical lock and releases the transaction guard", (t) => {
  const directory = tempDirectory(t);
  const filename = path.join(directory, "npm-start.lock");
  const program = `
    const fs = require("node:fs");
    const { acquireInstanceLock } = require(process.argv[1]);
    const interruptedFs = { ...fs, linkSync() { process.exit(17); } };
    acquireInstanceLock({ filename: process.argv[2], fsModule: interruptedFs });
  `;
  const interrupted = spawnSync(process.execPath, ["-e", program, LOCK_SCRIPT, filename]);
  assert.equal(interrupted.status, 17, interrupted.stderr.toString());
  assert.equal(fs.existsSync(filename), false);
  assert.equal(fs.readdirSync(directory).filter((name) => name.startsWith("npm-start.lock.pending-")).length, 1);
  const lock = acquireInstanceLock({ filename });
  assert.equal(lock.release(), true);
});

test("a replacement lock written during stale-owner inspection is preserved", (t) => {
  const filename = path.join(tempDirectory(t), "npm-start.lock");
  seedLock(filename);
  let replacement;
  const inspect = (pid) => {
    if (pid !== OLD_PID) return replacementOwner;
    fs.renameSync(filename, `${filename}.original`);
    replacement = seedLock(filename, { pid: NEW_PID, owner: replacementOwner });
    return null;
  };
  assert.throws(() => acquireInstanceLock({ filename, pid: NEW_PID, inspect }), /lock changed during stale-lock inspection/);
  assert.equal(fs.readFileSync(filename, "utf8"), replacement);
  assert.deepEqual(readArchives(filename), []);
});

test("an earlier supervisor cannot release a replacement lock", (t) => {
  const filename = path.join(tempDirectory(t), "npm-start.lock");
  const first = acquireInstanceLock({ filename, pid: OLD_PID, inspect: () => originalOwner });
  const next = acquireInstanceLock({ filename, pid: NEW_PID, inspect: () => replacementOwner });
  assert.equal(first.release(), false);
  assert.equal(JSON.parse(fs.readFileSync(filename, "utf8")).runId, next.runId);
  assert.equal(next.release(), true);
});

test("occupied local port is reported without attempting to stop its owner", async (t) => {
  const listener = net.createServer();
  await new Promise((resolve) => listener.listen(0, "127.0.0.1", resolve));
  const port = listener.address().port;
  t.after(() => new Promise((resolve) => listener.close(resolve)));
  await assert.rejects(checkPortAvailable(port), new RegExp(`Port ${port} on 127\\.0\\.0\\.1 is unavailable`));
  assert.equal(listener.listening, true);
});

test("supervisor launches both services with scoped environment and Ctrl+C stops owned watchers", async (t) => {
  const directory = tempDirectory(t);
  const children = [];
  const calls = [];
  const supervisor = createDevelopmentSupervisor({
    projectRoot: directory,
    lockPath: path.join(directory, ".dev-runtime", "npm-start.lock"),
    nodeExecutable: PORTABLE_NODE, checkAgentHealth: async () => false,
    environment: { PATH: "inherited-path", NODE_ENV: "test" },
    checkPort: async () => true,
    spawnProcess: (executable, args, settings) => {
      const child = new FakeChild();
      children.push(child);
      calls.push({ executable, args, settings });
      return child;
    },
    output: { stdout: { write() {} }, stderr: { write() {} } }
  });
  const running = await supervisor.start();
  assert.equal(calls.length, 2);
  assert.equal(calls[0].executable, PORTABLE_NODE);
  assert.equal(calls[0].settings.env.NODE_ENV, "development");
  assert.equal(calls[0].settings.env[DEVELOPMENT_FLAG], "true");
  assert.equal(calls[1].settings.env[ALLOWED_ORIGINS], "http://127.0.0.1:5501,https://chai-huah-auto-service.vercel.app");
  assert.ok(calls[0].settings.env.PATH.startsWith(path.dirname(PORTABLE_NODE)));
  assert.ok(fs.existsSync(path.join(directory, ".dev-runtime", "npm-start.lock")));
  await running.stop("SIGINT");
  assert.equal(await running.completion, 0);
  assert.deepEqual(children.map((child) => child.signals), [["SIGINT"], ["SIGINT"]]);
  assert.equal(fs.existsSync(path.join(directory, ".dev-runtime", "npm-start.lock")), false);
});

test("supervisor reuses an already healthy Agent and starts only the backend", async (t) => {
  const directory = tempDirectory(t);
  const calls = [];
  const ports = [];
  const logs = [];
  const supervisor = createDevelopmentSupervisor({
    projectRoot: directory, nodeExecutable: PORTABLE_NODE,
    lockPath: path.join(directory, ".dev-runtime", "npm-start.lock"),
    environment: { PATH: "inherited-path", NODE_ENV: "test" },
    checkPort: async (port) => { ports.push(port); return true; },
    checkAgentHealth: async () => true,
    spawnProcess: (executable, args) => { calls.push(args); return new FakeChild(); },
    output: { stdout: { write: (text) => logs.push(text) }, stderr: { write() {} } }
  });
  const running = await supervisor.start();
  assert.equal(calls.length, 1, "only the backend watcher is started");
  assert.ok(calls[0].includes("server.js"));
  assert.deepEqual(ports, [3000], "port 4318 belongs to the running Agent and is not checked");
  assert.ok(logs.includes("[dev] Using the already running Local Backup Agent\n"));
  await running.stop("SIGINT");
  assert.equal(await running.completion, 0);
});

test("isAgentHealthy accepts only an online /health answer from 127.0.0.1:4318", async () => {
  let requested;
  assert.equal(await isAgentHealthy({ fetchImpl: async (url) => { requested = url; return { ok: true, json: async () => ({ status: "online" }) }; } }), true);
  assert.equal(requested, "http://127.0.0.1:4318/health");
  assert.equal(await isAgentHealthy({ fetchImpl: async () => ({ ok: false, json: async () => ({}) }) }), false);
  assert.equal(await isAgentHealthy({ fetchImpl: async () => ({ ok: true, json: async () => ({ status: "other" }) }) }), false);
  assert.equal(await isAgentHealthy({ fetchImpl: async () => { throw new Error("ECONNREFUSED"); } }), false);
});

test("explicit scoped local mode gives the runtime credential only to the backend", async (t) => {
  const directory = tempDirectory(t);
  const received = [];
  const buffer = Buffer.from("a".repeat(64));
  const supervisor = createDevelopmentSupervisor({
    projectRoot: directory, scoped: true, nodeExecutable: PORTABLE_NODE, checkAgentHealth: async () => false,
    environment: {
      PATH: "inherited-path", mongodb_uri: "legacy", MONGODB_RESTORE_URI: "legacy-restore",
      FYP_PRODUCTION_EXECUTE_URI: "secret-uri", FYP_MAINTENANCE_ENABLED: "false", SMTP_PASS: "backend-only",
      NODE_OPTIONS: "--require legacy"
    },
    checkPort: async () => true,
    readCredential: async (context) => {
      assert.equal(context.username, "fyp_runtime");
      return buffer;
    },
    spawnProcess(_exe, _args, settings) {
      received.push(settings.env);
      return new FakeChild();
    },
    output: { stdout: { write() {} }, stderr: { write() {} } }
  });
  const running = await supervisor.start();
  try {
    const [backend, agent] = received;
    assert.notEqual(backend, agent);
    assert.equal(new URL(backend.MONGODB_URI).username, "fyp_runtime");
    assert.equal(new URL(backend.MONGODB_URI).pathname, "/fyp_db");
    assert.equal(backend.SMTP_PASS, "backend-only");
    assert.ok(buffer.every((value) => value === 0));
    for (const env of received) {
      assert.equal(env.FYP_LOCAL_SCOPED_CREDENTIALS, "true");
      assert.equal(env.FYP_MAINTENANCE_ENABLED, "true");
      assert.equal(env.mongodb_uri, undefined);
      assert.equal(env.MONGODB_RESTORE_URI, undefined);
      assert.equal(env.FYP_PRODUCTION_EXECUTE_URI, undefined);
      assert.equal(env.NODE_OPTIONS, undefined);
    }
    assert.equal(agent.MONGODB_URI, undefined);
    assert.equal(agent.SMTP_PASS, undefined);
  } finally {
    await running.stop("SIGINT");
  }
});

test("scoped startup with an unavailable confirmed vault credential starts neither service", async (t) => {
  const directory = tempDirectory(t);
  const lockPath = path.join(directory, ".dev-runtime", "npm-start.lock");
  const supervisor = createDevelopmentSupervisor({
    projectRoot: directory, lockPath, scoped: true, nodeExecutable: PORTABLE_NODE, checkAgentHealth: async () => false,
    environment: { MONGODB_URI: "legacy" }, checkPort: async () => true,
    readCredential: async () => { throw new Error("private vault diagnostic"); },
    spawnProcess: () => assert.fail("A failed vault check must not start a watcher."),
    output: { stdout: { write() {} }, stderr: { write() {} } }
  });
  await assert.rejects(supervisor.start(), (error) => {
    assert.match(error.message, /confirmed scoped MongoDB credential is unavailable/);
    assert.ok(!error.message.includes("private vault"));
    return true;
  });
  assert.equal(fs.existsSync(lockPath), false);
});

test("stopping during a pending port check releases the lock and suppresses later spawns", async (t) => {
  const directory = tempDirectory(t);
  const filename = path.join(directory, "npm-start.lock");
  let resolvePort;
  const portCalls = [];
  const supervisor = createDevelopmentSupervisor({
    projectRoot: directory,
    lockPath: filename,
    nodeExecutable: PORTABLE_NODE, checkAgentHealth: async () => false,
    checkPort: (port) => {
      portCalls.push(port);
      return new Promise((resolve) => { resolvePort = resolve; });
    },
    spawnProcess() { assert.fail("Interrupted startup must not spawn any watcher."); }
  });
  const starting = supervisor.start();
  assert.equal(fs.existsSync(filename), true);
  await supervisor.stop();
  const replacement = acquireInstanceLock({ filename });
  resolvePort(true);
  const interrupted = await starting;
  assert.equal(await interrupted.completion, 0);
  assert.deepEqual(portCalls, [3000]);
  assert.equal(JSON.parse(fs.readFileSync(filename, "utf8")).runId, replacement.runId);
  assert.equal(replacement.release(), true);
});

test("a watcher that fails to spawn releases the lock after its close event", async (t) => {
  const directory = tempDirectory(t);
  const filename = path.join(directory, "npm-start.lock");
  const supervisor = createDevelopmentSupervisor({
    projectRoot: directory,
    lockPath: filename,
    nodeExecutable: PORTABLE_NODE, checkAgentHealth: async () => false,
    checkPort: async () => true,
    spawnProcess: () => new FakeChild(),
    output: { stdout: { write() {} }, stderr: { write() {} } }
  });
  const running = await supervisor.start();
  const [failed, healthy] = running.children;
  // A real failed spawn never receives an exit event or an exit code.
  failed.kill = () => false;
  failed.emit("error", new Error("Spawn failed"));
  failed.emit("close", -4058, null);
  assert.equal(await running.completion, 1);
  assert.deepEqual(healthy.signals, ["SIGINT"]);
  assert.equal(fs.existsSync(filename), false);
});

test("production entry remains backend-only and cannot inherit local development mode", () => {
  let invocation;
  const child = new FakeChild();
  const result = startProductionBackend({
    projectRoot: "D:/FYP",
    execPath: "node-production",
    environment: { NODE_ENV: "development", [DEVELOPMENT_FLAG]: "true", [ALLOWED_ORIGINS]: "http://127.0.0.1:5501" },
    spawnProcess: (...args) => { invocation = args; return child; }
  });
  assert.equal(result, child);
  assert.equal(invocation[0], "node-production");
  assert.deepEqual(invocation[1], [path.resolve("D:/FYP", "server.js")]);
  assert.equal(invocation[2].env.NODE_ENV, "production");
  assert.equal(invocation[2].env[DEVELOPMENT_FLAG], undefined);
  assert.equal(invocation[2].env[ALLOWED_ORIGINS], "http://127.0.0.1:5501");
});

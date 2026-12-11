"use strict";

const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const { spawn } = require("node:child_process");
const readline = require("node:readline");
const { acquireInstanceLock: acquireStartupLock } = require("./dev-start-lock");
const {
  SCOPED_RUNTIME_USER, requestedLocalScope, scopedLocalEnabled, loadScopedMongoUri, buildScopedEnvironment
} = require("./scoped-local-credentials");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const PORTABLE_NODE = "D:\\Tools\\NodeJS\\node-v22.23.5-win-x64\\node.exe";
const NODemon_ENTRY = path.join(PROJECT_ROOT, "node_modules", "nodemon", "bin", "nodemon.js");
const LOCAL_ORIGIN = "http://127.0.0.1:5501";
const PRODUCTION_ORIGIN = "https://chai-huah-auto-service.vercel.app";
const AGENT_HEALTH_URL = "http://127.0.0.1:4318/health";
const DEVELOPMENT_FLAG = "FYP_LOCAL_BACKUP_DEVELOPMENT_MODE";
const ALLOWED_ORIGINS = "FYP_LOCAL_BACKUP_ALLOWED_ORIGINS";
const RUNTIME_DIRECTORY = path.join(PROJECT_ROOT, ".dev-runtime");
const INSTANCE_LOCK = path.join(RUNTIME_DIRECTORY, "npm-start.lock");
const BACKUP_LOCK = path.join(PROJECT_ROOT, "backups", "backup-execution.lock");

function isProductionEnvironment(environment) {
  return String(environment.NODE_ENV || "").toLowerCase() === "production" ||
    Boolean(environment.VERCEL) || Boolean(environment.VERCEL_ENV);
}

function resolveNodeExecutable({ environment = process.env, existsSync = fs.existsSync, execPath = process.execPath,
  version = process.version } = {}) {
  if (existsSync(PORTABLE_NODE)) return PORTABLE_NODE;
  if (Number(String(version).replace(/^v/, "").split(".")[0]) === 22) return execPath;
  throw new Error("Node.js 22 was not found. Use the configured portable Node.js 22 runtime before running npm start.");
}

function buildDevelopmentEnvironment(environment = process.env) {
  return {
    ...environment,
    NODE_ENV: "development",
    PORT: "3000",
    [DEVELOPMENT_FLAG]: "true",
    [ALLOWED_ORIGINS]: `${LOCAL_ORIGIN},${PRODUCTION_ORIGIN}`
  };
}

// True when a Local Backup Agent (e.g. the logon task) already answers on 127.0.0.1:4318.
async function isAgentHealthy({ fetchImpl = fetch, timeoutMs = 1500 } = {}) {
  try {
    const response = await fetchImpl(AGENT_HEALTH_URL, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) return false;
    const body = await response.json();
    return body && body.status === "online";
  } catch { return false; }
}

function buildNodemonArgs(target, projectRoot = PROJECT_ROOT) {
  const common = [
    "--quiet",
    "--delay", "500ms",
    "--signal", "SIGTERM",
    "--ignore", "backups/**",
    "--ignore", ".dev-runtime/**",
    "--ignore", "**/*.archive.gz",
    "--ignore", "**/*.jsonl",
    "--ignore", "**/*.lock",
    "--ignore", "**/*.manifest.json"
  ];
  if (target === "backend") {
    return ["--watch", "server.js", "--watch", "scripts/privileged-access.js", "--watch", "scripts/backup-agent-pairing.js",
      "--watch", "scripts/dev-readiness.js", "--watch", "scripts/maintenance-control.js", "--watch", "scripts/maintenance-runtime.js",
      "--watch", "scripts/scoped-local-credentials.js", "--watch", "scripts/runtime-schema.js",
      ...common, "server.js"];
  }
  if (target === "agent") {
    return ["--watch", "scripts/local-backup-agent.js", "--watch", "scripts/backup-lib.js", "--watch", "scripts/scoped-local-credentials.js", ...common,
      "scripts/local-backup-agent.js"];
  }
  throw new Error("Unknown development service.");
}

function acquireInstanceLock({ filename = INSTANCE_LOCK, ...options } = {}) {
  return acquireStartupLock({ filename, ...options });
}

function checkPortAvailable(port, { host = "127.0.0.1", createServer = () => net.createServer() } = {}) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", (error) => {
      if (error && (error.code === "EADDRINUSE" || error.code === "EACCES")) {
        reject(new Error(`Port ${port} on ${host} is unavailable. Inspect the existing listener; npm start will not stop unrelated processes.`));
      } else reject(new Error(`Could not check development port ${port}.`));
    });
    server.listen(port, host, () => server.close((error) => error ? reject(error) : resolve(true)));
  });
}

function prefixOutput(stream, label, destination) {
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  lines.on("line", (line) => destination.write(`[${label}] ${line}\n`));
  return lines;
}

function createDevelopmentSupervisor(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT);
  const environment = options.environment || process.env;
  const scoped = options.scoped === true || scopedLocalEnabled(environment);
  const spawnProcess = options.spawnProcess || spawn;
  const nodeExecutable = options.nodeExecutable || resolveNodeExecutable({ environment,
    existsSync: options.existsSync, execPath: options.execPath, version: options.version });
  const fsModule = options.fsModule || fs;
  const lockFilename = options.lockPath || path.join(projectRoot, ".dev-runtime", "npm-start.lock");
  const portCheck = options.checkPort || checkPortAvailable;
  const agentHealthCheck = options.checkAgentHealth || isAgentHealthy;
  const output = options.output || process;
  const children = [];
  const completedChildren = new Set();
  let lock = null;
  let stopping = false;
  let settled = false;
  let exitCode = 0;
  let resolveCompletion;
  const completion = new Promise((resolve) => { resolveCompletion = resolve; });

  function finish() {
    if (settled) return;
    settled = true;
    if (lock) lock.release();
    resolveCompletion(exitCode);
  }

  function stopOwnedChildren(signal = "SIGINT", code = 0) {
    if (!stopping) {
      stopping = true;
      exitCode = code;
    }
    for (const child of children) {
      if (!completedChildren.has(child) && child.exitCode === null && !child.killed) {
        try { child.kill(signal); } catch { /* Never force-kill a child or any unrelated process. */ }
      }
    }
    if (children.every((child) => completedChildren.has(child))) finish();
    return completion.then(() => exitCode);
  }

  function startChild(name, entryArgs, childEnvironment) {
    let child;
    try {
      child = spawnProcess(nodeExecutable, [NODemon_ENTRY, ...entryArgs], {
        cwd: projectRoot,
        env: childEnvironment,
        stdio: ["inherit", "pipe", "pipe"],
        windowsHide: true
      });
    } catch (error) {
      throw new Error(`${name} development process could not be started (${error.code || "spawn error"}).`);
    }
    children.push(child);
    if (child.stdout) prefixOutput(child.stdout, name, output.stdout || output);
    if (child.stderr) prefixOutput(child.stderr, name, output.stderr || output);
    child.once("error", (error) => {
      if (!stopping) void stopOwnedChildren("SIGINT", 1);
    });
    child.once("exit", (code, signal) => {
      completedChildren.add(child);
      if (!stopping) {
        exitCode = 1;
        if (signal) output.stderr?.write?.(`[dev] ${name} watcher exited on ${signal}; stopping the other owned service.\n`);
        else if (code !== 0) output.stderr?.write?.(`[dev] ${name} watcher exited with code ${code}; stopping the other owned service.\n`);
        void stopOwnedChildren("SIGINT", exitCode);
      }
      if (stopping && children.every((item) => completedChildren.has(item))) finish();
    });
    child.once("close", () => {
      completedChildren.add(child);
      if (stopping && children.every((item) => completedChildren.has(item))) finish();
    });
    return child;
  }

  async function start() {
    if (isProductionEnvironment(environment)) {
      throw new Error("The unified local development launcher is disabled in production or hosted environments.");
    }
    if (!fsModule.existsSync(NODemon_ENTRY)) throw new Error("Nodemon is unavailable. Run npm install before npm start.");
    const running = { completion, stop: stopOwnedChildren, children, get lockRunId() { return lock?.runId; } };
    if (stopping) return running;
    lock = acquireInstanceLock({ filename: lockFilename, pid: options.pid || process.pid, fsModule });
    try {
      await portCheck(3000);
      if (stopping) return running;
      const reuseAgent = await agentHealthCheck();
      if (stopping) return running;
      if (!reuseAgent) await portCheck(4318);
      if (stopping) return running;
      const childEnvironment = buildDevelopmentEnvironment(environment);
      childEnvironment.PATH = `${path.dirname(nodeExecutable)}${path.delimiter}${environment.PATH || ""}`;
      let backendEnvironment = childEnvironment;
      let agentEnvironment = childEnvironment;
      if (scoped) {
        const uri = await loadScopedMongoUri(SCOPED_RUNTIME_USER, { environment, readCredential: options.readCredential });
        if (stopping) return running;
        backendEnvironment = { ...buildScopedEnvironment(childEnvironment), MONGODB_URI: uri };
        agentEnvironment = buildScopedEnvironment(childEnvironment, { agent: true });
      }
      if (reuseAgent) {
        output.stdout?.write?.("[dev] Using the already running Local Backup Agent\n");
        output.stdout?.write?.("[dev] Starting Main Backend (3000).\n");
        startChild("backend", buildNodemonArgs("backend", projectRoot), backendEnvironment);
      } else {
        output.stdout?.write?.("[dev] Starting Main Backend (3000) and Local Backup Agent (127.0.0.1:4318).\n");
        startChild("backend", buildNodemonArgs("backend", projectRoot), backendEnvironment);
        startChild("agent", buildNodemonArgs("agent", projectRoot), agentEnvironment);
      }
    } catch (error) {
      if (stopping && children.length === 0) return running;
      if (children.length) await stopOwnedChildren("SIGINT", 1);
      else if (lock) lock.release();
      throw error;
    }
    return running;
  }

  return { start, stop: stopOwnedChildren, get completion() { return completion; }, get children() { return children; } };
}

function startProductionBackend(options = {}) {
  const projectRoot = path.resolve(options.projectRoot || PROJECT_ROOT);
  const spawnProcess = options.spawnProcess || spawn;
  const executable = options.execPath || process.execPath;
  const environment = { ...(options.environment || process.env) };
  delete environment[DEVELOPMENT_FLAG];
  environment.NODE_ENV = "production";
  return spawnProcess(executable, [path.join(projectRoot, "server.js")], {
    cwd: projectRoot,
    env: environment,
    stdio: "inherit",
    windowsHide: true
  });
}

async function main(args = process.argv.slice(2)) {
  if (isProductionEnvironment(process.env)) {
    if (args.length) {
      console.error("The scoped local launcher cannot run in production or hosted environments.");
      process.exitCode = 1;
      return;
    }
    const server = startProductionBackend();
    server.once("error", (error) => {
      console.error(`Production backend could not start (${error.code || "spawn error"}).`);
      process.exitCode = 1;
    });
    server.once("exit", (code) => { process.exitCode = code === 0 ? 0 : 1; });
    const stop = (signal) => { if (!server.killed && server.exitCode === null) server.kill(signal); };
    process.once("SIGINT", () => stop("SIGINT"));
    process.once("SIGTERM", () => stop("SIGTERM"));
    return;
  }
  let stopOnInterrupt;
  let stopOnTermination;
  try {
    const supervisor = createDevelopmentSupervisor({ scoped: requestedLocalScope(args) });
    stopOnInterrupt = () => { void supervisor.stop("SIGINT"); };
    stopOnTermination = () => { void supervisor.stop("SIGTERM"); };
    process.once("SIGINT", stopOnInterrupt);
    process.once("SIGTERM", stopOnTermination);
    const running = await supervisor.start();
    const code = await running.completion;
    process.exitCode = code;
  } catch (error) {
    console.error(`Local development startup failed: ${error.message}`);
    process.exitCode = 1;
  } finally {
    if (stopOnInterrupt) process.removeListener("SIGINT", stopOnInterrupt);
    if (stopOnTermination) process.removeListener("SIGTERM", stopOnTermination);
  }
}

if (require.main === module) void main();

module.exports = {
  PORTABLE_NODE, NODemon_ENTRY, LOCAL_ORIGIN, PRODUCTION_ORIGIN, DEVELOPMENT_FLAG, ALLOWED_ORIGINS, isAgentHealthy,
  isProductionEnvironment, resolveNodeExecutable, buildDevelopmentEnvironment, buildNodemonArgs,
  acquireInstanceLock, checkPortAvailable, createDevelopmentSupervisor, startProductionBackend
};

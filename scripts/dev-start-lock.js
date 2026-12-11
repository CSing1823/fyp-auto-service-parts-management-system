"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { execFileSync } = require("node:child_process");

const MAX_LOCK_BYTES = 2048;

function probeWindowsProcess(pid) {
  const powershell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const result = execFileSync(powershell, ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", [
    "$ErrorActionPreference = 'Stop'",
    `try { $owner = [Diagnostics.Process]::GetProcessById(${pid}) } catch [ArgumentException] { 'null'; return }`,
    "$name = $owner.ProcessName",
    "$created = $null",
    "try {",
    "  $startTime = $owner.StartTime",
    "  if ($null -ne $startTime) { $created = $startTime.ToUniversalTime().Ticks.ToString() }",
    "} catch [System.ComponentModel.Win32Exception] {}",
    "@{ name = $name; created = $created } | ConvertTo-Json -Compress"
  ].join("\n")], { encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  const owner = JSON.parse(result);
  if (owner === null) return null;
  if ((owner.created !== null && !/^\d+$/.test(owner.created)) || typeof owner.name !== "string" || !owner.name) {
    throw new Error("Windows returned incomplete process identity.");
  }
  const image = `${owner.name.toLowerCase()}.exe`;
  return owner.created === null ? { image, instance: null, platform: "win32" } :
    { image, instance: `win32:${owner.created}` };
}

function probeLinuxProcess(pid) {
  let processStat;
  try {
    processStat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") {
      // A restricted /proc can hide a live process. Verify absence independently.
      try { process.kill(pid, 0); } catch (probeError) {
        if (probeError.code === "ESRCH") return null;
        throw probeError;
      }
    }
    throw error;
  }
  const closingParen = processStat.lastIndexOf(")");
  const image = processStat.slice(processStat.indexOf("(") + 1, closingParen);
  const startTicks = processStat.slice(closingParen + 2).split(" ")[19];
  const bootId = fs.readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  if (!image || !/^\d+$/.test(startTicks) || !/^[\da-f-]{36}$/i.test(bootId)) {
    throw new Error("Linux returned incomplete process identity.");
  }
  return { image, instance: `linux:${bootId}:${startTicks}` };
}

function probeProcess(pid) {
  if (process.platform === "win32") return probeWindowsProcess(pid);
  if (process.platform === "linux") return probeLinuxProcess(pid);
  throw new Error(`Process identity inspection is unavailable on ${process.platform}.`);
}

function validPid(pid) {
  return Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff;
}

function validIdentity(owner) {
  return owner && typeof owner.image === "string" && owner.image.length > 0 &&
    typeof owner.instance === "string" &&
    /^(?:win32:\d{18}|linux:[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}:\d+)$/.test(owner.instance);
}

function inspectProcess(pid, inspect) {
  try {
    const owner = inspect(pid);
    if (owner === null || validIdentity(owner) ||
        (owner && owner.instance === null && owner.platform === "win32" &&
          typeof owner.image === "string" && owner.image.length > 0)) return owner;
  } catch (error) {
    throw new Error(`Cannot verify the npm start lock owner (PID ${pid}).`, { cause: error });
  }
  throw new Error(`Cannot verify the npm start lock owner (PID ${pid}).`);
}

function readSnapshot(filename, fsModule) {
  const initial = fsModule.lstatSync(filename, { bigint: true });
  if (!initial.isFile() || initial.isSymbolicLink() || initial.size > BigInt(MAX_LOCK_BYTES)) {
    throw new Error(`The npm start lock is not a safe regular file at ${filename}.`);
  }
  const fd = fsModule.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const stat = fsModule.fstatSync(fd, { bigint: true });
    if (!stat.isFile() || !sameFile(initial, stat)) throw new Error("The npm start lock changed while opening it.");
    const buffer = Buffer.alloc(MAX_LOCK_BYTES + 1);
    const size = fsModule.readSync(fd, buffer, 0, buffer.length, 0);
    if (size > MAX_LOCK_BYTES || BigInt(size) !== stat.size) throw new Error("The npm start lock changed while reading it.");
    return { stat, bytes: buffer.subarray(0, size) };
  } finally {
    fsModule.closeSync(fd);
  }
}

function sameFile(first, second) {
  return first.dev === second.dev && first.ino === second.ino;
}

function sameSnapshot(first, second) {
  return sameFile(first.stat, second.stat) && first.bytes.equals(second.bytes);
}

function parseRecord(snapshot, filename) {
  let record;
  try { record = JSON.parse(snapshot.bytes.toString("utf8")); } catch { /* Invalid metadata is uncertain. */ }
  if (record && validPid(record.pid) && typeof record.runId === "string" &&
      /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(record.runId) &&
      typeof record.startedAt === "string" && Number.isFinite(Date.parse(record.startedAt)) &&
      new Date(record.startedAt).toISOString() === record.startedAt &&
      (record.version === undefined ? record.owner === undefined : record.version === 2 && validIdentity(record.owner))) {
    return record;
  }
  throw new Error(`Cannot verify malformed npm start lock metadata at ${filename}; inspect it manually before retrying.`);
}

function withLockTransaction(filename, fsModule, operation) {
  const guard = `${filename}.sqlite`;
  try {
    if (!fsModule.lstatSync(guard).isFile()) throw new Error(`Unsafe npm start transaction guard at ${guard}.`);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  let DatabaseSync;
  try {
    ({ DatabaseSync } = require("node:sqlite"));
  } catch (error) {
    throw new Error("Run npm start with the configured Node.js 22 runtime that includes node:sqlite.", { cause: error });
  }
  const database = new DatabaseSync(guard);
  try {
    // SQLite supplies a cross-process writer lock that the OS releases on exit.
    // A transaction guards filesystem updates even though this DB stores no rows.
    database.exec("PRAGMA busy_timeout=10000; BEGIN IMMEDIATE;");
    const result = operation();
    database.exec("COMMIT");
    return result;
  } finally {
    database.close();
  }
}

function retireStaleLock(filename, existing, fsModule) {
  const archive = `${filename}.stale-${randomUUID()}`;
  if (!sameSnapshot(existing, readSnapshot(filename, fsModule))) {
    throw new Error(`The npm start lock changed during stale-lock inspection at ${filename}; retry startup.`);
  }
  // Hard links fail if the destination exists, so an archive is never overwritten.
  fsModule.linkSync(filename, archive);
  if (!sameSnapshot(existing, readSnapshot(archive, fsModule)) ||
      !sameSnapshot(existing, readSnapshot(filename, fsModule))) {
    throw new Error(`The npm start lock changed during stale-lock archival at ${filename}; retry startup.`);
  }
  fsModule.unlinkSync(filename);
}

function publishLock(filename, record, fsModule) {
  const staged = `${filename}.pending-${record.runId}`;
  const descriptor = fsModule.openSync(staged, "wx", 0o600);
  try {
    try {
      fsModule.writeFileSync(descriptor, `${JSON.stringify(record)}\n`, "utf8");
      fsModule.fsyncSync(descriptor);
    } finally {
      fsModule.closeSync(descriptor);
    }
    const snapshot = readSnapshot(staged, fsModule);
    // Publish the complete file without replacing an existing canonical lock.
    fsModule.linkSync(staged, filename);
    return snapshot;
  } finally {
    fsModule.unlinkSync(staged);
  }
}

function acquireInstanceLock({ filename, pid = process.pid, fsModule = fs, inspect = probeProcess }) {
  if (!validPid(pid)) throw new Error("Invalid npm start supervisor PID.");
  fsModule.mkdirSync(path.dirname(filename), { recursive: true });
  const runId = randomUUID();
  const acquired = withLockTransaction(filename, fsModule, () => {
    let existing;
    try { existing = readSnapshot(filename, fsModule); } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (existing) {
      const record = parseRecord(existing, filename);
      const owner = inspectProcess(record.pid, inspect);
      const windowsServiceHost = owner?.image === "svchost.exe" &&
        (owner.platform === "win32" || owner.instance?.startsWith("win32:"));
      if (owner && record.version === 2) {
        const differentWindowsImage = owner.platform === "win32" && record.owner.instance.startsWith("win32:") &&
          owner.image !== record.owner.image;
        if ((!owner.instance && !differentWindowsImage) ||
            (owner.instance && owner.instance.split(":")[0] !== record.owner.instance.split(":")[0]) ||
            (owner.instance === record.owner.instance && owner.image !== record.owner.image)) {
          throw new Error(`Cannot verify changed npm start process identity (PID ${record.pid}); lock: ${filename}.`);
        }
        if (owner.instance === record.owner.instance) {
          throw new Error(`npm start is already running (PID ${record.pid}); lock: ${filename}.`);
        }
      }
      // Legacy files lack a process creation marker. Recover only when the PID
      // is absent or positively identifies the unrelated Windows Service Host.
      if (owner && record.version === undefined && !windowsServiceHost) {
        throw new Error(`Cannot verify live legacy npm start lock owner (PID ${record.pid}); lock: ${filename}.`);
      }
    }
    const owner = inspectProcess(pid, inspect);
    if (!validIdentity(owner)) throw new Error(`Cannot verify npm start supervisor identity (PID ${pid}).`);
    if (existing) retireStaleLock(filename, existing, fsModule);
    return publishLock(filename, { version: 2, pid, runId, startedAt: new Date().toISOString(), owner }, fsModule);
  });

  let released = false;
  return {
    runId,
    release() {
      if (released) return false;
      try {
        const removed = withLockTransaction(filename, fsModule, () => {
          if (!sameSnapshot(acquired, readSnapshot(filename, fsModule))) return false;
          fsModule.unlinkSync(filename);
          return true;
        });
        released = true;
        return removed;
      } catch { return false; }
    }
  };
}

module.exports = { acquireInstanceLock };

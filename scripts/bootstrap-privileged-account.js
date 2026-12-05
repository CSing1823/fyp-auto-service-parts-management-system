"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const mongoose = require("mongoose");
const { maintenanceEnabled, createMaintenanceRuntime } = require("./maintenance-runtime");

const PROJECT_ROOT = path.resolve(__dirname, "..");
const COLLECTION_NAME = "privilegedStaffAccounts";
const MIN_PASSWORD_LENGTH = 12;

function loadEnvFile(filePath = path.join(PROJECT_ROOT, ".env")) {
  if (!fs.existsSync(filePath)) return;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const entry = line.trim();
    if (!entry || entry.startsWith("#")) continue;
    const separator = entry.indexOf("=");
    if (separator < 1) continue;
    const key = entry.slice(0, separator).trim();
    let value = entry.slice(separator + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

function hashPrivilegedPassword(password, salt = crypto.randomBytes(16).toString("hex")) {
  const digest = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${digest}`;
}

function readMaskedSecret(prompt, input = process.stdin, output = process.stdout) {
  if (!input.isTTY || typeof input.setRawMode !== "function") {
    return Promise.reject(new Error("A local interactive terminal is required for secure password entry."));
  }
  output.write(prompt);
  input.setRawMode(true);
  input.resume();
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (error) => {
      input.off("data", onData);
      input.setRawMode(false);
      output.write("\r\n");
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk) => {
      const text = chunk.toString("utf8");
      for (const character of text) {
        if (character === "\u0003") return finish(new Error("Password entry cancelled."));
        if (character === "\r" || character === "\n") return finish();
        if (character === "\u0008" || character === "\u007f") {
          value = value.slice(0, -1);
          continue;
        }
        if (character >= " " && character !== "\u007f" && value.length < 1024) value += character;
      }
    };
    input.on("data", onData);
  });
}

async function provision({ uri, email, password, collection, now = new Date() }) {
  if (typeof uri !== "string" || !uri || typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { ok: false, reason: "configuration" };
  }
  if (typeof password !== "string" || password.length < MIN_PASSWORD_LENGTH || password.length > 1024) {
    return { ok: false, reason: "password_policy" };
  }
  if (await collection.countDocuments({}) !== 0) return { ok: false, reason: "already_initialized" };
  await collection.createIndex({ email: 1 }, { unique: true, name: "privileged_account_email_unique" });
  const account = {
    email: email.trim().toLowerCase(),
    name: "Privileged Staff",
    passwordHash: hashPrivilegedPassword(password),
    credentialVersion: 1,
    isActive: true,
    createdAt: now
  };
  try {
    await collection.insertOne(account);
  } catch {
    return { ok: false, reason: "already_initialized" };
  }
  return { ok: true };
}

async function main() {
  loadEnvFile();
  const uri = process.env.MONGODB_URI;
  const email = String(process.env.FYP_PRIVILEGED_STAFF_EMAIL || "").trim().toLowerCase();
  if (!uri || !email) throw new Error("MONGODB_URI and FYP_PRIVILEGED_STAFF_EMAIL must be configured.");
  if (!process.stdin.isTTY || typeof process.stdin.setRawMode !== "function") {
    throw new Error("Run this bootstrap from an interactive local terminal; redirected input is not accepted.");
  }
  let first = "";
  let second = "";
  try {
    first = await readMaskedSecret("Enter the approved initial privileged password (input hidden): ");
    second = await readMaskedSecret("Confirm the initial privileged password (input hidden): ");
    if (first !== second) throw new Error("The password entries do not match.");
    const maintenance = createMaintenanceRuntime(mongoose.connection, maintenanceEnabled());
    await mongoose.connect(uri, { serverSelectionTimeoutMS: 10000 });
    if (mongoose.connection.name !== "fyp_db") throw new Error("The configured database is not the expected application database.");
    const result = await maintenance.runOpen(() => {
      const accounts = maintenance.collection(COLLECTION_NAME);
      const indexes = maintenance.indexCollection(COLLECTION_NAME);
      const collection = {
        countDocuments: (...args) => accounts.countDocuments(...args),
        createIndex: indexes.createIndex,
        insertOne: (...args) => accounts.insertOne(...args)
      };
      return provision({ uri, email, password: first, collection });
    });
    if (!result.ok) throw new Error(result.reason === "already_initialized"
      ? "A privileged account already exists; this one-time bootstrap will not overwrite it."
      : "Privileged account bootstrap validation failed.");
    process.stdout.write("Privileged account initialized. The initial password was not displayed or stored in source.\r\n");
  } finally {
    first = "";
    second = "";
  }
}

if (require.main === module) {
  main()
    .catch(() => {
      process.stderr.write("Privileged account bootstrap failed. Check configuration and account state without sharing secrets.\r\n");
      process.exitCode = 1;
    })
    .finally(async () => {
      if (mongoose.connection.readyState !== 0) await mongoose.disconnect().catch(() => {});
    });
}

module.exports = { COLLECTION_NAME, MIN_PASSWORD_LENGTH, hashPrivilegedPassword, readMaskedSecret, provision };

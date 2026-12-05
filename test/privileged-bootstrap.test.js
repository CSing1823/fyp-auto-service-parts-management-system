"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { hashPrivilegedPassword, provision, COLLECTION_NAME, MIN_PASSWORD_LENGTH } = require("../scripts/bootstrap-privileged-account");

function mockCollection(records = []) {
  return {
    records,
    async countDocuments() { return this.records.length; },
    async createIndex(keys, options) { this.index = { keys, options }; return options.name; },
    async insertOne(document) {
      if (this.records.some((row) => row.email === document.email)) throw new Error("duplicate");
      this.records.push({ _id: "synthetic-privileged-id", ...document });
      return { insertedId: "synthetic-privileged-id" };
    }
  };
}

test("one-time bootstrap stores only an existing-format scrypt hash and creates one separate privileged account", async () => {
  const collection = mockCollection();
  const password = "synthetic-initial-password";
  const result = await provision({ uri: "mongodb://synthetic.invalid/fyp_db", email: "admin@example.test", password, collection, now: new Date("2026-12-03T00:00:00Z") });
  assert.equal(result.ok, true);
  assert.equal(collection.records.length, 1);
  const account = collection.records[0];
  assert.equal(account.email, "admin@example.test");
  assert.equal(account.isActive, true);
  assert.equal(account.credentialVersion, 1);
  assert.match(account.passwordHash, /^scrypt:[a-f0-9]{32}:[a-f0-9]{128}$/);
  assert.notEqual(account.passwordHash, password);
  const [, salt, hash] = account.passwordHash.split(":");
  assert.equal(crypto.scryptSync(password, salt, 64).toString("hex"), hash);
  assert.deepEqual(collection.index, { keys: { email: 1 }, options: { unique: true, name: "privileged_account_email_unique" } });
  assert.equal(COLLECTION_NAME, "privilegedStaffAccounts");
  assert.ok(password.length >= MIN_PASSWORD_LENGTH);
});

test("one-time bootstrap refuses to overwrite any existing privileged identity", async () => {
  const collection = mockCollection([{ _id: "preserve", email: "admin@example.test", passwordHash: "unchanged" }]);
  const result = await provision({ uri: "mongodb://synthetic.invalid/fyp_db", email: "admin@example.test", password: "synthetic-initial-password", collection });
  assert.deepEqual(result, { ok: false, reason: "already_initialized" });
  assert.equal(collection.records[0].passwordHash, "unchanged");
  assert.equal(collection.records.length, 1);
});

test("bootstrap rejects short passwords and invalid configuration without writing", async () => {
  const collection = mockCollection();
  const short = await provision({ uri: "mongodb://synthetic.invalid/fyp_db", email: "admin@example.test", password: "short", collection });
  const invalid = await provision({ uri: "", email: "bad", password: "synthetic-initial-password", collection });
  assert.deepEqual(short, { ok: false, reason: "password_policy" });
  assert.deepEqual(invalid, { ok: false, reason: "configuration" });
  assert.equal(collection.records.length, 0);
});

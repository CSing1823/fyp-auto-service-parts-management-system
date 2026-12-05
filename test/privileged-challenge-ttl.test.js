"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS,
  ensureChallengeRetentionIndex
} = require("../scripts/privileged-challenge-ttl");

function fakeCollection(indexes = []) {
  const calls = { create: [], list: 0 };
  return {
    calls,
    listIndexes() {
      calls.list += 1;
      return { async toArray() { return indexes.map((index) => ({ ...index, key: { ...index.key } })); } };
    },
    async createIndex(key, options) {
      calls.create.push({ key, options });
      return options.name;
    }
  };
}

test("existing zero-second challenge TTL index is extended through collMod only", async () => {
  const commands = [];
  const collection = fakeCollection([
    { name: "_id_", key: { _id: 1 } },
    { name: "privileged_challenges_expiry", key: { expiresAt: 1 }, expireAfterSeconds: 0 },
    { name: "privileged_sessions_expiry", key: { expiresAt: 1, sessionId: 1 }, expireAfterSeconds: 0 }
  ]);
  const result = await ensureChallengeRetentionIndex({
    database: { async command(command) { commands.push(command); } },
    collection,
    collectionName: "privilegedAccessChallenges",
    indexName: "privileged_challenges_expiry"
  });
  assert.equal(result, "updated");
  assert.deepEqual(commands, [{
    collMod: "privilegedAccessChallenges",
    index: { name: "privileged_challenges_expiry", expireAfterSeconds: 180 }
  }]);
  assert.deepEqual(collection.calls.create, []);
  assert.equal(CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS, 180);
});

test("missing challenge TTL index is created with 180-second retention", async () => {
  const commands = [];
  const collection = fakeCollection([{ name: "_id_", key: { _id: 1 } }]);
  const result = await ensureChallengeRetentionIndex({
    database: { async command(command) { commands.push(command); } },
    collection,
    collectionName: "privilegedPasswordResetChallenges",
    indexName: "privileged_password_reset_expiry"
  });
  assert.equal(result, "created");
  assert.deepEqual(collection.calls.create, [{
    key: { expiresAt: 1 },
    options: { expireAfterSeconds: 180, name: "privileged_password_reset_expiry" }
  }]);
  assert.deepEqual(commands, []);
});

test("new challenge collections get their TTL index without requiring a prior collection", async () => {
  const commands = [];
  const collection = fakeCollection();
  collection.listIndexes = () => ({
    async toArray() {
      const error = new Error("namespace not found");
      error.code = 26;
      error.codeName = "NamespaceNotFound";
      throw error;
    }
  });
  const result = await ensureChallengeRetentionIndex({
    database: { async command(command) { commands.push(command); } },
    collection,
    collectionName: "privilegedAccessChallenges",
    indexName: "privileged_challenges_expiry"
  });
  assert.equal(result, "created");
  assert.deepEqual(collection.calls.create, [{
    key: { expiresAt: 1 },
    options: { expireAfterSeconds: 180, name: "privileged_challenges_expiry" }
  }]);
  assert.deepEqual(commands, []);
});

test("longer retention and unrelated TTL indexes are preserved", async () => {
  const commands = [];
  const collection = fakeCollection([
    { name: "privileged_challenges_expiry", key: { expiresAt: 1 }, expireAfterSeconds: 300 },
    { name: "unrelated_expiry", key: { cleanupAt: 1 }, expireAfterSeconds: 0 }
  ]);
  const result = await ensureChallengeRetentionIndex({
    database: { async command(command) { commands.push(command); } },
    collection,
    collectionName: "privilegedAccessChallenges",
    indexName: "privileged_challenges_expiry"
  });
  assert.equal(result, "unchanged");
  assert.deepEqual(commands, []);
  assert.deepEqual(collection.calls.create, []);
});

test("ambiguous expiry indexes fail closed without altering indexes", async () => {
  const commands = [];
  const collection = fakeCollection([
    { name: "expiry_one", key: { expiresAt: 1 }, expireAfterSeconds: 0 },
    { name: "expiry_two", key: { expiresAt: 1 }, expireAfterSeconds: 30 }
  ]);
  await assert.rejects(ensureChallengeRetentionIndex({
    database: { async command(command) { commands.push(command); } },
    collection,
    collectionName: "privilegedAccessChallenges",
    indexName: "privileged_challenges_expiry"
  }), /Multiple expiry indexes/);
  assert.deepEqual(commands, []);
  assert.deepEqual(collection.calls.create, []);
});

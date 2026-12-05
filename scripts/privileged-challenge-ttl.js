"use strict";

const CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS = 180;

function sameKeyPattern(actual, expected) {
  if (!actual || typeof actual !== "object") return false;
  const actualEntries = Object.entries(actual);
  const expectedEntries = Object.entries(expected);
  return actualEntries.length === expectedEntries.length && expectedEntries.every(([key, value], index) => {
    const actualEntry = actualEntries[index];
    return actualEntry && actualEntry[0] === key && actualEntry[1] === value;
  });
}

async function ensureChallengeRetentionIndex({ database, collection, collectionName, indexName }) {
  if (!database || typeof database.command !== "function" || !collection ||
      typeof collection.listIndexes !== "function" || typeof collection.createIndex !== "function" ||
      typeof collectionName !== "string" || typeof indexName !== "string") {
    throw new TypeError("A MongoDB database, collection, and index identity are required.");
  }

  const key = { expiresAt: 1 };
  let indexes;
  try {
    indexes = await collection.listIndexes().toArray();
  } catch (error) {
    // listIndexes returns NamespaceNotFound for a challenge collection that
    // has not been created yet. Creating its TTL index also creates the empty
    // collection and is safe; all other errors must fail closed.
    if (error?.code !== 26 && error?.codeName !== "NamespaceNotFound") throw error;
    await collection.createIndex(key, {
      expireAfterSeconds: CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS,
      name: indexName
    });
    return "created";
  }
  const matches = indexes.filter((index) => sameKeyPattern(index.key, key));
  if (matches.length > 1) throw new Error(`Multiple expiry indexes exist on ${collectionName}; manual review is required.`);

  const existing = matches[0];
  if (!existing) {
    await collection.createIndex(key, {
      expireAfterSeconds: CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS,
      name: indexName
    });
    return "created";
  }
  if (typeof existing.name !== "string" || !existing.name) {
    throw new Error(`The expiry index on ${collectionName} has no name; manual review is required.`);
  }

  const currentExpiry = Number(existing.expireAfterSeconds);
  if (Number.isFinite(currentExpiry) && currentExpiry >= CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS) return "unchanged";
  await database.command({
    collMod: collectionName,
    index: { name: existing.name, expireAfterSeconds: CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS }
  });
  return "updated";
}

module.exports = { CHALLENGE_RETENTION_AFTER_EXPIRY_SECONDS, ensureChallengeRetentionIndex };

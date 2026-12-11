"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createPairingTicketService, exactAllowedOrigin, getAllowedFrontendOrigins, isLocalBackupDevelopmentMode } = require("../scripts/backup-agent-pairing");

const ORIGIN = "https://admin.example.test";
const TOKEN = "A".repeat(43);
const LOCAL_ORIGIN = "http://127.0.0.1:5501";
const DEV_MODE = { FYP_LOCAL_BACKUP_DEVELOPMENT_MODE: "true" };

function fakeCollection() {
  const records = [];
  return {
    records,
    async deleteMany(filter) {
      const before = records.length;
      for (let index = records.length - 1; index >= 0; index -= 1) {
        if (records[index].expiresAt <= filter.expiresAt.$lte) records.splice(index, 1);
      }
      return { deletedCount: before - records.length };
    },
    async insertOne(record) { records.push({ ...record }); return { insertedId: records.length }; },
    async updateOne(filter, update) {
      const record = records.find((item) => item.ticketHash === filter.ticketHash && item.origin === filter.origin
        && item.expiresAt > filter.expiresAt.$gt && item.consumedAt === filter.consumedAt);
      if (!record) return { modifiedCount: 0 };
      Object.assign(record, update.$set);
      return { modifiedCount: 1 };
    }
  };
}

test("only an authenticated Admin can request a ticket for an exact HTTPS origin", async () => {
  const collection = fakeCollection();
  const service = createPairingTicketService(collection, { allowedOrigins: [ORIGIN], tokenFactory: () => TOKEN });
  assert.equal(await service.issue({ origin: ORIGIN, staffUser: { role: "Staff" } }), null);
  assert.equal(await service.issue({ origin: "https://attacker.example", staffUser: { role: "Admin" } }), null);
  assert.equal(await service.issue({ origin: `${ORIGIN}/path`, staffUser: { role: "Admin" } }), null);
  assert.equal(collection.records.length, 0);
  const ticket = await service.issue({ origin: ORIGIN, staffUser: { role: "Admin" } });
  assert.equal(ticket.ticket, TOKEN);
  assert.match(ticket.expiresAt.toISOString(), /^\d{4}-/);
  assert.notEqual(collection.records[0].ticketHash, TOKEN);
  assert.equal("ticket" in collection.records[0], false);
});

test("ticket is bound to origin and consumed exactly once", async () => {
  const collection = fakeCollection();
  const service = createPairingTicketService(collection, { allowedOrigins: [ORIGIN], tokenFactory: () => TOKEN });
  await service.issue({ origin: ORIGIN, staffUser: { role: "Admin" } });
  assert.equal(await service.consume({ ticket: TOKEN, origin: "https://other.example" }), false);
  assert.equal(await service.consume({ ticket: TOKEN, origin: ORIGIN }), true);
  assert.equal(await service.consume({ ticket: TOKEN, origin: ORIGIN }), false);
});

test("expired tickets are rejected and removed", async () => {
  const collection = fakeCollection();
  let timestamp = new Date("2026-12-03T04:00:00Z");
  const service = createPairingTicketService(collection, {
    allowedOrigins: [ORIGIN], tokenFactory: () => TOKEN, now: () => new Date(timestamp)
  });
  const issued = await service.issue({ origin: ORIGIN, staffUser: { role: "Admin" } });
  timestamp = new Date(issued.expiresAt.getTime() + 1);
  assert.equal(await service.consume({ ticket: TOKEN, origin: ORIGIN }), false);
  assert.equal(collection.records.length, 0);
});

test("ticket validity is bounded to two minutes", async () => {
  const service = createPairingTicketService(fakeCollection(), { allowedOrigins: [ORIGIN], tokenFactory: () => TOKEN });
  const issued = await service.issue({ origin: ORIGIN, staffUser: { role: "Admin" } });
  assert.equal(issued.expiresAt.getTime() - Date.now() <= 2 * 60 * 1000, true);
});

test("development pairing ticket issuance and redemption require exact local origin and opt-in", async () => {
  const collection = fakeCollection();
  const service = createPairingTicketService(collection, {
    allowedOrigins: [LOCAL_ORIGIN],
    developmentMode: true,
    environment: DEV_MODE,
    tokenFactory: () => TOKEN
  });
  assert.equal(await service.issue({ origin: "http://localhost:5501", staffUser: { role: "Admin" } }), null);
  assert.equal(await service.issue({ origin: "http://127.0.0.1:5502", staffUser: { role: "Admin" } }), null);
  assert.equal(await service.issue({ origin: "http://evil.example:5501", staffUser: { role: "Admin" } }), null);
  const issued = await service.issue({ origin: LOCAL_ORIGIN, staffUser: { role: "Admin" } });
  assert.equal(issued.ticket, TOKEN);
  assert.equal(await service.consume({ ticket: TOKEN, origin: LOCAL_ORIGIN }), true);
  assert.equal(await service.consume({ ticket: TOKEN, origin: LOCAL_ORIGIN }), false);
});

test("production pairing remains HTTPS-only even when development opt-in is present", async () => {
  const productionEnvironment = { ...DEV_MODE, NODE_ENV: "production" };
  assert.equal(isLocalBackupDevelopmentMode(productionEnvironment), false);
  assert.equal(exactAllowedOrigin(LOCAL_ORIGIN, new Set([LOCAL_ORIGIN]), false), false);
  const service = createPairingTicketService(fakeCollection(), {
    allowedOrigins: [LOCAL_ORIGIN],
    developmentMode: true,
    environment: productionEnvironment,
    tokenFactory: () => TOKEN
  });
  assert.equal(await service.issue({ origin: LOCAL_ORIGIN, staffUser: { role: "Admin" } }), null);
  assert.equal(await service.consume({ ticket: TOKEN, origin: LOCAL_ORIGIN }), false);
  for (const environment of [
    { ...DEV_MODE, VERCEL: "1" },
    { ...DEV_MODE, VERCEL_ENV: "production" }
  ]) assert.equal(isLocalBackupDevelopmentMode(environment), false);
});

test("backend origin allowlist includes only explicit local development origin and HTTPS configured origins", () => {
  const dev = getAllowedFrontendOrigins({
    ...DEV_MODE,
    FRONTEND_ORIGINS: "http://127.0.0.1:5502,http://localhost:5501,http://evil.example:5501,https://extra.example.test"
  }, [ORIGIN]);
  assert.equal(dev.developmentMode, true);
  assert.deepEqual([...dev.origins].sort(), [LOCAL_ORIGIN, ORIGIN, "https://extra.example.test"].sort());

  const prod = getAllowedFrontendOrigins({
    ...DEV_MODE,
    NODE_ENV: "production",
    FRONTEND_ORIGINS: "http://127.0.0.1:5501,http://evil.example:5501,https://extra.example.test"
  }, [ORIGIN]);
  assert.equal(prod.developmentMode, false);
  assert.deepEqual([...prod.origins].sort(), [ORIGIN, "https://extra.example.test"].sort());
  const unsafeDefaults = getAllowedFrontendOrigins({}, [ORIGIN, LOCAL_ORIGIN, "http://evil.example"]);
  assert.deepEqual([...unsafeDefaults.origins], [ORIGIN]);
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { timingSafeEqual } = require("node:crypto");
const { issueViewToken, verifyViewToken } = require("../scripts/production-restore-view-token");

const key = "s".repeat(43);
const operationId = "11111111-1111-4111-8111-111111111111";

test("monitor capability is scoped to the exact lineage and deployment, signed and time limited", () => {
  const scope = { key, operationId, deployment: "disposable", epoch: 7, now: 10000 };
  const token = issueViewToken(scope);
  const claims = verifyViewToken({ ...scope, token });
  assert.deepEqual(claims, { operationId, epoch: 7, expiresAt: 10000 + 4 * 60 * 60 * 1000 });
  assert.equal(verifyViewToken({ ...scope, operationId: "22222222-2222-4222-8222-222222222222", token }), null);
  assert.equal(verifyViewToken({ ...scope, deployment: "other", token }), null);
  assert.equal(verifyViewToken({ ...scope, now: claims.expiresAt, token }), null);
  assert.equal(verifyViewToken({ ...scope, now: 9999, token }), null);
  assert.equal(verifyViewToken({ ...scope, key: "x".repeat(43), token }), null);
  const [body, mac] = token.split(".");
  const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  const tampered = Buffer.from(JSON.stringify({ ...payload, epoch: 8 })).toString("base64url");
  assert.equal(timingSafeEqual(Buffer.from(body), Buffer.from(tampered)), false);
  assert.equal(verifyViewToken({ ...scope, token: `${tampered}.${mac}` }), null);
});

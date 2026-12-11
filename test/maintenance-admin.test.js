"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { generateKeyPairSync, sign } = require("node:crypto");
const { createApprovalVerifier } = require("../scripts/maintenance-admin");

test("maintenance approval binds action, deployment, epoch, revision and digest", () => {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pem = publicKey.export({ type: "spki", format: "pem" });
  const signers = [{ id: "operator", publicKey: pem, actions: ["release"] }];
  const now = 1000000;
  const verifier = createApprovalVerifier({ deployment: "isolated", signers, now: () => now });
  const payload = JSON.stringify({
    actor: "operator", deployment: "isolated", action: "release", operationId: "operation-1",
    epoch: 3, writeRevision: 2, reportDigest: "a".repeat(64), issuedAt: now - 1000, expiresAt: now + 1000
  });
  const context = {
    action: "release", operation: { id: "operation-1", epoch: 3 }, writeRevision: 2, reportDigest: "a".repeat(64),
    authorization: { payload, signature: sign(null, Buffer.from(payload), privateKey).toString("base64") }
  };
  assert.equal(verifier(context), "operator");
  assert.equal(verifier({ ...context, action: "verify" }), null);
  assert.equal(verifier({ ...context, operation: { id: "operation-1", epoch: 4 } }), null);
  assert.equal(verifier({ ...context, writeRevision: 3 }), null);
  assert.equal(verifier({ ...context, reportDigest: "b".repeat(64) }), null);
  assert.equal(verifier({ ...context, authorization: { ...context.authorization, payload: payload + " " } }), null);
  assert.equal(createApprovalVerifier({ deployment: "other", signers, now: () => now })(context), null);
  assert.equal(createApprovalVerifier({ deployment: "isolated", signers, now: () => now + 1000 })(context), null);
  assert.throws(() => createApprovalVerifier({
    deployment: "isolated", signers: [...signers, { id: "verifier", publicKey: pem, actions: ["verify"] }]
  }), /duplicate/);
});

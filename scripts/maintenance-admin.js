"use strict";

const { readFileSync } = require("node:fs");
const { createHash, createPublicKey, verify } = require("node:crypto");
const { MongoClient } = require("mongoose").mongo;
const { maintenanceEnabled } = require("./maintenance-runtime");
const { createMaintenanceControl } = require("./maintenance-control");

const actions = new Set(["drain", "enter", "fail", "recover", "reconcile-permit", "verify", "release"]);
const MAX_APPROVAL_MS = 5 * 60 * 1000;

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function createApprovalVerifier({ deployment, signers, now = Date.now }) {
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(deployment || "") || !Array.isArray(signers) || !signers.length) {
    throw new Error("Maintenance approval configuration is incomplete.");
  }
  const actors = new Map();
  const fingerprints = new Set();
  for (const signer of signers) {
    const key = createPublicKey(signer.publicKey);
    const fingerprint = sha256(key.export({ type: "spki", format: "der" }));
    if (key.asymmetricKeyType !== "ed25519" || fingerprints.has(fingerprint) ||
        !/^[A-Za-z0-9_.-]{1,100}$/.test(signer.id || "") || actors.has(signer.id) ||
        !Array.isArray(signer.actions) || !signer.actions.every((action) => actions.has(action))) {
      throw new Error("Invalid or duplicate maintenance signer.");
    }
    fingerprints.add(fingerprint);
    actors.set(signer.id, { key, actions: new Set(signer.actions) });
  }

  return ({ action, authorization, operation, expectedEpoch, writeRevision, reportDigest, stage, permit, reason }) => {
    const { payload, signature } = authorization;
    if (typeof payload !== "string" || payload.length > 8192 ||
        typeof signature !== "string" || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) return null;
    const intent = JSON.parse(payload);
    const actor = actors.get(intent.actor);
    const currentTime = now();
    if (!actor?.actions.has(action) || intent.action !== action || intent.deployment !== deployment ||
        intent.operationId !== operation?.id || intent.epoch !== (operation?.epoch ?? expectedEpoch) ||
        intent.writeRevision !== writeRevision || intent.reportDigest !== reportDigest ||
        intent.stage !== stage || intent.permitId !== permit?.id || intent.permitEpoch !== permit?.epoch ||
        intent.permitKind !== permit?.kind || intent.reason !== reason ||
        !Number.isSafeInteger(intent.issuedAt) || !Number.isSafeInteger(intent.expiresAt) ||
        intent.issuedAt > currentTime || intent.expiresAt <= currentTime ||
        intent.expiresAt - intent.issuedAt > MAX_APPROVAL_MS) return null;
    return verify(null, Buffer.from(payload), actor.key, Buffer.from(signature, "base64")) ? intent.actor : null;
  };
}

function verifyReport(reportPath, intent) {
  if (!reportPath) throw new Error("An independent verification report is required.");
  const reportBytes = readFileSync(reportPath);
  const report = JSON.parse(reportBytes);
  const checks = ["controlState", "drain", "writerFencing", "operationsReconciled"];
  if (sha256(reportBytes) !== intent.reportDigest || report.result !== "pass" ||
      report.deployment !== intent.deployment || report.operationId !== intent.operationId ||
      report.epoch !== intent.epoch || report.writeRevision !== intent.writeRevision ||
      !checks.every((check) => typeof report.evidence?.[check] === "string" && report.evidence[check].trim())) {
    throw new Error("The verification report is incomplete or does not match the signed approval.");
  }
}

async function main([action, approvalPath, reportPath, ...extra]) {
  const { FYP_MAINTENANCE_ADMIN_URI: uri, FYP_MAINTENANCE_DEPLOYMENT_ID: deployment,
    FYP_MAINTENANCE_SIGNERS_FILE: signersFile } = process.env;
  if (!maintenanceEnabled() || (!actions.has(action) && action !== "status" && action !== "permits") ||
      extra.length || !uri || !deployment || !signersFile ||
      (actions.has(action) && !approvalPath) || (Boolean(reportPath) !== (action === "verify"))) {
    throw new Error("Maintenance administration requires an action and configured operator credentials.");
  }
  const authorize = createApprovalVerifier({ deployment, signers: JSON.parse(readFileSync(signersFile)) });
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  try {
    await client.connect();
    const gate = createMaintenanceControl({ client, authorize });
    if (action === "status") return await gate.status();
    if (action === "permits") return await gate.listActivePermits();
    const authorization = JSON.parse(readFileSync(approvalPath));
    const intent = JSON.parse(authorization.payload);
    const operation = { id: intent.operationId, epoch: intent.epoch };
    const options = { authorization };
    switch (action) {
      case "drain": return await gate.beginDrain({ ...options, expectedEpoch: intent.epoch });
      case "enter": return await gate.enterMaintenance(operation, options);
      case "fail": return await gate.markFailed(operation, { ...options, stage: intent.stage });
      case "recover": return await gate.recover(operation, options);
      case "reconcile-permit":
        return await gate.reconcilePermit(operation, { id: intent.permitId, epoch: intent.permitEpoch, kind: intent.permitKind },
          { ...options, reason: intent.reason });
      case "verify":
        verifyReport(reportPath, intent);
        return await gate.recordVerification(operation, { ...options, writeRevision: intent.writeRevision, reportDigest: intent.reportDigest });
      case "release":
        return await gate.release(operation, { ...options, reportDigest: intent.reportDigest, writeRevision: intent.writeRevision });
    }
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((result) => {
    console.log(JSON.stringify(result ?? { completed: true }, null, 2));
  }).catch((error) => {
    console.error("Maintenance action failed.", error.code || error.name);
    process.exitCode = 1;
  });
}

module.exports = { createApprovalVerifier, verifyReport };

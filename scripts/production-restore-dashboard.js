"use strict";

const { MongoClient } = require("mongoose").mongo;
const { isBackupFilename } = require("./backup-lib");
const { CONTROL_DATABASE, CONTROL_COLLECTIONS, createMaintenanceControl } = require("./maintenance-control");
const { approvedAtlasUri } = require("./production-restore");
const { JOBS, PROOFS } = require("./production-restore-engine");
const { PREVIEWS } = require("./production-restore-handoff");
const { BUSINESS_COLLECTIONS, TEMPORARY_COLLECTIONS, classifyCollection } = require("./production-restore-preflight");
const { isViewKey, verifyViewToken } = require("./production-restore-view-token");

const OPERATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const ACTIONS = new Set(["restore-production", "recover-production"]);
const EVENTS = new Set([
  "DRAIN_STARTED", "MAINTENANCE_ENTERED", "MAINTENANCE_FAILED", "PERMIT_RECONCILED",
  "RECOVERY_ENTERED", "VERIFIED", "RELEASED"
]);
const STAGES = new Set([
  "authorization", "pre-restore-backup", "sms-evidence", "awaiting-verification",
  ...BUSINESS_COLLECTIONS.flatMap((name) => [`delete:${name}`, `insert:${name}`]),
  ...TEMPORARY_COLLECTIONS.map((name) => `invalidate:${name}`)
]);
const READ_LIMITS = Object.freeze({ readConcern: { level: "majority" }, readPreference: "primary", timeoutMS: 5000 });

function parseConfig(env) {
  if (env.FYP_PRODUCTION_DASHBOARD_ENABLED !== "true" || env.FYP_PRODUCTION_RESTORE_ENABLED !== "true" ||
      env.FYP_MAINTENANCE_ENABLED !== "true") return { enabled: false, reason: "disabled" };
  const { FYP_MAINTENANCE_DEPLOYMENT_ID: deployment, FYP_PRODUCTION_ATLAS_HOST: host,
    FYP_PRODUCTION_DASHBOARD_VIEW_KEY: key, FYP_PRODUCTION_DASHBOARD_URI: uri } = env;
  if (!/^[A-Za-z0-9_.-]{1,100}$/.test(deployment || "") || !isViewKey(key)) {
    return { enabled: false, reason: "configuration-required" };
  }
  try { approvedAtlasUri(uri, host); } catch { return { enabled: false, reason: "configuration-required" }; }
  return { enabled: true, deployment, destination: `${host}/fyp_db`, key, uri };
}

function dateString(value) {
  return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;
}

function epochNumber(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function safeFilename(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.-]+$/.test(value) && isBackupFilename(value);
}

function sanitizePreview(record, destination) {
  if (!record || record.destination !== destination || !ACTIONS.has(record.action) || !epochNumber(record.epoch) ||
      !safeFilename(record.archive?.filename) || typeof record.archive?.sha256 !== "string" ||
      !DIGEST.test(record.archive.sha256) || typeof record.planDigest !== "string" || !DIGEST.test(record.planDigest) ||
      !Array.isArray(record.collections) || record.collections.length !== BUSINESS_COLLECTIONS.length ||
      !Array.isArray(record.excluded) || record.excluded.length > 20) return null;
  const collections = [];
  for (const name of BUSINESS_COLLECTIONS) {
    const entry = record.collections.find((item) => item?.name === name);
    if (entry?.action === "replace" && epochNumber(entry.count)) collections.push({ name, action: entry.action, count: entry.count });
    else if (entry?.action === "preserve-absent") collections.push({ name, action: entry.action });
    else if (entry?.action === "preserve-scope" && record.action === "recover-production") collections.push({ name, action: entry.action });
    else return null;
  }
  if (!collections.some(({ action }) => action === "replace")) return null;
  const excluded = [];
  for (const entry of record.excluded) {
    if (typeof entry?.name !== "string" || !["preserve", "temporary", "legacy"].includes(entry.classification) ||
        classifyCollection(entry.name) !== entry.classification) return null;
    excluded.push({ name: entry.name, classification: entry.classification });
  }
  return {
    epoch: record.epoch, destination: "fyp_db", archive: { filename: record.archive.filename, sha256: record.archive.sha256 },
    planDigest: record.planDigest, action: record.action, collections, excluded, publishedAt: dateString(record.publishedAt)
  };
}

function sanitizeJob(record, destination) {
  if (!record || record.destination !== destination || !ACTIONS.has(record.action) || !epochNumber(record.epoch)) return null;
  const stage = STAGES.has(record.stage) ? record.stage : null;
  const smsInScope = Array.isArray(record.targets) && record.targets.some((target) => target?.name === "Vehicles&Services");
  const evidenceComplete = stage === "awaiting-verification" || /^(delete|insert|invalidate):/.test(stage || "");
  const count = record.smsEvidenceCounts?.archive;
  return {
    epoch: record.epoch, stage,
    recovery: record.action === "recover-production", startedAt: dateString(record.startedAt), updatedAt: dateString(record.updatedAt),
    preRestoreBackupVerified: safeFilename(record.pin?.filename) && typeof record.pin?.sha256 === "string" && DIGEST.test(record.pin.sha256),
    smsReview: Array.isArray(record.targets) ? {
      inScope: smsInScope, archivedRecords: smsInScope && evidenceComplete && (count === undefined || epochNumber(count)) ? count ?? 0 : null
    } : null
  };
}

async function readOperation(client, config, { operationId, epoch: issuanceEpoch }) {
  const state = await createMaintenanceControl({ client }).status();
  const control = client.db(CONTROL_DATABASE);
  const audit = control.collection(CONTROL_COLLECTIONS.audit);
  const active = state.operation?.id === operationId && state.epoch >= issuanceEpoch;
  // A later, unrelated open or closed state says nothing about this operation.
  const released = active ? null : await audit.findOne({ operationId, epoch: { $gte: issuanceEpoch, $lt: state.epoch }, event: "RELEASED" }, {
    ...READ_LIMITS, projection: { epoch: 1, reportDigest: 1, writeRevision: 1 }, sort: { epoch: -1 }
  });
  if (!active && !released) return null;
  const epoch = active ? state.epoch : released.epoch;
  const lineage = { operationId, epoch: { $gte: issuanceEpoch, $lte: epoch } };
  const [storedPreview, storedJob, proof, events] = await Promise.all([
    control.collection(PREVIEWS).findOne(lineage, { ...READ_LIMITS, sort: { epoch: -1 }, projection: {
      epoch: 1, destination: 1, "archive.filename": 1, "archive.sha256": 1, planDigest: 1, action: 1,
      "collections.name": 1, "collections.action": 1, "collections.count": 1, "excluded.name": 1, "excluded.classification": 1, publishedAt: 1
    } }),
    control.collection(JOBS).findOne(lineage, { ...READ_LIMITS, sort: { epoch: -1 }, projection: {
      epoch: 1, destination: 1, action: 1, stage: 1, "pin.filename": 1, "pin.sha256": 1, startedAt: 1, updatedAt: 1,
      "targets.name": 1, "smsEvidenceCounts.archive": 1
    } }),
    control.collection(PROOFS).findOne({ _id: `${operationId}:${epoch}` }, {
      ...READ_LIMITS, projection: { passed: 1, reportDigest: 1, writeRevision: 1 }
    }),
    audit.find({ ...lineage, event: { $in: [...EVENTS] } }, { ...READ_LIMITS, projection: { epoch: 1, event: 1, at: 1 } })
      .sort({ epoch: -1, at: -1 }).limit(24).toArray()
  ]);
  const revision = active ? state.operation.writeRevision : released.writeRevision;
  const recordedDigest = active ? state.operation.verification?.digest : released.reportDigest;
  const proofDigest = proof?.passed === true && typeof proof.reportDigest === "string" && DIGEST.test(proof.reportDigest) &&
    proof.writeRevision === revision ? proof.reportDigest : null;
  const acceptedDigest = typeof recordedDigest === "string" && DIGEST.test(recordedDigest) ? recordedDigest : null;
  const reportDigest = !acceptedDigest || acceptedDigest === proofDigest ? proofDigest : null;
  const preview = sanitizePreview(storedPreview, config.destination);
  const job = sanitizeJob(storedJob, config.destination);
  return {
    operationId, epoch, mode: active ? state.mode : "RELEASED", permitCount: active ? state.permitCount : 0,
    failedStage: active && STAGES.has(state.operation.failedStage) ? state.operation.failedStage : null,
    preview, job,
    handoffReady: Boolean(active && state.mode === "MAINTENANCE" && state.permitCount === 0 && preview?.epoch === epoch &&
      storedJob?.epoch !== epoch && (preview.action === "recover-production") === Boolean(state.operation.recoveredBy)),
    verification: reportDigest ? { passed: true, reportDigest, releaseApproved: Boolean(released && acceptedDigest === reportDigest) } : null,
    timeline: events.flatMap(({ event, epoch: eventEpoch, at }) => {
      const date = dateString(at);
      return EVENTS.has(event) && epochNumber(eventEpoch) && date ? [{ event, epoch: eventEpoch, at: date }] : [];
    }).reverse()
  };
}

function createProductionRestoreDashboard({ environment = process.env, allowOrigin, makeClient = (uri) => new MongoClient(uri, {
  maxPoolSize: 4, serverSelectionTimeoutMS: 5000, timeoutMS: 5000
}) } = {}) {
  const config = parseConfig(environment);
  let client;

  function setHeaders(res) {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    res.vary("Authorization");
  }

  return {
    availability(req, res) {
      setHeaders(res);
      return res.json(config.enabled ? { enabled: true } : config);
    },

    async monitor(req, res) {
      setHeaders(res);
      if (!config.enabled) return res.status(404).json({ message: "Production monitoring is unavailable." });
      if (!allowOrigin?.(req)) return res.status(403).json({ message: "Request origin is not allowed." });
      const operationId = req.params.operationId;
      const authorization = req.get("authorization") || "";
      const token = authorization.length <= 4103 ? /^Bearer ([A-Za-z0-9_.-]+)$/.exec(authorization)?.[1] : null;
      let grant;
      if (token && OPERATION_ID.test(operationId)) {
        try { grant = verifyViewToken({ token, operationId, deployment: config.deployment, key: config.key }); } catch { /* Refuse invalid tokens. */ }
      }
      if (!grant || grant.operationId !== operationId || !epochNumber(grant.epoch)) {
        return res.status(401).json({ message: "A valid production monitoring token is required." });
      }
      try {
        client ??= makeClient(config.uri);
        await client.connect();
        const result = await readOperation(client, config, grant);
        if (!result) return res.status(404).json({ message: "The scoped production operation is unavailable." });
        return res.json(result);
      } catch {
        return res.status(503).json({ message: "Production monitoring is temporarily unavailable." });
      }
    }
  };
}

module.exports = { createProductionRestoreDashboard, PREVIEWS };

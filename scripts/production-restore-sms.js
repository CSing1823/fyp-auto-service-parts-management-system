"use strict";

const { createHash } = require("node:crypto");
const { BSON } = require("mongoose").mongo;
const { CONTROL_DATABASE } = require("./maintenance-control");

const HOLDS = "productionSmsHolds";
const EVIDENCE = "productionSmsEvidence";

function hash(value) {
  return createHash("sha256").update(value).digest("hex");
}

function reminderHoldKeys(record) {
  const keys = [`record:${hash(BSON.serialize({ id: record._id }))}`];
  const plate = String(record.vehiclePlateNumber || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  const date = typeof record.serviceDate === "string" ? record.serviceDate : "";
  if (plate && /^\d{4}-\d{2}-\d{2}$/.test(date)) keys.push(`service:${hash(JSON.stringify([plate, date]))}`);
  return keys;
}

function smsEvidence(record) {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key.startsWith("smsReminder") || key === "reminderStatus"));
}

function restoredService(record) {
  const restored = Object.fromEntries(Object.entries(record).filter(([key]) =>
    !key.startsWith("smsReminder") && key !== "reminderStatus" && key !== "productionSmsHold"));
  return { ...restored, reminderStatus: "Manual Review", smsReminderStatus: "Unknown", productionSmsHold: true };
}

async function preserveEvidence(control, { operation, source, record, session }) {
  const keys = reminderHoldKeys(record);
  const evidence = smsEvidence(record);
  await control.collection(EVIDENCE).insertOne({
    _id: `${operation.id}:${operation.epoch}:${source}:${keys[0]}`,
    operationId: operation.id, epoch: operation.epoch, source, keys, evidence
  }, { session });
  for (const key of keys) {
    await control.collection(HOLDS).updateOne({ _id: key }, {
      $setOnInsert: { reason: "production-restore-review", operationId: operation.id, createdAt: new Date() }
    }, { upsert: true, session });
  }
}

async function reminderHeld({ maintenance, connection, record }) {
  if (record.productionSmsHold === true) return true;
  if (!maintenance.enabled) return false;
  const status = await maintenance.status();
  if (!status.smsRecoveryRequired) return false;
  return Boolean(await connection.getClient().db(CONTROL_DATABASE).collection(HOLDS).findOne({
    _id: { $in: reminderHoldKeys(record) }
  }, { projection: { _id: 1 }, readPreference: "primary", readConcern: { level: "majority" }, timeoutMS: 5000 }));
}

module.exports = { HOLDS, EVIDENCE, reminderHoldKeys, smsEvidence, restoredService, preserveEvidence, reminderHeld };

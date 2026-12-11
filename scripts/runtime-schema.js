"use strict";

const { BUSINESS_COLLECTIONS, PRESERVED_COLLECTIONS, TEMPORARY_COLLECTIONS } = require("./production-restore-preflight");

const APPLICATION_INDEXES = [
  ["staffSessions", "staff_sessions_expiry", "expiresAt", { expireAfterSeconds: 0 }],
  ["privilegedAccessChallenges", "privileged_challenges_expiry", "expiresAt", null],
  ["privilegedAccessChallenges", "privileged_challenge_id_unique", "challengeId", { unique: true }],
  ["privilegedAccessSessions", "privileged_sessions_expiry", "expiresAt", { expireAfterSeconds: 0 }],
  ["privilegedAccessSessions", "privileged_session_hash_unique", "sessionHash", { unique: true }],
  ["privilegedAccessOperationTickets", "privileged_operation_tickets_expiry", "expiresAt", { expireAfterSeconds: 0 }],
  ["privilegedAccessOperationTickets", "privileged_operation_ticket_hash_unique", "ticketHash", { unique: true }],
  ["privilegedStaffAccounts", "privileged_account_email_unique", "email", { unique: true }],
  ["privilegedPasswordResetChallenges", "privileged_password_reset_expiry", "expiresAt", null],
  ["privilegedPasswordResetChallenges", "privileged_password_reset_challenge_id_unique", "challengeId", { unique: true }],
  ["privilegedPasswordResetChallenges", "privileged_password_reset_token_unique", "resetTokenHash", { sparse: true, unique: true }]
];

async function requireUsableIndex(database, collection, name, field, options) {
  // Existing challenge TTL indexes may have a legacy name. The explicit
  // migration preserves that name when updating retention.
  const hint = options ? name : { [field]: 1 };
  try {
    const result = await database.command({
      explain: { find: collection, filter: {}, hint, limit: 1 },
      verbosity: "queryPlanner"
    }, { timeoutMS: 5000 });
    const winning = result.queryPlanner?.winningPlan;
    let scan = winning?.queryPlan ?? winning;
    while (scan && scan.stage !== "IXSCAN") scan = scan.inputStage;
    const keys = Object.entries(scan?.keyPattern || {});
    if (keys.length === 1 && keys[0][0] === field && keys[0][1] === 1 &&
        (!options || scan.indexName === name) && scan.isPartial === false &&
        scan.isUnique === Boolean(options?.unique) && scan.isSparse === Boolean(options?.sparse)) return;
  } catch {
    // Driver and server diagnostics may contain configuration details.
  }
  throw Object.assign(new Error("A required runtime collection or index is unavailable."), {
    code: "FYP_RUNTIME_SCHEMA_UNAVAILABLE"
  });
}

async function verifyRuntimeSchema(database, control) {
  if (database.databaseName !== "fyp_db" || control.databaseName !== "fyp_recovery_control") {
    throw new Error("The runtime schema destination is invalid.");
  }
  await Promise.all([
    ...[...BUSINESS_COLLECTIONS, ...PRESERVED_COLLECTIONS, ...TEMPORARY_COLLECTIONS]
      .map((collection) => requireUsableIndex(database, collection, "_id_", "_id", { unique: true })),
    ...APPLICATION_INDEXES.map(([collection, name, field, options]) =>
      requireUsableIndex(database, collection, name, field, options)),
    ...["maintenanceGate", "maintenancePermits", "productionSmsHolds"]
      .map((collection) => requireUsableIndex(control, collection, "_id_", "_id", { unique: true }))
  ]);
}

module.exports = { APPLICATION_INDEXES, verifyRuntimeSchema };

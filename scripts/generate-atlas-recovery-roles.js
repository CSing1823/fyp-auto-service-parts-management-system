"use strict";

const fs = require("node:fs");
const path = require("node:path");

const PLAN_PATH = path.join(__dirname, "..", "production-recovery-atlas-roles.plan.json");
const CLUSTER = "fyp-cluster";
const HOSTNAME = "fyp-cluster.xlmrcgz.mongodb.net";
const USER_ROLE_SETS = {
  fyp_runtime: ["fyp_runtime_app", "fyp_runtime_recovery"],
  fyp_backup_normal: ["fyp_backup_source", "fyp_backup_admission"],
  fyp_backup_pin: ["fyp_backup_source"],
  fyp_maintenance_admin: ["fyp_maintenance_operator"],
  fyp_restore_executor: ["fyp_restore_executor"],
  fyp_restore_verifier: ["fyp_restore_verifier"],
  fyp_restore_publisher: ["fyp_restore_publisher"],
  fyp_restore_monitor: ["fyp_restore_monitor"]
};
const ROLE_NAMES = [...new Set(Object.values(USER_ROLE_SETS).flat())];
const ACTIONS = new Map([
  ["find", "FIND"], ["insert", "INSERT"], ["update", "UPDATE"], ["remove", "REMOVE"],
  ["listCollections", "LIST_COLLECTIONS"], ["listIndexes", "LIST_INDEXES"]
]);
const COLLECTIONS = new Map([
  ["fyp_db", new Set([
    "Customers", "Vehicles&Services", "customerEnquiries", "InventoryUsage", "staffUsers",
    "privilegedStaffAccounts", "staffSessions", "passwordResetOtps", "privilegedAccessChallenges",
    "privilegedPasswordResetChallenges", "privilegedAccessSessions", "privilegedAccessOperationTickets",
    "localBackupPairingTickets"
  ])],
  ["fyp_recovery_control", new Set([
    "maintenanceGate", "maintenancePermits", "maintenanceAudit", "productionRestoreJobs",
    "productionRestoreVerifications", "productionRecoveryChallenges", "productionRecoveryGrants",
    "productionSmsEvidence", "productionSmsHolds", "productionRestorePreviews"
  ])]
]);

class InvalidPlan extends Error {}

function requireValid(condition, message) {
  if (!condition) throw new InvalidPlan(message);
}

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sameMembers(actual, expected) {
  return Array.isArray(actual) && actual.length === expected.length &&
    new Set(actual).size === actual.length && actual.every((item) => expected.includes(item));
}

function buildRole(roleName, definition) {
  requireValid(isObject(definition) && Object.keys(definition).every((key) =>
    ["grants", "note", "inheritedRoles"].includes(key)), "A role contains unsupported fields.");
  requireValid(definition.note === undefined || typeof definition.note === "string", "A role note is invalid.");
  requireValid(definition.inheritedRoles === undefined || sameMembers(definition.inheritedRoles, []),
    "Role inheritance is prohibited in this plan.");
  requireValid(isObject(definition.grants) && Object.keys(definition.grants).length > 0, "A role has no grants.");

  const resourcesByAction = new Map();
  for (const [namespace, actions] of Object.entries(definition.grants)) {
    const [db, collection, ...extra] = namespace.split(".");
    const wildcard = db === "fyp_db" && collection === "*";
    requireValid(!extra.length && (wildcard || COLLECTIONS.get(db)?.has(collection)),
      "A resource is outside the approved database and collection scope.");
    requireValid(Array.isArray(actions) && actions.length > 0 && actions.length === new Set(actions).size,
      "A resource has no actions or contains duplicate actions.");
    for (const action of actions) {
      const apiAction = ACTIONS.get(action);
      requireValid(apiAction, "A role requests an unsupported action.");
      const validScope = action === "listCollections" ? wildcard :
        !wildcard || (roleName === "fyp_backup_source" && ["listIndexes", "find"].includes(action));
      requireValid(validScope, "An action has an invalid database-wide or collection scope.");
      if (!resourcesByAction.has(apiAction)) resourcesByAction.set(apiAction, []);
      resourcesByAction.get(apiAction).push({ db, collection: wildcard ? "" : collection, cluster: false });
    }
  }
  return {
    roleName,
    actions: [...resourcesByAction].map(([action, resources]) => ({ action, resources })),
    inheritedRoles: []
  };
}

function generatePayloads(plan) {
  requireValid(isObject(plan) && sameMembers(Object.keys(plan),
    ["cluster", "hostname", "resourceFormat", "roles", "users"]), "The plan contains missing or unsupported fields.");
  requireValid(plan.cluster === CLUSTER && plan.hostname === HOSTNAME, "The plan does not match the approved Atlas destination.");
  requireValid(typeof plan.resourceFormat === "string" && plan.resourceFormat.trim().length > 0,
    "The plan must describe its resource format.");
  requireValid(isObject(plan.roles) && sameMembers(Object.keys(plan.roles), ROLE_NAMES), "The plan has an unexpected role count or name.");
  requireValid(isObject(plan.users) && sameMembers(Object.keys(plan.users), Object.keys(USER_ROLE_SETS)),
    "The plan has an unexpected user count or name.");

  const roleBodies = ROLE_NAMES.map((roleName) => buildRole(roleName, plan.roles[roleName]));
  const userAssignments = Object.entries(USER_ROLE_SETS).map(([username, expected]) => {
    const assigned = plan.users[username];
    requireValid(sameMembers(assigned, expected), "A user does not have its approved combination of roles.");
    return {
      databaseName: "admin",
      username,
      roles: assigned.map((roleName) => ({ databaseName: "admin", roleName })),
      scopes: [{ name: CLUSTER, type: "CLUSTER" }]
    };
  });
  return { cluster: CLUSTER, hostname: HOSTNAME, roleBodies, userAssignments };
}

function main(args) {
  requireValid(args.length === 0 || (args.length === 1 && ["--dry-run", "--json"].includes(args[0])),
    "Use no arguments, --dry-run, or --json. All three modes generate the same offline JSON.");
  return generatePayloads(JSON.parse(fs.readFileSync(PLAN_PATH, "utf8")));
}

if (require.main === module) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error instanceof InvalidPlan ? error.message : "Could not read the Atlas recovery role plan.");
    process.exitCode = 1;
  }
}

module.exports = { generatePayloads };

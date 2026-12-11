"use strict";

const crypto = require("node:crypto");

const TICKET_TTL_MS = 2 * 60 * 1000;
const DEVELOPMENT_FRONTEND_ORIGIN = "http://127.0.0.1:5501";

function isLocalBackupDevelopmentMode(environment = process.env) {
  const nodeEnvironment = String(environment.NODE_ENV || "").toLowerCase();
  const vercelEnvironment = String(environment.VERCEL_ENV || "").toLowerCase();
  const vercel = String(environment.VERCEL || "").toLowerCase();
  const hostedRuntime = Boolean(vercel) || Boolean(vercelEnvironment);
  return environment.FYP_LOCAL_BACKUP_DEVELOPMENT_MODE === "true" && nodeEnvironment !== "production" && !hostedRuntime;
}

function getAllowedFrontendOrigins(environment = process.env, defaults = []) {
  const developmentMode = isLocalBackupDevelopmentMode(environment);
  const origins = new Set();
  const isAllowedConfiguredValue = (candidate) => {
    try {
      const parsed = new URL(candidate);
      const exactHttpsOrigin = parsed.protocol === "https:" && parsed.origin === candidate;
      const exactDevelopmentOrigin = developmentMode && candidate === DEVELOPMENT_FRONTEND_ORIGIN && parsed.origin === candidate;
      return (exactHttpsOrigin || exactDevelopmentOrigin) && !parsed.username && !parsed.password
        && parsed.pathname === "/" && !parsed.search && !parsed.hash;
    } catch { return false; }
  };
  for (const candidate of defaults) {
    if (typeof candidate === "string" && isAllowedConfiguredValue(candidate)) origins.add(candidate);
  }
  if (developmentMode) origins.add(DEVELOPMENT_FRONTEND_ORIGIN);
  for (const value of String(environment.FRONTEND_ORIGINS || "").split(",")) {
    const candidate = value.trim();
    if (!candidate) continue;
    if (isAllowedConfiguredValue(candidate)) origins.add(candidate);
  }
  return { developmentMode, origins };
}

function hashTicket(ticket) {
  return crypto.createHash("sha256").update(String(ticket)).digest("hex");
}

function exactAllowedOrigin(origin, allowedOrigins, developmentMode = false) {
  if (typeof origin !== "string") return false;
  try {
    const parsed = new URL(origin);
    const exactHttpsOrigin = parsed.protocol === "https:" && parsed.origin === origin;
    const exactDevelopmentOrigin = developmentMode && origin === DEVELOPMENT_FRONTEND_ORIGIN;
    return (exactHttpsOrigin || exactDevelopmentOrigin) && parsed.origin === origin && !parsed.username && !parsed.password
      && parsed.pathname === "/" && !parsed.search && !parsed.hash && allowedOrigins.has(origin);
  } catch { return false; }
}

function exactHttpsOrigin(origin, allowedOrigins) {
  return exactAllowedOrigin(origin, allowedOrigins, false);
}

function createPairingTicketService(collection, options = {}) {
  const allowedOrigins = new Set(options.allowedOrigins || []);
  const developmentMode = options.developmentMode === true && isLocalBackupDevelopmentMode(options.environment || process.env);
  const now = options.now || (() => new Date());
  const tokenFactory = options.tokenFactory || (() => crypto.randomBytes(32).toString("base64url"));

  return {
    async issue({ origin, staffUser }) {
      if (!staffUser || staffUser.role !== "Admin") return null;
      if (!exactAllowedOrigin(origin, allowedOrigins, developmentMode)) return null;
      const createdAt = now();
      const expiresAt = new Date(createdAt.getTime() + TICKET_TTL_MS);
      await collection.deleteMany({ expiresAt: { $lte: createdAt } });
      const ticket = tokenFactory();
      await collection.insertOne({
        ticketHash: hashTicket(ticket),
        origin,
        createdAt,
        expiresAt,
        consumedAt: null
      });
      return { ticket, expiresAt };
    },

    async consume({ ticket, origin }) {
      if (typeof ticket !== "string" || !/^[A-Za-z0-9_-]{40,100}$/.test(ticket) || !exactAllowedOrigin(origin, allowedOrigins, developmentMode)) return false;
      const currentTime = now();
      await collection.deleteMany({ expiresAt: { $lte: currentTime } });
      const result = await collection.updateOne({
        ticketHash: hashTicket(ticket),
        origin,
        expiresAt: { $gt: currentTime },
        consumedAt: null
      }, { $set: { consumedAt: currentTime } });
      return result.modifiedCount === 1;
    }
  };
}

module.exports = { createPairingTicketService, exactHttpsOrigin, exactAllowedOrigin, isLocalBackupDevelopmentMode, getAllowedFrontendOrigins, hashTicket, TICKET_TTL_MS };

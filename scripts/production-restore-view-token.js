"use strict";

const { createHmac, timingSafeEqual } = require("node:crypto");

const LIFETIME_MS = 4 * 60 * 60 * 1000;
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DEPLOYMENT = /^[A-Za-z0-9_.-]{1,100}$/;
const PURPOSE = "fyp-production-restore-monitor";

function isViewKey(key) {
  return typeof key === "string" && /^[A-Za-z0-9_-]{43,128}$/.test(key);
}

function sign(payload, key) {
  return createHmac("sha256", key).update(PURPOSE).update(".").update(payload).digest();
}

function issueViewToken({ operationId, epoch, deployment, key, now = Date.now() }) {
  if (!UUID.test(operationId || "") || !Number.isSafeInteger(epoch) || epoch < 0 ||
      !DEPLOYMENT.test(deployment || "") || !isViewKey(key) || !Number.isSafeInteger(now)) {
    throw new Error("Invalid production recovery monitor scope.");
  }
  const expiresAt = now + LIFETIME_MS;
  const payload = Buffer.from(JSON.stringify({
    version: 1, operationId, epoch, deployment, issuedAt: now, expiresAt
  })).toString("base64url");
  return `${payload}.${sign(payload, key).toString("base64url")}`;
}

function verifyViewToken({ token, operationId, deployment, key, now = Date.now() }) {
  if (!UUID.test(operationId || "") || !DEPLOYMENT.test(deployment || "") || !isViewKey(key) ||
      typeof token !== "string" || !/^[A-Za-z0-9_-]{1,512}\.[A-Za-z0-9_-]{43}$/.test(token) ||
      !Number.isSafeInteger(now)) return null;
  const [payload, signature] = token.split(".");
  const submitted = Buffer.from(signature, "base64url");
  if (submitted.toString("base64url") !== signature || !timingSafeEqual(sign(payload, key), submitted)) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    if (claims.version !== 1 || claims.operationId !== operationId || claims.deployment !== deployment ||
        !Number.isSafeInteger(claims.epoch) || claims.epoch < 0 || !Number.isSafeInteger(claims.issuedAt) ||
        !Number.isSafeInteger(claims.expiresAt) || claims.issuedAt > now || claims.expiresAt <= now ||
        claims.expiresAt - claims.issuedAt !== LIFETIME_MS) return null;
    return { operationId: claims.operationId, epoch: claims.epoch, expiresAt: claims.expiresAt };
  } catch {
    return null;
  }
}

module.exports = { isViewKey, issueViewToken, verifyViewToken };

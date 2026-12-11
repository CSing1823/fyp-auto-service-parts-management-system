"use strict";

const crypto = require("node:crypto");

const OTP_TTL_MS = 3 * 60 * 1000;
const OTP_MAX_ATTEMPTS = 5;
const RESEND_COOLDOWN_MS = 3 * 60 * 1000;
const SESSION_TTL_MS = 8 * 60 * 60 * 1000;
const OPERATION_TICKET_TTL_MS = 30 * 1000;
const PASSWORD_RESET_OTP_TTL_MS = 3 * 60 * 1000;
const PASSWORD_RESET_TOKEN_TTL_MS = 10 * 60 * 1000;
const PASSWORD_RESET_RESEND_COOLDOWN_MS = 3 * 60 * 1000;
const PASSWORD_RESET_MIN_LENGTH = 12;

function normalizeEmail(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function inspectPrivilegedConfiguration(allowedEmail, otpHmacKey) {
  const normalizedEmail = normalizeEmail(allowedEmail);
  const emailPresent = Boolean(normalizedEmail);
  const emailFormatValid = /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail);
  const keyPresent = typeof otpHmacKey === "string" && otpHmacKey.length > 0;
  const keyByteLength = typeof otpHmacKey === "string" ? Buffer.byteLength(otpHmacKey, "utf8") : 0;
  const keyMeetsMinimum = keyByteLength >= 32;
  const failureReasons = [];
  if (!emailPresent) failureReasons.push("staff_email_missing");
  else if (!emailFormatValid) failureReasons.push("staff_email_invalid_format");
  if (!keyPresent) failureReasons.push("otp_hmac_key_missing");
  else if (!keyMeetsMinimum) failureReasons.push("otp_hmac_key_shorter_than_32_bytes");
  return {
    configured: emailPresent && emailFormatValid && keyMeetsMinimum,
    diagnostics: {
      staffEmailPresent: emailPresent,
      staffEmailFormatValid: emailFormatValid,
      otpHmacKeyPresent: keyPresent,
      otpHmacKeyByteLength: keyByteLength,
      otpHmacKeyMeetsMinimum: keyMeetsMinimum,
      failureReasons
    }
  };
}

function buildPrivilegedConfigurationDiagnostic(status, sources, instanceId) {
  const diagnostics = status && status.diagnostics ? status.diagnostics : {};
  return {
    instanceId: typeof instanceId === "string" ? instanceId : "unknown",
    configured: Boolean(status && status.configured),
    staffEmailPresent: Boolean(diagnostics.staffEmailPresent),
    staffEmailFormatValid: Boolean(diagnostics.staffEmailFormatValid),
    otpHmacKeyPresent: Boolean(diagnostics.otpHmacKeyPresent),
    otpHmacKeyByteLength: Number.isInteger(diagnostics.otpHmacKeyByteLength)
      ? diagnostics.otpHmacKeyByteLength
      : 0,
    otpHmacKeyMeetsMinimum: Boolean(diagnostics.otpHmacKeyMeetsMinimum),
    failureReasons: Array.isArray(diagnostics.failureReasons)
      ? diagnostics.failureReasons.filter(reason => typeof reason === "string" && /^[a-z0-9_]+$/.test(reason))
      : [],
    staffEmailSource: sources && ["process_environment", "local_env_file", "missing"].includes(sources.staffEmailSource)
      ? sources.staffEmailSource
      : "unknown",
    otpHmacKeySource: sources && ["process_environment", "local_env_file", "missing"].includes(sources.otpHmacKeySource)
      ? sources.otpHmacKeySource
      : "unknown"
  };
}

function tokenHash(token) {
  return crypto.createHash("sha256").update(String(token || "")).digest("hex");
}

function otpHash(otp, key, challengeId) {
  return crypto.createHmac("sha256", key).update(`${challengeId}:${otp}`).digest();
}

function resetOtpHash(otp, key, challengeId) {
  return crypto.createHmac("sha256", key).update(`password-reset:${challengeId}:${otp}`).digest();
}

function otpMatches(otp, expectedHex, key, challengeId) {
  if (typeof expectedHex !== "string" || !/^[a-f0-9]{64}$/i.test(expectedHex)) return false;
  const expected = Buffer.from(expectedHex, "hex");
  const provided = otpHash(otp, key, challengeId);
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

function maskEmail(email) {
  const [local = "", domain = ""] = String(email).split("@");
  return `${local.slice(0, 1)}${"*".repeat(Math.min(6, Math.max(3, local.length - 1)))}@${domain}`;
}

function isAllowedOperation(method, requestPath) {
  if (typeof method !== "string" || typeof requestPath !== "string" || requestPath.length > 180) return false;
  const verb = method.toUpperCase();
  if (verb === "GET" && ["/backup/status", "/restore/eligible", "/restore/status"].includes(requestPath)) return true;
  if (verb === "GET" && (requestPath === "/backup/history" || /^\/backup\/history\?limit=(?:[1-9]|[1-4]\d|50)$/.test(requestPath))) return true;
  if (verb === "POST" && ["/backup/run", "/restore/run", "/pairing/request", "/pairing/revoke"].includes(requestPath)) return true;
  return verb === "GET" && /^\/pairing\/request\/[0-9a-f-]{36}$/i.test(requestPath);
}

function createPrivilegedAccessService({
  privilegedAccounts,
  challenges,
  passwordResetChallenges,
  sessions,
  operationTickets,
  allowedEmail,
  otpHmacKey,
  verifyPassword,
  sendOtp,
  sendPasswordResetOtp = sendOtp,
  hashPassword = (password) => password,
  allowedOrigins = [],
  now = () => new Date(),
  tokenFactory = () => crypto.randomBytes(32).toString("base64url"),
  otpFactory = () => String(crypto.randomInt(0, 1_000_000)).padStart(6, "0"),
  challengeIdFactory = () => crypto.randomUUID()
}) {
  const privilegedEmail = normalizeEmail(allowedEmail);
  const hmacKey = typeof otpHmacKey === "string" ? otpHmacKey : "";
  const inspectedConfiguration = inspectPrivilegedConfiguration(privilegedEmail, hmacKey);
  const configured = inspectedConfiguration.configured;
  const configurationDiagnostics = inspectedConfiguration.diagnostics;
  const originAllowlist = allowedOrigins instanceof Set ? allowedOrigins : new Set(allowedOrigins);

  async function start({ email, password }) {
    const normalized = normalizeEmail(email);
    if (!configured || !normalized || !password || normalized !== privilegedEmail) return { ok: false, status: "invalid_credentials" };
    if (await privilegedAccounts.countDocuments({}) !== 1) return { ok: false, status: "invalid_credentials" };
    const user = await privilegedAccounts.findOne({ email: privilegedEmail, isActive: { $ne: false } });
    if (!user || !verifyPassword(String(password), user.passwordHash)) {
      return { ok: false, status: "invalid_credentials" };
    }

    const timestamp = now();
    const active = await challenges.findOne({
      staffUserId: user._id,
      consumedAt: null,
      expiresAt: { $gt: timestamp }
    }, { sort: { createdAt: -1 } });
    if (active && active.resendAvailableAt > timestamp) {
      return { ok: false, status: "cooldown", retryAfterSeconds: Math.ceil((active.resendAvailableAt - timestamp) / 1000) };
    }
    // Invalidate every prior challenge, including an expired record retained
    // briefly so its owner can resend at the cooldown boundary.
    await challenges.updateMany(
      { staffUserId: user._id, consumedAt: null },
      { $set: { consumedAt: timestamp, consumedReason: "superseded" } }
    );

    const challengeId = challengeIdFactory();
    const otp = otpFactory();
    if (!/^\d{6}$/.test(otp)) throw new Error("OTP generator returned an invalid value.");
    const expiresAt = new Date(timestamp.getTime() + OTP_TTL_MS);
    await challenges.insertOne({
      challengeId,
      staffUserId: user._id,
      email: privilegedEmail,
      credentialVersion: Number.isSafeInteger(user.credentialVersion) ? user.credentialVersion : 0,
      otpHash: otpHash(otp, hmacKey, challengeId).toString("hex"),
      attempts: 0,
      createdAt: timestamp,
      expiresAt,
      resendAvailableAt: new Date(timestamp.getTime() + RESEND_COOLDOWN_MS),
      consumedAt: null
    });
    try {
      await sendOtp(privilegedEmail, otp);
    } catch {
      await challenges.updateOne({ challengeId, consumedAt: null }, { $set: { consumedAt: now(), consumedReason: "delivery_failed" } });
      return { ok: false, status: "delivery_failed" };
    }
    return { ok: true, challengeId, maskedEmail: maskEmail(privilegedEmail), expiresAt };
  }

  async function resend(challengeId) {
    if (!configured || typeof challengeId !== "string" || challengeId.length > 80) return { ok: false, status: "unavailable" };
    const timestamp = now();
    // Keep resend possible at the expiry boundary if the TTL monitor has not
    // purged the record yet. Verification still requires an unexpired OTP.
    const challenge = await challenges.findOne({ challengeId, consumedAt: null });
    if (!challenge) return { ok: false, status: "expired" };
    if (challenge.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, status: "attempt_limit" };
    if (challenge.resendAvailableAt > timestamp) {
      return { ok: false, status: "cooldown", retryAfterSeconds: Math.ceil((challenge.resendAvailableAt - timestamp) / 1000) };
    }

    const otp = otpFactory();
    if (!/^\d{6}$/.test(otp)) throw new Error("OTP generator returned an invalid value.");
    const expiresAt = new Date(timestamp.getTime() + OTP_TTL_MS);
    const replacementHash = otpHash(otp, hmacKey, challengeId).toString("hex");
    const updated = await challenges.updateOne({
      _id: challenge._id,
      otpHash: challenge.otpHash,
      attempts: challenge.attempts,
      consumedAt: null,
      resendAvailableAt: { $lte: timestamp }
    }, { $set: { otpHash: replacementHash, expiresAt, resendAvailableAt: new Date(timestamp.getTime() + RESEND_COOLDOWN_MS), lastSentAt: timestamp } });
    if (!updated.modifiedCount) return { ok: false, status: "expired" };
    try {
      await sendOtp(privilegedEmail, otp);
    } catch {
      await challenges.updateOne({ _id: challenge._id, consumedAt: null }, { $set: { consumedAt: now(), consumedReason: "delivery_failed" } });
      return { ok: false, status: "delivery_failed" };
    }
    return { ok: true, expiresAt };
  }

  async function verify({ challengeId, otp }) {
    if (!configured || typeof challengeId !== "string" || challengeId.length > 80 || !/^\d{6}$/.test(String(otp || ""))) {
      return { ok: false, status: "invalid_otp" };
    }
    const timestamp = now();
    const challenge = await challenges.findOne({ challengeId, consumedAt: null, expiresAt: { $gt: timestamp } });
    if (!challenge) return { ok: false, status: "expired" };
    if (challenge.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, status: "attempt_limit" };

    if (!otpMatches(String(otp), challenge.otpHash, hmacKey, challengeId)) {
      const changed = await challenges.updateOne({
        _id: challenge._id,
        otpHash: challenge.otpHash,
        attempts: { $lt: OTP_MAX_ATTEMPTS },
        consumedAt: null,
        expiresAt: { $gt: timestamp }
      }, { $inc: { attempts: 1 } });
      const latest = await challenges.findOne({ _id: challenge._id });
      if (!changed.modifiedCount) {
        if (latest && latest.attempts >= OTP_MAX_ATTEMPTS) {
          await challenges.updateOne({ _id: challenge._id, attempts: { $gte: OTP_MAX_ATTEMPTS }, consumedAt: null },
            { $set: { consumedAt: timestamp, consumedReason: "attempt_limit" } });
          return { ok: false, status: "attempt_limit" };
        }
        return { ok: false, status: "expired" };
      }
      if (latest && latest.attempts >= OTP_MAX_ATTEMPTS) {
        await challenges.updateOne({ _id: challenge._id, attempts: { $gte: OTP_MAX_ATTEMPTS }, consumedAt: null },
          { $set: { consumedAt: timestamp, consumedReason: "attempt_limit" } });
        return { ok: false, status: "attempt_limit" };
      }
      return { ok: false, status: "invalid_otp" };
    }

    const consumed = await challenges.updateOne({
      _id: challenge._id,
      otpHash: challenge.otpHash,
      attempts: challenge.attempts,
      consumedAt: null,
      expiresAt: { $gt: timestamp }
    }, { $set: { consumedAt: timestamp, consumedReason: "verified" } });
    if (!consumed.modifiedCount) return { ok: false, status: "expired" };

    if (await privilegedAccounts.countDocuments({}) !== 1) return { ok: false, status: "invalid_credentials" };
    const user = await privilegedAccounts.findOne({ _id: challenge.staffUserId, email: privilegedEmail, isActive: { $ne: false } });
    if (!user || (Number.isSafeInteger(user.credentialVersion) ? user.credentialVersion : 0) !==
        (Number.isSafeInteger(challenge.credentialVersion) ? challenge.credentialVersion : 0)) return { ok: false, status: "invalid_credentials" };
    const sessionToken = tokenFactory();
    const expiresAt = new Date(timestamp.getTime() + SESSION_TTL_MS);
    await sessions.insertOne({
      sessionHash: tokenHash(sessionToken),
      staffUserId: user._id,
      email: privilegedEmail,
      credentialVersion: Number.isSafeInteger(user.credentialVersion) ? user.credentialVersion : 0,
      createdAt: timestamp,
      expiresAt,
      revokedAt: null
    });
    return { ok: true, sessionToken, expiresAt, user: { id: user._id, name: user.name, email: privilegedEmail, role: "Admin" } };
  }

  async function authenticate(sessionToken) {
    if (!configured || !sessionToken) return null;
    const timestamp = now();
    const session = await sessions.findOne({ sessionHash: tokenHash(sessionToken), expiresAt: { $gt: timestamp }, revokedAt: null });
    if (!session) return null;
    if (await privilegedAccounts.countDocuments({}) !== 1) return null;
    const user = await privilegedAccounts.findOne({ _id: session.staffUserId, email: privilegedEmail, isActive: { $ne: false } });
    if (!user) {
      await sessions.deleteOne({ _id: session._id });
      return null;
    }
    const credentialVersion = Number.isSafeInteger(user.credentialVersion) ? user.credentialVersion : 0;
    if (credentialVersion !== (Number.isSafeInteger(session.credentialVersion) ? session.credentialVersion : 0)) return null;
    return { expiresAt: session.expiresAt, user: { id: user._id, name: user.name || "Privileged Staff", email: privilegedEmail, role: "Admin" } };
  }

  async function revoke(sessionToken) {
    if (!configured || !sessionToken) return false;
    const result = await sessions.deleteOne({ sessionHash: tokenHash(sessionToken) });
    return result.deletedCount > 0;
  }

  async function issueOperationTicket({ sessionToken, method, path: requestPath, origin }) {
    if (!configured || !isAllowedOperation(method, requestPath) || !originAllowlist.has(origin)) return { ok: false, status: "forbidden" };
    const auth = await authenticate(sessionToken);
    if (!auth) return { ok: false, status: "unauthorized" };
    const ticket = tokenFactory();
    const createdAt = now();
    const expiresAt = new Date(Math.min(createdAt.getTime() + OPERATION_TICKET_TTL_MS, auth.expiresAt.getTime()));
    if (expiresAt <= createdAt) return { ok: false, status: "unauthorized" };
    await operationTickets.insertOne({
      ticketHash: tokenHash(ticket),
      method: method.toUpperCase(),
      path: requestPath,
      origin,
      sessionHash: tokenHash(sessionToken),
      createdAt,
      expiresAt,
      consumedAt: null
    });
    return { ok: true, ticket, expiresAt };
  }

  async function consumeOperationTicket({ ticket, method, path: requestPath, origin }) {
    if (!configured || typeof ticket !== "string" || !/^[A-Za-z0-9_-]{40,100}$/.test(ticket) ||
        !isAllowedOperation(method, requestPath) || !originAllowlist.has(origin)) return false;
    const timestamp = now();
    const hash = tokenHash(ticket);
    const record = await operationTickets.findOne({
      ticketHash: hash,
      method: method.toUpperCase(),
      path: requestPath,
      origin,
      consumedAt: null,
      expiresAt: { $gt: timestamp }
    });
    if (!record) return false;
    const consumed = await operationTickets.updateOne({
      _id: record._id,
      ticketHash: hash,
      method: method.toUpperCase(),
      path: requestPath,
      origin,
      consumedAt: null,
      expiresAt: { $gt: timestamp }
    }, { $set: { consumedAt: timestamp } });
    if (!consumed.modifiedCount) return false;
    const session = await sessions.findOne({ sessionHash: record.sessionHash, expiresAt: { $gt: timestamp }, revokedAt: null });
    if (!session) return false;
    if (await privilegedAccounts.countDocuments({}) !== 1) return false;
    const user = await privilegedAccounts.findOne({ _id: session.staffUserId, email: privilegedEmail, isActive: { $ne: false } });
    const credentialVersion = user && Number.isSafeInteger(user.credentialVersion) ? user.credentialVersion : 0;
    return Boolean(user && credentialVersion === (Number.isSafeInteger(session.credentialVersion) ? session.credentialVersion : 0));
  }

  async function requestPasswordReset(email) {
    if (!configured || !passwordResetChallenges) return { ok: false, status: "unavailable" };
    const normalized = normalizeEmail(email);
    const challengeId = challengeIdFactory();
    const otp = otpFactory();
    const timestamp = now();
    const account = normalized === privilegedEmail && await privilegedAccounts.countDocuments({}) === 1
      ? await privilegedAccounts.findOne({ email: privilegedEmail, isActive: { $ne: false } })
      : null;
    const active = await passwordResetChallenges.findOne({
      email: normalized,
      consumedAt: null,
      expiresAt: { $gt: timestamp }
    }, { sort: { createdAt: -1 } });
    if (active && active.resendAvailableAt > timestamp) {
      return { ok: false, status: "cooldown", retryAfterSeconds: Math.ceil((active.resendAvailableAt - timestamp) / 1000) };
    }
    if (!/^\d{6}$/.test(otp)) throw new Error("OTP generator returned an invalid value.");
    // Retained expired challenges must not remain resendable after a newer
    // reset challenge has been issued.
    await passwordResetChallenges.updateMany(
      { email: normalized, consumedAt: null },
      { $set: { consumedAt: timestamp, consumedReason: "superseded" } }
    );
    const expiresAt = new Date(timestamp.getTime() + PASSWORD_RESET_OTP_TTL_MS);
    await passwordResetChallenges.insertOne({
      challengeId,
      email: normalized,
      accountId: account ? account._id : null,
      otpHash: resetOtpHash(otp, hmacKey, challengeId).toString("hex"),
      attempts: 0,
      createdAt: timestamp,
      expiresAt,
      resendAvailableAt: new Date(timestamp.getTime() + PASSWORD_RESET_RESEND_COOLDOWN_MS),
      consumedAt: null
    });
    if (account) {
      try {
        await sendPasswordResetOtp(privilegedEmail, otp);
      } catch {
        await passwordResetChallenges.updateOne({ challengeId, consumedAt: null }, {
          $set: { consumedAt: now(), consumedReason: "delivery_failed" }
        });
      }
    }
    return { ok: true, challengeId, expiresAt, maskedEmail: maskEmail(normalized) };
  }

  async function resendPasswordReset(challengeId) {
    if (!configured || !passwordResetChallenges || typeof challengeId !== "string" || challengeId.length > 80) {
      return { ok: false, status: "unavailable" };
    }
    const timestamp = now();
    // Resend can replace an expired code at the cooldown boundary while its
    // record remains. The TTL monitor may already have removed older records.
    const challenge = await passwordResetChallenges.findOne({ challengeId, consumedAt: null });
    if (!challenge) return { ok: false, status: "expired" };
    if (challenge.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, status: "attempt_limit" };
    if (challenge.resendAvailableAt > timestamp) {
      return { ok: false, status: "cooldown", retryAfterSeconds: Math.ceil((challenge.resendAvailableAt - timestamp) / 1000) };
    }
    const otp = otpFactory();
    if (!/^\d{6}$/.test(otp)) throw new Error("OTP generator returned an invalid value.");
    const expiresAt = new Date(timestamp.getTime() + PASSWORD_RESET_OTP_TTL_MS);
    const update = await passwordResetChallenges.updateOne({
      _id: challenge._id,
      otpHash: challenge.otpHash,
      attempts: challenge.attempts,
      consumedAt: null,
      resendAvailableAt: { $lte: timestamp }
    }, { $set: {
      otpHash: resetOtpHash(otp, hmacKey, challengeId).toString("hex"),
      expiresAt,
      resendAvailableAt: new Date(timestamp.getTime() + PASSWORD_RESET_RESEND_COOLDOWN_MS),
      lastSentAt: timestamp
    } });
    if (!update.modifiedCount) return { ok: false, status: "expired" };
    if (challenge.accountId) {
      try { await sendPasswordResetOtp(privilegedEmail, otp); }
      catch {
        await passwordResetChallenges.updateOne({ _id: challenge._id, consumedAt: null }, {
          $set: { consumedAt: now(), consumedReason: "delivery_failed" }
        });
        return { ok: false, status: "delivery_failed" };
      }
    }
    return { ok: true, expiresAt };
  }

  async function verifyPasswordReset({ challengeId, otp }) {
    if (!configured || !passwordResetChallenges || typeof challengeId !== "string" || challengeId.length > 80 || !/^\d{6}$/.test(String(otp || ""))) {
      return { ok: false, status: "invalid_otp" };
    }
    const timestamp = now();
    const challenge = await passwordResetChallenges.findOne({ challengeId, consumedAt: null, expiresAt: { $gt: timestamp } });
    if (!challenge) return { ok: false, status: "expired" };
    if (challenge.attempts >= OTP_MAX_ATTEMPTS) return { ok: false, status: "attempt_limit" };
    const expected = resetOtpHash(String(otp), hmacKey, challengeId);
    const actual = typeof challenge.otpHash === "string" && /^[a-f0-9]{64}$/i.test(challenge.otpHash)
      ? Buffer.from(challenge.otpHash, "hex")
      : Buffer.alloc(0);
    const matches = actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    if (!matches || !challenge.accountId) {
      const changed = await passwordResetChallenges.updateOne({
        _id: challenge._id,
        otpHash: challenge.otpHash,
        attempts: { $lt: OTP_MAX_ATTEMPTS },
        consumedAt: null,
        expiresAt: { $gt: timestamp }
      }, { $inc: { attempts: 1 } });
      const latest = await passwordResetChallenges.findOne({ _id: challenge._id });
      if (latest && latest.attempts >= OTP_MAX_ATTEMPTS) {
        await passwordResetChallenges.updateOne({ _id: challenge._id, attempts: { $gte: OTP_MAX_ATTEMPTS }, consumedAt: null }, {
          $set: { consumedAt: timestamp, consumedReason: "attempt_limit" }
        });
        return { ok: false, status: "attempt_limit" };
      }
      return { ok: false, status: changed.modifiedCount ? "invalid_otp" : "expired" };
    }
    const resetToken = tokenFactory();
    const resetTokenExpiresAt = new Date(timestamp.getTime() + PASSWORD_RESET_TOKEN_TTL_MS);
    const verified = await passwordResetChallenges.updateOne({
      _id: challenge._id,
      otpHash: challenge.otpHash,
      attempts: challenge.attempts,
      accountId: challenge.accountId,
      consumedAt: null,
      expiresAt: { $gt: timestamp }
    }, { $set: {
      consumedAt: timestamp,
      consumedReason: "verified",
      resetTokenHash: tokenHash(resetToken),
      resetTokenExpiresAt,
      expiresAt: resetTokenExpiresAt,
      verifiedAt: timestamp
    } });
    if (!verified.modifiedCount) return { ok: false, status: "expired" };
    return { ok: true, resetToken, expiresAt: resetTokenExpiresAt };
  }

  async function completePasswordReset({ resetToken, newPassword }) {
    if (!configured || !passwordResetChallenges || !resetToken || typeof newPassword !== "string" || newPassword.length < PASSWORD_RESET_MIN_LENGTH) {
      return { ok: false, status: "invalid_request" };
    }
    const timestamp = now();
    const challenge = await passwordResetChallenges.findOne({
      resetTokenHash: tokenHash(resetToken),
      resetTokenExpiresAt: { $gt: timestamp },
      consumedReason: "verified",
      resetCompletedAt: null
    });
    if (!challenge || !challenge.accountId) return { ok: false, status: "expired" };
    const claimed = await passwordResetChallenges.updateOne({
      _id: challenge._id,
      resetCompletedAt: null,
      resetTokenExpiresAt: { $gt: timestamp }
    }, { $set: { resetCompletedAt: timestamp } });
    if (!claimed.modifiedCount) return { ok: false, status: "expired" };
    const accountUpdate = await privilegedAccounts.updateOne({
      _id: challenge.accountId,
      email: privilegedEmail,
      isActive: { $ne: false }
    }, { $set: { passwordHash: hashPassword(newPassword), updatedAt: timestamp }, $inc: { credentialVersion: 1 } });
    if (!accountUpdate.matchedCount) return { ok: false, status: "account_unavailable" };
    await sessions.updateMany({ staffUserId: challenge.accountId, revokedAt: null }, { $set: { revokedAt: timestamp, revokedReason: "password_reset" } });
    await challenges.updateMany({ staffUserId: challenge.accountId, consumedAt: null }, {
      $set: { consumedAt: timestamp, consumedReason: "password_reset" }
    });
    return { ok: true };
  }

  return { configured, configurationDiagnostics, start, resend, verify, authenticate, revoke, issueOperationTicket, consumeOperationTicket,
    requestPasswordReset, resendPasswordReset, verifyPasswordReset, completePasswordReset };
}

module.exports = {
  OTP_TTL_MS,
  OTP_MAX_ATTEMPTS,
  RESEND_COOLDOWN_MS,
  SESSION_TTL_MS,
  OPERATION_TICKET_TTL_MS,
  PASSWORD_RESET_OTP_TTL_MS,
  PASSWORD_RESET_TOKEN_TTL_MS,
  PASSWORD_RESET_RESEND_COOLDOWN_MS,
  PASSWORD_RESET_MIN_LENGTH,
  createPrivilegedAccessService,
  inspectPrivilegedConfiguration,
  buildPrivilegedConfigurationDiagnostic,
  maskEmail,
  isAllowedOperation
};

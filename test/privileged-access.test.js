"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createPrivilegedAccessService,
  OTP_TTL_MS,
  OTP_MAX_ATTEMPTS,
  RESEND_COOLDOWN_MS,
  SESSION_TTL_MS,
  OPERATION_TICKET_TTL_MS,
  PASSWORD_RESET_OTP_TTL_MS,
  PASSWORD_RESET_TOKEN_TTL_MS,
  PASSWORD_RESET_RESEND_COOLDOWN_MS,
  PASSWORD_RESET_MIN_LENGTH,
  inspectPrivilegedConfiguration,
  buildPrivilegedConfigurationDiagnostic
} = require("../scripts/privileged-access");

const EMAIL = "admin@example.test";
const KEY = "synthetic-hmac-key-for-unit-tests-at-least-32-bytes";
const ORIGIN = "https://dashboard.example.test";
const ACCOUNT = { _id: "privileged-1", name: "Synthetic Admin", email: EMAIL, isActive: true, credentialVersion: 0, passwordHash: "synthetic-hash" };

function match(record, query) {
  return Object.entries(query).every(([key, expected]) => {
    const actual = record[key];
    if (expected && typeof expected === "object" && !(expected instanceof Date)) {
      return Object.entries(expected).every(([operator, value]) => {
        if (operator === "$gt") return actual > value;
        if (operator === "$gte") return actual >= value;
        if (operator === "$lt") return actual < value;
        if (operator === "$lte") return actual <= value;
        if (operator === "$ne") return actual !== value;
        return false;
      });
    }
    return expected === null ? actual == null : actual === expected;
  });
}

function collection(initial = []) {
  let sequence = 0;
  const records = initial.map((record) => ({ _id: record._id || `record-${++sequence}`, ...record }));
  return {
    records,
    async countDocuments(query) { return records.filter((record) => match(record, query)).length; },
    async findOne(query, options = {}) {
      const found = records.filter((record) => match(record, query));
      if (options.sort) {
        const [[key, direction]] = Object.entries(options.sort);
        found.sort((left, right) => (left[key] - right[key]) * direction);
      }
      return found[0] ? { ...found[0] } : null;
    },
    async insertOne(record) {
      const inserted = { _id: `record-${++sequence}`, ...record };
      records.push(inserted);
      return { insertedId: inserted._id };
    },
    async updateOne(query, update) {
      const found = records.find((record) => match(record, query));
      if (!found) return { matchedCount: 0, modifiedCount: 0 };
      if (update.$inc) for (const [key, value] of Object.entries(update.$inc)) found[key] = (found[key] || 0) + value;
      if (update.$set) Object.assign(found, update.$set);
      return { matchedCount: 1, modifiedCount: 1 };
    },
    async updateMany(query, update) {
      let modifiedCount = 0;
      for (const record of records.filter((entry) => match(entry, query))) {
        if (update.$set) Object.assign(record, update.$set);
        modifiedCount += 1;
      }
      return { modifiedCount };
    },
    async deleteOne(query) {
      const index = records.findIndex((record) => match(record, query));
      if (index < 0) return { deletedCount: 0 };
      records.splice(index, 1);
      return { deletedCount: 1 };
    }
  };
}

function fixture({ accounts = [ACCOUNT], allowedEmail = EMAIL, otpHmacKey = KEY } = {}) {
  const privilegedAccounts = collection(accounts);
  const challenges = collection();
  const passwordResetChallenges = collection();
  const sessions = collection();
  const operationTickets = collection();
  let timestamp = new Date("2026-12-03T04:00:00.000Z");
  let otp = "012345";
  let tokenCounter = 0;
  let challengeCounter = 0;
  const sentCodes = [];
  const sentResetCodes = [];
  const service = createPrivilegedAccessService({
    privilegedAccounts, challenges, passwordResetChallenges, sessions, operationTickets, allowedEmail, otpHmacKey,
    verifyPassword: (password, hash) => (password === "synthetic-password" && hash === "synthetic-hash") || hash === `synthetic-new-hash:${password}`,
    hashPassword: (password) => `synthetic-new-hash:${password}`,
    sendOtp: async (email, code) => { assert.equal(email, EMAIL); sentCodes.push(code); },
    sendPasswordResetOtp: async (email, code) => { assert.equal(email, EMAIL); sentResetCodes.push(code); },
    now: () => new Date(timestamp),
    otpFactory: () => otp,
    tokenFactory: () => `synthetic-session-token-${++tokenCounter}-` + "x".repeat(32),
    challengeIdFactory: () => `challenge-${++challengeCounter}`,
    allowedOrigins: [ORIGIN]
  });
  return {
    service, privilegedAccounts, challenges, passwordResetChallenges, sessions, operationTickets, sentCodes, sentResetCodes,
    setOtp(value) { otp = value; },
    advance(ms) { timestamp = new Date(timestamp.getTime() + ms); },
    now() { return new Date(timestamp); }
  };
}

async function begin(f) {
  return f.service.start({ email: EMAIL, password: "synthetic-password" });
}

async function verify(f, challengeId, code = f.sentCodes.at(-1)) {
  return f.service.verify({ challengeId, otp: code });
}

test("configuration accepts a syntactically valid address and rejects invalid addresses or a short HMAC key", () => {
  assert.equal(fixture().service.configured, true);
  assert.equal(fixture({ allowedEmail: "not-an-email" }).service.configured, false);
  assert.equal(fixture({ allowedEmail: "admin@bad" }).service.configured, false);
  assert.equal(fixture({ otpHmacKey: "too-short" }).service.configured, false);
});

test("privileged email templates use three-minute wording while normal reset wording is unchanged", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const server = fs.readFileSync(path.join(__dirname, "..", "server.js"), "utf8");
  const privilegedTemplates = server.match(/This code expires in three minutes\./g) || [];
  assert.equal(privilegedTemplates.length, 2);
  assert.match(server, /This OTP expires in 60 seconds\./);
});

test("privileged configuration diagnostics identify the failing guard predicate without exposing values", () => {
  const valid = inspectPrivilegedConfiguration(EMAIL, KEY);
  assert.deepEqual(valid, {
    configured: true,
    diagnostics: {
      staffEmailPresent: true,
      staffEmailFormatValid: true,
      otpHmacKeyPresent: true,
      otpHmacKeyByteLength: Buffer.byteLength(KEY, "utf8"),
      otpHmacKeyMeetsMinimum: true,
      failureReasons: []
    }
  });

  const invalidEmail = inspectPrivilegedConfiguration("not-an-email", KEY);
  assert.equal(invalidEmail.configured, false);
  assert.equal(invalidEmail.diagnostics.staffEmailFormatValid, false);
  assert.equal(invalidEmail.diagnostics.otpHmacKeyMeetsMinimum, true);
  assert.deepEqual(invalidEmail.diagnostics.failureReasons, ["staff_email_invalid_format"]);

  const shortKey = inspectPrivilegedConfiguration(EMAIL, "short-key");
  assert.equal(shortKey.configured, false);
  assert.equal(shortKey.diagnostics.staffEmailFormatValid, true);
  assert.equal(shortKey.diagnostics.otpHmacKeyPresent, true);
  assert.equal(shortKey.diagnostics.otpHmacKeyMeetsMinimum, false);
  assert.deepEqual(shortKey.diagnostics.failureReasons, ["otp_hmac_key_shorter_than_32_bytes"]);

  const absentValues = inspectPrivilegedConfiguration("", undefined);
  assert.equal(absentValues.configured, false);
  assert.equal(absentValues.diagnostics.staffEmailPresent, false);
  assert.equal(absentValues.diagnostics.otpHmacKeyPresent, false);
  assert.deepEqual(absentValues.diagnostics.failureReasons, ["staff_email_missing", "otp_hmac_key_missing"]);

  const serializedDiagnostics = JSON.stringify([valid, invalidEmail, shortKey, absentValues]);
  assert.equal(serializedDiagnostics.includes(EMAIL), false);
  assert.equal(serializedDiagnostics.includes(KEY), false);
});

test("configuration startup diagnostic is stable, identifies sources and never includes supplied secrets", () => {
  const syntheticEmail = "private-admin@example.test";
  const syntheticKey = "synthetic-private-key-for-diagnostic-redaction-test-123456";
  const status = inspectPrivilegedConfiguration(syntheticEmail, syntheticKey);
  const record = buildPrivilegedConfigurationDiagnostic(status, {
    staffEmailSource: "process_environment",
    otpHmacKeySource: "local_env_file"
  }, "synthetic-instance-id");

  assert.deepEqual(record, {
    instanceId: "synthetic-instance-id",
    configured: true,
    staffEmailPresent: true,
    staffEmailFormatValid: true,
    otpHmacKeyPresent: true,
    otpHmacKeyByteLength: Buffer.byteLength(syntheticKey, "utf8"),
    otpHmacKeyMeetsMinimum: true,
    failureReasons: [],
    staffEmailSource: "process_environment",
    otpHmacKeySource: "local_env_file"
  });
  const serialized = JSON.stringify(record);
  assert.equal(serialized.includes(syntheticEmail), false);
  assert.equal(serialized.includes(syntheticKey), false);

  const invalid = buildPrivilegedConfigurationDiagnostic(
    inspectPrivilegedConfiguration("not-an-email", "short"),
    { staffEmailSource: "missing", otpHmacKeySource: "unknown" },
    "synthetic-instance-id"
  );
  assert.deepEqual(invalid.failureReasons, ["staff_email_invalid_format", "otp_hmac_key_shorter_than_32_bytes"]);
});

test("only the single configured active Admin account can start privileged OTP login", async () => {
  const badPassword = fixture();
  assert.equal((await badPassword.service.start({ email: EMAIL, password: "incorrect-synthetic-password" })).status, "invalid_credentials");
  assert.equal(badPassword.sentCodes.length, 0);
  assert.equal(badPassword.challenges.records.length, 0);

  const duplicate = fixture({ accounts: [ACCOUNT, { ...ACCOUNT, _id: "admin-2" }] });
  assert.equal((await begin(duplicate)).status, "invalid_credentials");
  const inactive = fixture({ accounts: [{ ...ACCOUNT, isActive: false }] });
  assert.equal((await begin(inactive)).status, "invalid_credentials");
  const wrongEmail = await duplicate.service.start({ email: "other@example.test", password: "synthetic-password" });
  assert.equal(wrongEmail.status, "invalid_credentials");
});

test("privileged login OTP is hashed and expires at the exact three-minute boundary", async () => {
  const f = fixture();
  const result = await begin(f);
  assert.equal(result.ok, true);
  assert.equal(f.sentCodes[0], "012345");
  const record = f.challenges.records[0];
  assert.notEqual(record.otpHash, f.sentCodes[0]);
  assert.match(record.otpHash, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(record).includes(f.sentCodes[0]), false);
  assert.equal(OTP_TTL_MS, 180_000);
  assert.equal(result.expiresAt.getTime() - f.now().getTime(), OTP_TTL_MS);
  assert.equal(record.expiresAt.getTime(), result.expiresAt.getTime());
  assert.equal(record.resendAvailableAt.getTime() - f.now().getTime(), RESEND_COOLDOWN_MS);
  f.advance(OTP_TTL_MS);
  assert.equal((await verify(f, result.challengeId)).status, "expired");
  f.setOtp("654321");
  const resent = await f.service.resend(result.challengeId);
  assert.equal(resent.ok, true);
  assert.equal(resent.expiresAt.getTime() - f.now().getTime(), OTP_TTL_MS);
  assert.equal((await verify(f, result.challengeId, "012345")).status, "invalid_otp");
  assert.equal((await verify(f, result.challengeId, "654321")).ok, true);
});

test("five incorrect OTP attempts invalidate a challenge", async () => {
  const f = fixture();
  const login = await begin(f);
  for (let attempt = 1; attempt <= OTP_MAX_ATTEMPTS; attempt += 1) {
    const result = await verify(f, login.challengeId, "999999");
    assert.equal(result.status, attempt === OTP_MAX_ATTEMPTS ? "attempt_limit" : "invalid_otp");
  }
  assert.equal(f.challenges.records[0].attempts, OTP_MAX_ATTEMPTS);
  assert.ok(f.challenges.records[0].consumedAt instanceof Date);
  assert.equal((await verify(f, login.challengeId, "012345")).status, "expired");
  assert.equal((await f.service.resend(login.challengeId)).status, "expired");
});

test("concurrent incorrect OTP submissions cannot exceed or bypass the five-attempt limit", async () => {
  const f = fixture();
  const login = await begin(f);
  const results = await Promise.all(Array.from({ length: 25 }, () => verify(f, login.challengeId, "999999")));
  assert.equal(f.challenges.records[0].attempts, OTP_MAX_ATTEMPTS);
  assert.ok(results.every((result) => result.ok === false));
  assert.ok(f.challenges.records[0].consumedAt instanceof Date);
  assert.equal((await verify(f, login.challengeId, "012345")).ok, false);
});

test("resend cooldown is enforced and a resent OTP replaces the previous code", async () => {
  const f = fixture();
  const login = await begin(f);
  f.advance(RESEND_COOLDOWN_MS - 1);
  const early = await f.service.resend(login.challengeId);
  assert.equal(early.status, "cooldown");
  assert.equal(early.retryAfterSeconds, 1);
  f.advance(1);
  f.setOtp("654321");
  const resent = await f.service.resend(login.challengeId);
  assert.equal(resent.ok, true);
  assert.equal(resent.expiresAt.getTime() - f.now().getTime(), OTP_TTL_MS);
  assert.equal(f.challenges.records[0].resendAvailableAt.getTime() - f.now().getTime(), RESEND_COOLDOWN_MS);
  assert.equal(f.sentCodes.at(-1), "654321");
  assert.equal((await verify(f, login.challengeId, "012345")).status, "invalid_otp");
  assert.equal((await verify(f, login.challengeId, "654321")).ok, true);
});

test("starting another privileged login is rate-limited until the exact resend cooldown boundary", async () => {
  const f = fixture();
  const first = await begin(f);
  f.advance(RESEND_COOLDOWN_MS - 1);
  const early = await begin(f);
  assert.equal(early.status, "cooldown");
  assert.equal(early.retryAfterSeconds, 1);
  f.advance(1);
  const replacement = await begin(f);
  assert.equal(replacement.ok, true);
  assert.notEqual(replacement.challengeId, first.challengeId);
  assert.equal(f.challenges.records.find((record) => record.challengeId === first.challengeId).consumedReason, "superseded");
  assert.equal((await f.service.resend(first.challengeId)).status, "expired");
  assert.equal((await verify(f, first.challengeId)).status, "expired");
});

test("a new login challenge invalidates a retained expired challenge", async () => {
  const f = fixture();
  const first = await begin(f);
  f.advance(OTP_TTL_MS);
  const second = await begin(f);
  assert.equal(second.ok, true);
  assert.equal((await f.service.resend(first.challengeId)).status, "expired");
  assert.equal((await verify(f, second.challengeId, "012345")).ok, true);
});

test("verified OTP creates an eight-hour separate session that expires and can be revoked", async () => {
  const f = fixture();
  const login = await begin(f);
  const verified = await verify(f, login.challengeId);
  assert.equal(verified.ok, true);
  assert.equal(verified.expiresAt.getTime() - f.now().getTime(), SESSION_TTL_MS);
  const storedSession = f.sessions.records[0];
  assert.notEqual(storedSession.sessionHash, verified.sessionToken);
  assert.equal((await f.service.authenticate(verified.sessionToken)).user.role, "Admin");
  assert.equal(await f.service.revoke(verified.sessionToken), true);
  assert.equal(await f.service.authenticate(verified.sessionToken), null);

  f.setOtp("111111");
  f.advance(RESEND_COOLDOWN_MS);
  const second = await begin(f);
  const secondSession = await verify(f, second.challengeId);
  f.advance(SESSION_TTL_MS + 1);
  assert.equal(await f.service.authenticate(secondSession.sessionToken), null);
});

test("operation tickets are short-lived, exact-path bound, one-use, and require a live privileged session", async () => {
  const f = fixture();
  const login = await begin(f);
  const session = await verify(f, login.challengeId);
  const issued = await f.service.issueOperationTicket({
    sessionToken: session.sessionToken, method: "GET", path: "/backup/history?limit=20", origin: ORIGIN
  });
  assert.equal(issued.ok, true);
  assert.equal(issued.expiresAt.getTime() - f.now().getTime(), OPERATION_TICKET_TTL_MS);
  assert.equal(await f.service.consumeOperationTicket({ ticket: issued.ticket, method: "GET", path: "/backup/history", origin: ORIGIN }), false);
  assert.equal(await f.service.consumeOperationTicket({ ticket: issued.ticket, method: "GET", path: "/backup/history?limit=20", origin: ORIGIN }), true);
  assert.equal(await f.service.consumeOperationTicket({ ticket: issued.ticket, method: "GET", path: "/backup/history?limit=20", origin: ORIGIN }), false);

  const expiring = await f.service.issueOperationTicket({
    sessionToken: session.sessionToken, method: "GET", path: "/backup/status", origin: ORIGIN
  });
  f.advance(OPERATION_TICKET_TTL_MS + 1);
  assert.equal(await f.service.consumeOperationTicket({ ticket: expiring.ticket, method: "GET", path: "/backup/status", origin: ORIGIN }), false);

  const second = await f.service.issueOperationTicket({
    sessionToken: session.sessionToken, method: "POST", path: "/backup/run", origin: ORIGIN
  });
  assert.equal(second.ok, true);
  await f.service.revoke(session.sessionToken);
  assert.equal(await f.service.consumeOperationTicket({ ticket: second.ticket, method: "POST", path: "/backup/run", origin: ORIGIN }), false);
  assert.equal((await f.service.issueOperationTicket({ sessionToken: session.sessionToken, method: "POST", path: "/backup/run", origin: ORIGIN })).ok, false);
});

test("privileged forgot-password creates separate HMAC OTP state without affecting normal reset state", async () => {
  const f = fixture();
  const requested = await f.service.requestPasswordReset(EMAIL);
  assert.equal(requested.ok, true);
  assert.equal(PASSWORD_RESET_OTP_TTL_MS, 180_000);
  assert.equal(requested.expiresAt.getTime() - f.now().getTime(), PASSWORD_RESET_OTP_TTL_MS);
  assert.equal(f.sentResetCodes[0], "012345");
  assert.equal(f.sentCodes.length, 0);
  const record = f.passwordResetChallenges.records[0];
  assert.equal(record.expiresAt.getTime(), requested.expiresAt.getTime());
  assert.equal(record.resendAvailableAt.getTime() - f.now().getTime(), PASSWORD_RESET_RESEND_COOLDOWN_MS);
  assert.notEqual(record.otpHash, f.sentResetCodes[0]);
  assert.equal(JSON.stringify(record).includes("012345"), false);
  assert.equal(f.challenges.records.length, 0);
});

test("unknown privileged reset email receives the same-shaped decoy challenge and never receives OTP", async () => {
  const f = fixture();
  const requested = await f.service.requestPasswordReset("unknown@example.test");
  assert.equal(requested.ok, true);
  assert.equal(typeof requested.challengeId, "string");
  assert.equal(f.sentResetCodes.length, 0);
  const result = await f.service.verifyPasswordReset({ challengeId: requested.challengeId, otp: "012345" });
  assert.equal(result.ok, false);
  assert.equal(result.status, "invalid_otp");
});

test("privileged reset OTP resend honors cooldown and replaces the previous hash", async () => {
  const f = fixture();
  const requested = await f.service.requestPasswordReset(EMAIL);
  f.advance(PASSWORD_RESET_RESEND_COOLDOWN_MS - 1);
  const early = await f.service.resendPasswordReset(requested.challengeId);
  assert.equal(early.status, "cooldown");
  assert.equal(early.retryAfterSeconds, 1);
  f.advance(1);
  f.setOtp("654321");
  const resent = await f.service.resendPasswordReset(requested.challengeId);
  assert.equal(resent.ok, true);
  assert.equal(resent.expiresAt.getTime() - f.now().getTime(), PASSWORD_RESET_OTP_TTL_MS);
  assert.equal(f.passwordResetChallenges.records[0].resendAvailableAt.getTime() - f.now().getTime(), PASSWORD_RESET_RESEND_COOLDOWN_MS);
  assert.equal(f.sentResetCodes.at(-1), "654321");
  assert.equal((await f.service.verifyPasswordReset({ challengeId: requested.challengeId, otp: "012345" })).status, "invalid_otp");
  assert.equal((await f.service.verifyPasswordReset({ challengeId: requested.challengeId, otp: "654321" })).ok, true);
});

test("privileged password-reset requests are rate-limited until the exact resend cooldown boundary", async () => {
  const f = fixture();
  const first = await f.service.requestPasswordReset(EMAIL);
  f.advance(PASSWORD_RESET_RESEND_COOLDOWN_MS - 1);
  const early = await f.service.requestPasswordReset(EMAIL);
  assert.equal(early.status, "cooldown");
  assert.equal(early.retryAfterSeconds, 1);
  f.advance(1);
  const replacement = await f.service.requestPasswordReset(EMAIL);
  assert.equal(replacement.ok, true);
  assert.notEqual(replacement.challengeId, first.challengeId);
  assert.equal(f.passwordResetChallenges.records.find((record) => record.challengeId === first.challengeId).consumedReason, "superseded");
  assert.equal((await f.service.resendPasswordReset(first.challengeId)).status, "expired");
  assert.equal((await f.service.verifyPasswordReset({ challengeId: first.challengeId, otp: "012345" })).status, "expired");
});

test("a new reset request invalidates a retained expired reset challenge", async () => {
  const f = fixture();
  const first = await f.service.requestPasswordReset(EMAIL);
  f.advance(PASSWORD_RESET_OTP_TTL_MS);
  const second = await f.service.requestPasswordReset(EMAIL);
  assert.equal(second.ok, true);
  assert.equal((await f.service.resendPasswordReset(first.challengeId)).status, "expired");
});

test("privileged reset rejects expired and five-times-invalid OTP challenges", async () => {
  const expired = fixture();
  const expiredRequest = await expired.service.requestPasswordReset(EMAIL);
  expired.advance(PASSWORD_RESET_OTP_TTL_MS);
  assert.equal((await expired.service.verifyPasswordReset({ challengeId: expiredRequest.challengeId, otp: "012345" })).status, "expired");
  expired.setOtp("654321");
  const resent = await expired.service.resendPasswordReset(expiredRequest.challengeId);
  assert.equal(resent.ok, true);
  assert.equal(resent.expiresAt.getTime() - expired.now().getTime(), PASSWORD_RESET_OTP_TTL_MS);
  assert.equal((await expired.service.verifyPasswordReset({ challengeId: expiredRequest.challengeId, otp: "012345" })).status, "invalid_otp");
  assert.equal((await expired.service.verifyPasswordReset({ challengeId: expiredRequest.challengeId, otp: "654321" })).ok, true);

  const purged = fixture();
  const purgedRequest = await purged.service.requestPasswordReset(EMAIL);
  purged.passwordResetChallenges.records.splice(0, 1);
  assert.equal((await purged.service.resendPasswordReset(purgedRequest.challengeId)).status, "expired");

  const attempts = fixture();
  const attemptRequest = await attempts.service.requestPasswordReset(EMAIL);
  for (let index = 1; index <= OTP_MAX_ATTEMPTS; index += 1) {
    const result = await attempts.service.verifyPasswordReset({ challengeId: attemptRequest.challengeId, otp: "999999" });
    assert.equal(result.status, index === OTP_MAX_ATTEMPTS ? "attempt_limit" : "invalid_otp");
  }
  assert.equal(attempts.passwordResetChallenges.records[0].attempts, OTP_MAX_ATTEMPTS);
  assert.equal((await attempts.service.resendPasswordReset(attemptRequest.challengeId)).status, "expired");
});

test("successful privileged reset hashes the new password, consumes reset token, and invalidates all privileged sessions and pending login challenges", async () => {
  const f = fixture();
  const login = await begin(f);
  const currentSession = await verify(f, login.challengeId);
  const inFlightLogin = await begin(f);
  const resetRequest = await f.service.requestPasswordReset(EMAIL);
  const resetOtp = await f.service.verifyPasswordReset({ challengeId: resetRequest.challengeId, otp: "012345" });
  assert.equal(resetOtp.ok, true);
  assert.equal(resetOtp.expiresAt.getTime() - f.now().getTime(), PASSWORD_RESET_TOKEN_TTL_MS);
  const resetRecord = f.passwordResetChallenges.records.find((record) => record.challengeId === resetRequest.challengeId);
  assert.equal(resetRecord.expiresAt.getTime(), resetOtp.expiresAt.getTime());
  const nextPassword = "Synthetic-Reset-Password-12";
  assert.equal((await f.service.completePasswordReset({ resetToken: resetOtp.resetToken, newPassword: "short" })).status, "invalid_request");
  const completed = await f.service.completePasswordReset({ resetToken: resetOtp.resetToken, newPassword: nextPassword });
  assert.equal(completed.ok, true);
  assert.equal(f.privilegedAccounts.records[0].passwordHash, `synthetic-new-hash:${nextPassword}`);
  assert.equal(f.privilegedAccounts.records[0].credentialVersion, 1);
  assert.equal(await f.service.authenticate(currentSession.sessionToken), null);
  assert.equal((await verify(f, inFlightLogin.challengeId)).ok, false);
  assert.equal((await f.service.completePasswordReset({ resetToken: resetOtp.resetToken, newPassword: nextPassword })).ok, false);
  assert.equal((await f.service.start({ email: EMAIL, password: "synthetic-password" })).status, "invalid_credentials");
  assert.equal((await f.service.start({ email: EMAIL, password: nextPassword })).ok, true);
});

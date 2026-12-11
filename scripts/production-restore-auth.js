"use strict";

const crypto = require("node:crypto");
const tls = require("node:tls");
const { createPrivilegedAccessService } = require("./privileged-access");

const CHALLENGES = "productionRecoveryChallenges";
const GRANTS = "productionRecoveryGrants";

function verifyPassword(password, stored) {
  const match = /^scrypt:([a-f0-9]{32}):([a-f0-9]{128})$/.exec(stored || "");
  return Boolean(match && typeof password === "string" && password.length <= 1024 &&
    crypto.timingSafeEqual(crypto.scryptSync(password, match[1], 64), Buffer.from(match[2], "hex")));
}

function deviceAuthorization(intent, publicKey, privateKey) {
  const key = crypto.createPublicKey(publicKey);
  if (key.asymmetricKeyType !== "ed25519") throw new Error("The production Agent requires a pinned Ed25519 key.");
  const device = crypto.createHash("sha256").update(key.export({ type: "spki", format: "der" })).digest("hex");
  const scope = Buffer.from(JSON.stringify({ purpose: "fyp-production-restore", device, intent, nonce: crypto.randomUUID() }));
  const signature = crypto.sign(null, scope, privateKey);
  if (!crypto.verify(null, scope, key, signature)) throw new Error("The Agent key does not match the approved device.");
  return { device, binding: crypto.createHash("sha256").update(scope).digest("hex") };
}

async function authorizeProductionRestore({ app, control, intent, publicKey, privateKey, allowedEmail, otpHmacKey, promptSecret, sendOtp }) {
  const { device, binding } = deviceAuthorization(intent, publicKey, privateKey);
  const grants = control.collection(GRANTS);
  const service = createPrivilegedAccessService({
    privilegedAccounts: app.collection("privilegedStaffAccounts"), challenges: control.collection(CHALLENGES),
    sessions: grants, allowedEmail, otpHmacKey, verifyPassword, sendOtp
  });
  if (!service.configured) throw new Error("Recovery reauthentication is unavailable.");
  const started = await service.start({ email: allowedEmail, password: await promptSecret("Privileged Staff password: ") });
  if (!started.ok) throw new Error("Fresh privileged reauthentication failed.");
  const result = await service.verify({ challengeId: started.challengeId, otp: await promptSecret("Recovery email code: ") });
  if (!result.ok) throw new Error("Fresh privileged reauthentication failed.");
  const sessionHash = crypto.createHash("sha256").update(result.sessionToken).digest("hex");
  const expiresAt = new Date(Date.now() + 120000);
  const bound = await grants.updateOne({ sessionHash, binding: { $exists: false } }, {
    $set: { binding, device, expiresAt, operationId: intent.operationId, epoch: intent.epoch }
  });
  if (bound.modifiedCount !== 1) throw new Error("The recovery authorization could not be bound.");
  return {
    actor: String(result.user.id), device,
    async consume(session) {
      const changed = await grants.updateOne({
        sessionHash, binding, device, operationId: intent.operationId, epoch: intent.epoch,
        revokedAt: null, expiresAt: { $gt: new Date() }
      }, { $set: { revokedAt: new Date() } }, { session });
      if (changed.modifiedCount !== 1) throw new Error("The recovery authorization is expired or already used.");
    }
  };
}

async function sendRecoveryOtp(environment, email, otp) {
  const { SMTP_HOST: host, SMTP_PORT: smtpPort, SMTP_USER: user, SMTP_PASS: password, SMTP_FROM: sender } = environment;
  const from = sender || user;
  const port = Number(smtpPort || 465);
  if (!host || !user || !password || ![from, email].every((value) => /^[^\s<>@]+@[^\s<>@]+$/.test(value || "")) ||
      !Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Recovery SMTP is unavailable.");
  const socket = tls.connect({ host, port, servername: host });
  const closed = new Promise((resolve) => socket.once("close", resolve));
  const timer = setTimeout(() => socket.destroy(), 15000);
  let pending;
  let buffered = "";
  socket.on("error", () => pending?.reject(new Error("Recovery SMTP connection failed.")));
  socket.on("close", () => pending?.reject(new Error("Recovery SMTP connection closed.")));
  socket.on("data", (chunk) => {
    buffered += chunk.toString("utf8");
    if (buffered.length > 8192) socket.destroy();
    const match = /(?:^|\r\n)(\d{3}) [^\r\n]*\r\n/.exec(buffered);
    if (pending && match) {
      buffered = buffered.slice(match.index + match[0].length);
      const response = pending;
      pending = null;
      if (response.expected.includes(Number(match[1]))) response.resolve();
      else response.reject(new Error("Recovery SMTP rejected a command."));
    }
  });
  const command = (value, ...expected) => new Promise((resolve, reject) => {
    if (socket.destroyed) return reject(new Error("Recovery SMTP connection is unavailable."));
    pending = { expected, resolve, reject };
    if (value) socket.write(`${value}\r\n`);
  });
  const encode = (value) => Buffer.from(value).toString("base64");
  try {
    await command(null, 220);
    await command("EHLO localhost", 250);
    await command("AUTH LOGIN", 334);
    await command(encode(user), 334);
    await command(encode(password), 235);
    await command(`MAIL FROM:<${from}>`, 250);
    await command(`RCPT TO:<${email}>`, 250, 251);
    await command("DATA", 354);
    await command(`From: ${from}\r\nTo: ${email}\r\nSubject: Production recovery authorization\r\n\r\nYour recovery code is ${otp}.\r\n.`, 250);
    await command("QUIT", 221);
  } finally {
    clearTimeout(timer);
    socket.destroy();
    await closed;
  }
}

module.exports = { CHALLENGES, GRANTS, authorizeProductionRestore, sendRecoveryOtp, deviceAuthorization };

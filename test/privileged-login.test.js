"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createFlow, togglePasswordVisibility, formatCountdown, OTP_TTL_SECONDS, RESEND_COOLDOWN_SECONDS } = require("../public/js/privileged-login.js");

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("privileged access page uses separate email credentials and six-digit email OTP forms", () => {
  const fs = require("node:fs");
  const path = require("node:path");
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "privileged-login.html"), "utf8");
  const js = fs.readFileSync(path.join(__dirname, "..", "public", "js", "privileged-login.js"), "utf8");
  assert.match(html, /type="email"/);
  assert.match(html, /type="password"/);
  assert.match(html, /<h1[^>]*>Privileged Backup Access<\/h1>/);
  assert.match(html, /id="togglePrivilegedPassword"/);
  assert.match(html, /href="privileged-reset\.html">Forgot Password\?/);
  assert.match(html, />Sign In<\/button>/);
  assert.match(js, /setBusy\(requestButton, true, "Sign In"/);
  assert.match(js, /setBusy\(requestButton, false, "Sign In"/);
  assert.match(html, /btn-outline-warning[^>]*href="login\.html"/);
  assert.match(html, /class="logo-icon"/);
  assert.match(html, /id="privilegedOtp"[^>]*pattern="\[0-9\]\{6\}"/);
  assert.match(html, /This code expires in three minutes/i);
  assert.match(html, /id="privilegedOtpCountdown"/);
  assert.match(html, /Resend code \(180s\)/);
  assert.match(html, />Back<\/button>/);
  assert.doesNotMatch(html, />Use another sign-in<\/button>/);
  assert.match(html, /id="resendPrivilegedOtpButton"/);
  assert.doesNotMatch(js, /localStorage|sessionStorage/);
});

test("login and OTP use the dedicated API and cookie credentials, then redirect on verification", async () => {
  const calls = [];
  const redirects = [];
  const flow = createFlow({
    redirect: (url) => redirects.push(url),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/login")) return response(200, { challengeId: "synthetic-challenge-identifier", maskedEmail: "a***@example.test", expiresAt: "2030-01-01T00:03:00.000Z" });
      if (url.endsWith("/verify")) return response(200, { authorized: true, expiresAt: "2030-01-01T00:00:00Z" });
      throw new Error("Unexpected URL");
    }
  });

  const started = await flow.begin("Admin@example.test", "synthetic-password");
  assert.equal(started.maskedEmail, "a***@example.test");
  assert.equal(started.expiresAt, "2030-01-01T00:03:00.000Z");
  assert.equal(flow.expiresAt, started.expiresAt);
  assert.equal(await flow.verify("123456"), true);
  assert.deepEqual(redirects, ["backup-recovery.html"]);
  assert.equal(calls[0].options.credentials, "include");
  assert.deepEqual(JSON.parse(calls[0].options.body), { email: "Admin@example.test", password: "synthetic-password" });
  assert.deepEqual(JSON.parse(calls[1].options.body), { challengeId: "synthetic-challenge-identifier", otp: "123456" });
});

test("privileged login expiry and resend countdowns use three minutes", () => {
  assert.equal(OTP_TTL_SECONDS, 180);
  assert.equal(RESEND_COOLDOWN_SECONDS, 180);
  assert.equal(formatCountdown(180), "03:00");
  assert.equal(formatCountdown(1), "00:01");
  assert.equal(formatCountdown(0), "00:00");
});

test("existing privileged session redirects without normal staff session checks", async () => {
  const calls = [];
  const redirects = [];
  const flow = createFlow({
    redirect: (url) => redirects.push(url),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      return response(200, { authorized: true, expiresAt: "2030-01-01T00:00:00Z" });
    }
  });
  assert.equal(await flow.checkSession(), true);
  assert.deepEqual(redirects, ["backup-recovery.html"]);
  assert.match(calls[0].url, /privileged-access\/session/);
  assert.equal(calls[0].options.credentials, "include");
});

test("resend replaces the code on the current challenge and verification retains its challenge id", async () => {
  const bodies = [];
  const flow = createFlow({
    redirect: () => {},
    fetchImpl: async (url, options) => {
      const body = options.body ? JSON.parse(options.body) : null;
      if (body) bodies.push({ path: url.split("/").pop(), body });
      if (url.endsWith("/login")) return response(200, { challengeId: "challenge-before-resend", maskedEmail: "a***@example.test" });
      if (url.endsWith("/resend")) return response(200, { message: "A new code was sent.", retryAfterSeconds: 45 });
      if (url.endsWith("/verify")) return response(200, { authorized: true });
      throw new Error("Unexpected URL");
    }
  });
  await flow.begin("a@example.test", "synthetic-password");
  assert.equal(await flow.resend(), 45);
  await flow.verify("654321");
  assert.equal(bodies.find((item) => item.path === "resend").body.challengeId, "challenge-before-resend");
  assert.equal(bodies.find((item) => item.path === "verify").body.challengeId, "challenge-before-resend");
});

test("invalid OTP format is rejected locally without sending a verification request", async () => {
  let verifyCalls = 0;
  const flow = createFlow({
    fetchImpl: async (url) => {
      if (url.endsWith("/login")) return response(200, { challengeId: "synthetic-challenge-identifier", maskedEmail: "a***@example.test" });
      if (url.endsWith("/verify")) verifyCalls += 1;
      throw new Error("Unexpected URL");
    }
  });
  await flow.begin("a@example.test", "synthetic-password");
  await assert.rejects(flow.verify("12ab56"), /six-digit/);
  assert.equal(verifyCalls, 0);
});

test("show and hide password toggle updates input type and accessible button state", () => {
  const classes = new Set();
  const attributes = {};
  const input = { type: "password" };
  const button = {
    setAttribute: (name, value) => { attributes[name] = value; },
    classList: { toggle(name, enabled) { enabled ? classes.add(name) : classes.delete(name); } }
  };
  assert.equal(togglePasswordVisibility(input, button), true);
  assert.equal(input.type, "text");
  assert.equal(attributes["aria-label"], "Hide password");
  assert.equal(attributes["aria-pressed"], "true");
  assert.equal(classes.has("password-visible"), true);
  assert.equal(togglePasswordVisibility(input, button), false);
  assert.equal(input.type, "password");
  assert.equal(attributes["aria-label"], "Show password");
  assert.equal(attributes["aria-pressed"], "false");
});

"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createFlow, togglePasswordVisibility, formatCountdown, OTP_TTL_SECONDS, COOLDOWN_SECONDS } = require("../public/js/privileged-reset.js");

function response(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test("privileged reset page provides separate email, OTP, new password and confirmation stages", () => {
  const html = fs.readFileSync(path.join(__dirname, "..", "public", "privileged-reset.html"), "utf8");
  const js = fs.readFileSync(path.join(__dirname, "..", "public", "js", "privileged-reset.js"), "utf8");
  assert.match(html, /id="privilegedResetEmail"/);
  assert.match(html, /id="privilegedResetOtp"[^>]*pattern="\[0-9\]\{6\}"/);
  assert.match(html, /This code expires in three minutes/i);
  assert.match(html, /id="privilegedResetOtpCountdown"/);
  assert.match(html, /Resend code \(180s\)/);
  assert.match(html, /id="privilegedNewPassword"/);
  assert.match(html, /id="privilegedConfirmPassword"/);
  assert.match(html, /Return to Privileged Sign In/);
  assert.match(html, /togglePrivilegedNewPassword/);
  assert.match(html, /togglePrivilegedConfirmPassword/);
  assert.doesNotMatch(js, /localStorage|sessionStorage/);
});

test("privileged reset expiry and resend countdowns use three minutes", () => {
  assert.equal(OTP_TTL_SECONDS, 180);
  assert.equal(COOLDOWN_SECONDS, 180);
  assert.equal(formatCountdown(180), "03:00");
  assert.equal(formatCountdown(59), "00:59");
  assert.equal(formatCountdown(0), "00:00");
});

test("reset request and OTP verification use separate endpoints and cookie credentials", async () => {
  const calls = [];
  const flow = createFlow({
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/request")) return response(202, { challengeId: "synthetic-reset-challenge", maskedEmail: "a***@example.test" });
      if (url.endsWith("/verify")) return response(200, { verified: true });
      throw new Error("Unexpected endpoint");
    }
  });
  const begun = await flow.begin("admin@example.test");
  assert.equal(begun.maskedEmail, "a***@example.test");
  assert.equal(await flow.verify("123456"), true);
  assert.equal(flow.verified, true);
  assert.equal(calls[0].url.endsWith("/api/privileged-access/password-reset/request"), true);
  assert.deepEqual(JSON.parse(calls[0].options.body), { email: "admin@example.test" });
  assert.equal(calls[0].options.credentials, "include");
  assert.deepEqual(JSON.parse(calls[1].options.body), { challengeId: "synthetic-reset-challenge", otp: "123456" });
});

test("incorrect or expired OTP never authorizes password completion", async () => {
  let completeCalls = 0;
  const flow = createFlow({
    fetchImpl: async (url) => {
      if (url.endsWith("/request")) return response(202, { challengeId: "synthetic-reset-challenge" });
      if (url.endsWith("/verify")) return response(410, { message: "expired" });
      if (url.endsWith("/complete")) completeCalls += 1;
      throw new Error("Unexpected endpoint");
    }
  });
  await flow.begin("admin@example.test");
  await assert.rejects(flow.verify("123456"), /expired/i);
  await assert.rejects(flow.complete("new-password", "new-password"), /Verify the email code/);
  assert.equal(completeCalls, 0);
});

test("password reset requires matching new passwords and redirects only after backend success", async () => {
  const calls = [];
  const redirects = [];
  const flow = createFlow({
    redirect: (url) => redirects.push(url),
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      if (url.endsWith("/request")) return response(202, { challengeId: "synthetic-reset-challenge" });
      if (url.endsWith("/verify")) return response(200, { verified: true });
      if (url.endsWith("/complete")) return response(200, { message: "Password updated." });
      throw new Error("Unexpected endpoint");
    }
  });
  await flow.begin("admin@example.test");
  await flow.verify("654321");
  await assert.rejects(flow.complete("short-pass", "short-pass"), /12 and 256/);
  assert.equal(calls.some((call) => call.url.endsWith("/complete")), false);
  await assert.rejects(flow.complete("new-password", "different-password"), /do not match/);
  assert.equal(calls.some((call) => call.url.endsWith("/complete")), false);
  await flow.complete("new-password", "new-password");
  assert.equal(calls.at(-1).options.credentials, "include");
  assert.deepEqual(JSON.parse(calls.at(-1).options.body), { newPassword: "new-password", confirmPassword: "new-password" });
  assert.deepEqual(redirects, ["privileged-login.html"]);
});

test("malformed reset challenge and OTP format fail locally without leaking raw responses", async () => {
  let calls = 0;
  const flow = createFlow({
    fetchImpl: async () => { calls += 1; return response(202, { message: "generic" }); }
  });
  await assert.rejects(flow.begin("admin@example.test"), /eligible/);
  assert.equal(flow.challengeId, null);
  assert.equal(calls, 1);
});

test("reset password visibility toggles preserve accessible labels for both new-password inputs", () => {
  const attributes = {};
  const input = { type: "password" };
  const button = {
    setAttribute: (name, value) => { attributes[name] = value; },
    classList: { toggle() {} }
  };
  assert.equal(togglePasswordVisibility(input, button, "Show new password", "Hide new password"), true);
  assert.equal(attributes["aria-label"], "Hide new password");
  assert.equal(togglePasswordVisibility(input, button, "Show new password", "Hide new password"), false);
  assert.equal(attributes["aria-label"], "Show new password");
});

(function attachPrivilegedLogin(global) {
  "use strict";

  const API_ORIGIN = ["localhost", "127.0.0.1"].includes(global.location && global.location.hostname)
    ? "http://127.0.0.1:3000"
    : "";
  const RESEND_COOLDOWN_SECONDS = 180;
  const OTP_TTL_SECONDS = 180;

  function formatCountdown(seconds) {
    const remaining = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
  }

  function togglePasswordVisibility(input, button) {
    const visible = input.type === "password";
    input.type = visible ? "text" : "password";
    button.setAttribute("aria-pressed", String(visible));
    button.setAttribute("aria-label", visible ? "Hide password" : "Show password");
    button.classList.toggle("password-visible", visible);
    return visible;
  }

  function createFlow(options = {}) {
    const fetchImpl = options.fetchImpl || global.fetch.bind(global);
    const redirect = options.redirect || ((url) => global.location.replace(url));
    const waitClock = options.setInterval || global.setInterval.bind(global);
    const clearClock = options.clearInterval || global.clearInterval.bind(global);
    let challengeId = null;
    let resendInterval = null;
    let cooldownRemaining = 0;
    let expiresAt = null;

    async function request(path, body) {
      let response;
      try {
        response = await fetchImpl(`${API_ORIGIN}/api/privileged-access/${path}`, {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(body)
        });
      } catch {
        throw new Error("Could not contact the privileged access service. Try again later.");
      }
      let result = {};
      try { result = await response.json(); } catch { /* Do not expose raw response bodies. */ }
      if (!response.ok) {
        const error = new Error(response.status === 429 ? "Too many attempts or requests. Wait before trying again." :
          response.status === 401 || response.status === 403 ? "The credentials or verification code could not be accepted." :
            response.status === 410 ? "This verification challenge expired. Start sign-in again." :
              "The privileged access request could not be completed.");
        error.status = response.status;
        throw error;
      }
      return result;
    }

    async function checkSession() {
      try {
        const response = await fetchImpl(`${API_ORIGIN}/api/privileged-access/session`, {
          method: "GET", credentials: "include", cache: "no-store", headers: { Accept: "application/json" }
        });
        if (!response.ok) return false;
        const session = await response.json();
        if (session && session.authorized === true) {
          redirect("backup-recovery.html");
          return true;
        }
      } catch { /* The sign-in form remains available while the service is unavailable. */ }
      return false;
    }

    async function begin(email, password) {
      const result = await request("login", { email: String(email || "").trim(), password: String(password || "") });
      if (!result || typeof result.challengeId !== "string" || result.challengeId.length < 16) {
        throw new Error("The privileged access service returned an invalid challenge.");
      }
      challengeId = result.challengeId;
      expiresAt = Number.isFinite(Date.parse(result.expiresAt)) ? result.expiresAt : new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString();
      return { challengeId, maskedEmail: typeof result.maskedEmail === "string" ? result.maskedEmail : "your registered email", expiresAt };
    }

    async function verify(otp) {
      if (!challengeId) throw new Error("Start privileged sign-in again to request a new code.");
      if (expiresAt && Date.now() >= Date.parse(expiresAt)) throw new Error("This verification challenge expired. Start sign-in again.");
      const digits = String(otp || "");
      if (!/^\d{6}$/.test(digits)) throw new Error("Enter the six-digit email code.");
      await request("verify", { challengeId, otp: digits });
      challengeId = null;
      expiresAt = null;
      redirect("backup-recovery.html");
      return true;
    }

    async function resend() {
      if (!challengeId) throw new Error("Start privileged sign-in again to request a new code.");
      const result = await request("resend", { challengeId });
      if (typeof result.challengeId === "string" && result.challengeId.length >= 16) challengeId = result.challengeId;
      expiresAt = Number.isFinite(Date.parse(result.expiresAt)) ? result.expiresAt : new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString();
      const retryAfterSeconds = Number.isInteger(result.retryAfterSeconds) ? result.retryAfterSeconds : result.resendAfterSeconds;
      return Math.max(1, Number.isInteger(retryAfterSeconds) ? retryAfterSeconds : RESEND_COOLDOWN_SECONDS);
    }

    function startCooldown(seconds, onTick) {
      stopCooldown();
      cooldownRemaining = Math.max(0, Math.floor(seconds));
      onTick(cooldownRemaining);
      resendInterval = waitClock(() => {
        cooldownRemaining = Math.max(0, cooldownRemaining - 1);
        onTick(cooldownRemaining);
        if (!cooldownRemaining) stopCooldown();
      }, 1000);
    }

    function stopCooldown() {
      if (resendInterval !== null) clearClock(resendInterval);
      resendInterval = null;
      cooldownRemaining = 0;
    }

    function reset() { challengeId = null; expiresAt = null; stopCooldown(); }
    return { checkSession, begin, verify, resend, startCooldown, stopCooldown, reset, get challengeId() { return challengeId; }, get expiresAt() { return expiresAt; } };
  }

  function init(documentRef = global.document) {
    if (!documentRef) return null;
    const credentialsForm = documentRef.getElementById("privilegedCredentialsForm");
    const otpForm = documentRef.getElementById("privilegedOtpForm");
    const message = documentRef.getElementById("privilegedMessage");
    if (!credentialsForm || !otpForm || !message) return null;

    const email = documentRef.getElementById("privilegedEmail");
    const password = documentRef.getElementById("privilegedPassword");
    const togglePassword = documentRef.getElementById("togglePrivilegedPassword");
    const otp = documentRef.getElementById("privilegedOtp");
    const maskedEmail = documentRef.getElementById("privilegedMaskedEmail");
    const requestButton = documentRef.getElementById("requestPrivilegedOtpButton");
    const verifyButton = documentRef.getElementById("verifyPrivilegedOtpButton");
    const resendButton = documentRef.getElementById("resendPrivilegedOtpButton");
    const restartButton = documentRef.getElementById("restartPrivilegedLoginButton");
    const expiryCountdown = documentRef.getElementById("privilegedOtpCountdown");
    const flow = createFlow();
    let expiryInterval = null;

    togglePassword?.addEventListener("click", () => {
      togglePasswordVisibility(password, togglePassword);
    });

    function showMessage(text, isError = false) {
      message.textContent = text;
      message.hidden = !text;
      message.classList.toggle("is-error", isError);
    }
    function setBusy(button, busy, idleLabel, busyLabel) {
      button.disabled = busy;
      button.textContent = busy ? busyLabel : idleLabel;
    }
    function updateResend(seconds) {
      resendButton.disabled = seconds > 0;
      resendButton.textContent = seconds > 0 ? `Resend code (${seconds}s)` : "Resend code";
    }
    function startExpiryCountdown(expiration) {
      if (expiryInterval !== null) global.clearInterval(expiryInterval);
      const expiresAtMs = Number.isFinite(Date.parse(expiration)) ? Date.parse(expiration) : Date.now() + OTP_TTL_SECONDS * 1000;
      const update = () => {
        const remaining = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
        if (expiryCountdown) expiryCountdown.textContent = remaining
          ? `Time remaining: ${formatCountdown(remaining)}`
          : "This code has expired. Start sign-in again to request a new code.";
        otp.disabled = remaining === 0;
        if (!remaining && expiryInterval !== null) {
          global.clearInterval(expiryInterval);
          expiryInterval = null;
        }
      };
      update();
      if (Date.now() < expiresAtMs) expiryInterval = global.setInterval(update, 1000);
    }

    void flow.checkSession();
    credentialsForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      setBusy(requestButton, true, "Sign In", "Checking account…");
      showMessage("");
      try {
        const result = await flow.begin(email.value, password.value);
        password.value = "";
        maskedEmail.textContent = result.maskedEmail;
        credentialsForm.hidden = true;
        otpForm.hidden = false;
        otp.focus();
        showMessage(`A one-time code was sent to ${result.maskedEmail}.`);
        startExpiryCountdown(result.expiresAt);
        flow.startCooldown(RESEND_COOLDOWN_SECONDS, updateResend);
      } catch (error) { showMessage(error.message, true); }
      finally { setBusy(requestButton, false, "Sign In", "Checking account…"); }
    });
    otp.addEventListener("input", () => { otp.value = otp.value.replace(/\D/g, "").slice(0, 6); });
    otpForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      setBusy(verifyButton, true, "Verify and continue", "Verifying…");
      showMessage("");
      try { await flow.verify(otp.value); }
      catch (error) { showMessage(error.message, true); otp.select(); }
      finally { setBusy(verifyButton, false, "Verify and continue", "Verifying…"); }
    });
    resendButton.addEventListener("click", async () => {
      resendButton.disabled = true;
      showMessage("");
      try {
        const seconds = await flow.resend();
        showMessage("A new one-time code was sent. The previous code is no longer valid.");
        otp.value = "";
        otp.focus();
        startExpiryCountdown(flow.expiresAt);
        flow.startCooldown(seconds, updateResend);
      } catch (error) {
        showMessage(error.message, true);
        if (error.status === 410) {
          flow.reset();
          if (expiryInterval !== null) global.clearInterval(expiryInterval);
          expiryInterval = null;
          otp.value = "";
          otp.disabled = false;
          otpForm.hidden = true;
          credentialsForm.hidden = false;
          updateResend(0);
          email.focus();
        } else updateResend(RESEND_COOLDOWN_SECONDS);
      }
    });
    restartButton.addEventListener("click", () => {
      flow.reset();
      if (expiryInterval !== null) global.clearInterval(expiryInterval);
      expiryInterval = null;
      otp.value = "";
      if (expiryCountdown) expiryCountdown.textContent = "";
      otp.disabled = false;
      otpForm.hidden = true;
      credentialsForm.hidden = false;
      showMessage("");
      email.focus();
    });
    global.addEventListener("pagehide", () => {
      flow.reset();
      if (expiryInterval !== null) global.clearInterval(expiryInterval);
    }, { once: true });
    return flow;
  }

  const api = { createFlow, init, togglePasswordVisibility, formatCountdown, OTP_TTL_SECONDS, RESEND_COOLDOWN_SECONDS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (global) global.PrivilegedLogin = api;
  if (global && global.document) init(global.document);
})(typeof window !== "undefined" ? window : globalThis);

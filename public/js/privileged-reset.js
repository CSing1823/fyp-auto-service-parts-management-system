(function attachPrivilegedReset(global) {
  "use strict";

  const API_ORIGIN = ["localhost", "127.0.0.1"].includes(global.location && global.location.hostname)
    ? "http://127.0.0.1:3000"
    : "";
  const COOLDOWN_SECONDS = 180;
  const OTP_TTL_SECONDS = 180;

  function formatCountdown(seconds) {
    const remaining = Math.max(0, Math.floor(Number(seconds) || 0));
    return `${String(Math.floor(remaining / 60)).padStart(2, "0")}:${String(remaining % 60).padStart(2, "0")}`;
  }

  function togglePasswordVisibility(input, button, showLabel, hideLabel) {
    const visible = input.type === "password";
    input.type = visible ? "text" : "password";
    button.setAttribute("aria-pressed", String(visible));
    button.setAttribute("aria-label", visible ? hideLabel : showLabel);
    button.classList.toggle("password-visible", visible);
    return visible;
  }

  function createFlow(options = {}) {
    const fetchImpl = options.fetchImpl || global.fetch.bind(global);
    const redirect = options.redirect || ((url) => global.location.replace(url));
    let challengeId = null;
    let verified = false;
    let expiresAt = null;

    async function request(action, body) {
      let response;
      try {
        response = await fetchImpl(`${API_ORIGIN}/api/privileged-access/password-reset/${action}`, {
          method: "POST",
          credentials: "include",
          cache: "no-store",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(body)
        });
      } catch {
        throw new Error("Could not contact the privileged password reset service. Try again later.");
      }
      let result = {};
      try { result = await response.json(); } catch { /* Never expose raw response content. */ }
      if (!response.ok) {
        const error = new Error(response.status === 429 ? "Too many attempts or requests. Wait before trying again." :
          response.status === 410 ? "This verification challenge expired. Request a new code." :
            response.status === 400 ? "The code or password could not be accepted. Check your details and try again." :
              "The privileged password reset request could not be completed.");
        error.status = response.status;
        throw error;
      }
      return result;
    }

    async function begin(email) {
      const result = await request("request", { email: String(email || "").trim() });
      if (!result || typeof result.challengeId !== "string" || result.challengeId.length < 16) {
        throw new Error("If the account is eligible, a verification code will be sent to its registered email.");
      }
      challengeId = result.challengeId;
      verified = false;
      expiresAt = Number.isFinite(Date.parse(result.expiresAt)) ? result.expiresAt : new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString();
      return { challengeId, maskedEmail: typeof result.maskedEmail === "string" ? result.maskedEmail : "your registered email", expiresAt };
    }

    async function resend() {
      if (!challengeId) throw new Error("Request a new verification code first.");
      const result = await request("resend", { challengeId });
      expiresAt = Number.isFinite(Date.parse(result.expiresAt)) ? result.expiresAt : new Date(Date.now() + OTP_TTL_SECONDS * 1000).toISOString();
      return Math.max(1, Number.isInteger(result.retryAfterSeconds) ? result.retryAfterSeconds : COOLDOWN_SECONDS);
    }

    async function verify(otp) {
      if (!challengeId) throw new Error("Request a new verification code first.");
      if (expiresAt && Date.now() >= Date.parse(expiresAt)) throw new Error("This verification challenge expired. Request a new code.");
      const digits = String(otp || "");
      if (!/^\d{6}$/.test(digits)) throw new Error("Enter the six-digit email code.");
      const result = await request("verify", { challengeId, otp: digits });
      if (result.verified !== true) throw new Error("The verification code could not be accepted.");
      verified = true;
      expiresAt = null;
      return true;
    }

    async function complete(newPassword, confirmPassword) {
      if (!verified) throw new Error("Verify the email code before setting a new password.");
      if (typeof newPassword !== "string" || newPassword.length < 12 || newPassword.length > 256) {
        throw new Error("Use a password between 12 and 256 characters.");
      }
      if (newPassword !== confirmPassword) throw new Error("The passwords do not match.");
      await request("complete", { newPassword, confirmPassword });
      challengeId = null;
      verified = false;
      redirect("privileged-login.html");
      return true;
    }

    function reset() {
      challengeId = null;
      verified = false;
      expiresAt = null;
    }

    return { begin, resend, verify, complete, reset, get challengeId() { return challengeId; }, get verified() { return verified; }, get expiresAt() { return expiresAt; } };
  }

  function init(documentRef = global.document) {
    if (!documentRef) return null;
    const requestForm = documentRef.getElementById("privilegedResetRequestForm");
    const otpForm = documentRef.getElementById("privilegedResetOtpForm");
    const passwordForm = documentRef.getElementById("privilegedResetPasswordForm");
    const message = documentRef.getElementById("privilegedResetMessage");
    if (!requestForm || !otpForm || !passwordForm || !message) return null;

    const email = documentRef.getElementById("privilegedResetEmail");
    const otp = documentRef.getElementById("privilegedResetOtp");
    const maskedEmail = documentRef.getElementById("privilegedResetMaskedEmail");
    const requestButton = documentRef.getElementById("sendPrivilegedResetOtpButton");
    const verifyButton = documentRef.getElementById("verifyPrivilegedResetOtpButton");
    const resendButton = documentRef.getElementById("resendPrivilegedResetOtpButton");
    const expiryCountdown = documentRef.getElementById("privilegedResetOtpCountdown");
    const newPassword = documentRef.getElementById("privilegedNewPassword");
    const confirmPassword = documentRef.getElementById("privilegedConfirmPassword");
    const completeButton = documentRef.getElementById("completePrivilegedPasswordResetButton");
    const flow = createFlow();
    let resendTimer = null;
    let expiryTimer = null;

    function showMessage(text, isError = false) {
      message.textContent = text || "";
      message.hidden = !text;
      message.classList.toggle("is-error", isError);
    }
    function setBusy(button, busy, idleLabel, busyLabel) {
      button.disabled = busy;
      button.textContent = busy ? busyLabel : idleLabel;
    }
    function setStage(stage) {
      requestForm.hidden = stage !== "request";
      otpForm.hidden = stage !== "otp";
      passwordForm.hidden = stage !== "password";
      const focusTarget = stage === "request" ? email : stage === "otp" ? otp : newPassword;
      focusTarget.focus();
    }
    function startCooldown(seconds) {
      if (resendTimer !== null) global.clearInterval(resendTimer);
      let remaining = Math.max(1, Math.floor(seconds));
      resendButton.disabled = true;
      resendButton.textContent = `Resend code (${remaining}s)`;
      resendTimer = global.setInterval(() => {
        remaining -= 1;
        if (remaining <= 0) {
          global.clearInterval(resendTimer);
          resendTimer = null;
          resendButton.disabled = false;
          resendButton.textContent = "Resend code";
        } else {
          resendButton.textContent = `Resend code (${remaining}s)`;
        }
      }, 1000);
    }
    function startExpiryCountdown(expiration) {
      if (expiryTimer !== null) global.clearInterval(expiryTimer);
      const expiresAtMs = Number.isFinite(Date.parse(expiration)) ? Date.parse(expiration) : Date.now() + OTP_TTL_SECONDS * 1000;
      const update = () => {
        const remaining = Math.max(0, Math.ceil((expiresAtMs - Date.now()) / 1000));
        if (expiryCountdown) expiryCountdown.textContent = remaining
          ? `Time remaining: ${formatCountdown(remaining)}`
          : "This code has expired. Request a new code to continue.";
        otp.disabled = remaining === 0;
        if (!remaining && expiryTimer !== null) {
          global.clearInterval(expiryTimer);
          expiryTimer = null;
        }
      };
      update();
      if (Date.now() < expiresAtMs) expiryTimer = global.setInterval(update, 1000);
    }
    function bindPasswordToggle(id, input) {
      const button = documentRef.getElementById(id);
      button?.addEventListener("click", () => {
        const isNewPassword = id === "togglePrivilegedNewPassword";
        togglePasswordVisibility(input, button,
          isNewPassword ? "Show new password" : "Show confirmation password",
          isNewPassword ? "Hide new password" : "Hide confirmation password");
      });
    }

    bindPasswordToggle("togglePrivilegedNewPassword", newPassword);
    bindPasswordToggle("togglePrivilegedConfirmPassword", confirmPassword);

    requestForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      setBusy(requestButton, true, "Send Email Code", "Sending code…");
      showMessage("");
      try {
        const result = await flow.begin(email.value);
        maskedEmail.textContent = result.maskedEmail;
        setStage("otp");
        showMessage("If the account is eligible, a verification code has been sent.");
        startExpiryCountdown(result.expiresAt);
        startCooldown(COOLDOWN_SECONDS);
      } catch (error) {
        showMessage(error.message, true);
      } finally {
        setBusy(requestButton, false, "Send Email Code", "Sending code…");
      }
    });

    otp.addEventListener("input", () => { otp.value = otp.value.replace(/\D/g, "").slice(0, 6); });
    otpForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      setBusy(verifyButton, true, "Verify Email Code", "Verifying…");
      showMessage("");
      try {
        await flow.verify(otp.value);
        if (expiryTimer !== null) global.clearInterval(expiryTimer);
        expiryTimer = null;
        otp.value = "";
        setStage("password");
        showMessage("Email verified. Choose a new password.");
      } catch (error) {
        showMessage(error.message, true);
        otp.select();
      } finally {
        setBusy(verifyButton, false, "Verify Email Code", "Verifying…");
      }
    });

    resendButton.addEventListener("click", async () => {
      resendButton.disabled = true;
      showMessage("");
      try {
        const seconds = await flow.resend();
        otp.value = "";
        startExpiryCountdown(flow.expiresAt);
        showMessage("A new code was sent. The previous code is no longer valid.");
        startCooldown(seconds);
      } catch (error) {
        showMessage(error.message, true);
        if (error.status === 410) {
          flow.reset();
          if (expiryTimer !== null) global.clearInterval(expiryTimer);
          expiryTimer = null;
          if (resendTimer !== null) global.clearInterval(resendTimer);
          resendTimer = null;
          resendButton.disabled = true;
          resendButton.textContent = "Resend code (180s)";
          otp.value = "";
          otp.disabled = false;
          setStage("request");
        } else startCooldown(COOLDOWN_SECONDS);
      }
    });

    passwordForm.addEventListener("submit", async (event) => {
      event.preventDefault();
      setBusy(completeButton, true, "Reset Password", "Updating password…");
      showMessage("");
      try {
        await flow.complete(newPassword.value, confirmPassword.value);
        newPassword.value = "";
        confirmPassword.value = "";
        showMessage("Password updated. Sign in with your new password.");
      } catch (error) {
        showMessage(error.message, true);
      } finally {
        setBusy(completeButton, false, "Reset Password", "Updating password…");
      }
    });

    global.addEventListener("pagehide", () => {
      flow.reset();
      newPassword.value = "";
      confirmPassword.value = "";
      if (resendTimer !== null) global.clearInterval(resendTimer);
      if (expiryTimer !== null) global.clearInterval(expiryTimer);
    }, { once: true });
    return flow;
  }

  const api = { createFlow, init, togglePasswordVisibility, formatCountdown, OTP_TTL_SECONDS, COOLDOWN_SECONDS };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (global) global.PrivilegedReset = api;
  if (global && global.document) init(global.document);
})(typeof window !== "undefined" ? window : globalThis);

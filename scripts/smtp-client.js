"use strict";

const tls = require("tls");

const DEFAULT_DEADLINE_MS = 15000;

function encodeSmtpLine(value) {
  return Buffer.from(String(value), "utf8").toString("base64");
}

// Never log commands, credentials or message bodies: only the socket error code/message.
function describeSocketError(err) {
  const code = err && err.code ? String(err.code) : "UNKNOWN";
  const message = err && err.message ? String(err.message).slice(0, 200) : "no message";
  return `${code}: ${message}`;
}

function createSmtpClient({
  host,
  port,
  user,
  pass,
  from,
  deadlineMs = DEFAULT_DEADLINE_MS,
  connect = tls.connect,
  logger = console
}) {
  function openSession() {
    const socket = connect({ host, port, servername: host });
    const session = { socket, error: null, pending: null, closed: false, quitAcknowledged: false, closing: false };

    const fail = (err) => {
      if (!session.error) session.error = err;
      const pending = session.pending;
      session.pending = null;
      if (pending) pending(session.error);
    };

    // Persistent listener: an 'error' with no listener would crash the process.
    socket.on("error", (err) => {
      if (session.quitAcknowledged || session.closing) {
        logger.warn(`SMTP connection error after QUIT ignored (${describeSocketError(err)}).`);
        return;
      }
      logger.error(`SMTP connection error (${describeSocketError(err)}).`);
      fail(err);
    });

    const closed = new Promise((resolve) => {
      socket.once("close", () => {
        session.closed = true;
        if (!session.quitAcknowledged) fail(new Error("SMTP closed before responding."));
        resolve();
      });
    });

    const timer = setTimeout(() => {
      socket.destroy(new Error("SMTP connection deadline exceeded."));
    }, deadlineMs);

    let closePromise = null;
    session.close = () => {
      if (closePromise) return closePromise;
      session.closing = true;
      clearTimeout(timer);
      closePromise = (async () => {
        try {
          if (!socket.destroyed) socket.destroy();
        } catch (err) {
          logger.warn(`SMTP socket destroy failed (${describeSocketError(err)}).`);
        }
        await closed;
      })();
      return closePromise;
    };

    return session;
  }

  function sendCommand(session, command, expectedCodes) {
    return new Promise((resolve, reject) => {
      if (session.error) {
        reject(session.error);
        return;
      }
      if (session.closed) {
        reject(new Error("SMTP closed before responding."));
        return;
      }

      const { socket } = session;
      let response = "";

      const detach = () => {
        socket.off("data", onData);
        session.pending = null;
      };

      const onData = (chunk) => {
        response += chunk.toString("utf8");
        const lines = response.trimEnd().split(/\r?\n/);
        const lastLine = lines[lines.length - 1] || "";

        if (!/^\d{3} /.test(lastLine)) {
          return;
        }

        detach();

        const statusCode = Number(lastLine.slice(0, 3));
        if (!expectedCodes.includes(statusCode)) {
          reject(new Error(`SMTP command failed: ${lastLine}`));
          return;
        }

        if (command === "QUIT") session.quitAcknowledged = true;
        resolve(response);
      };

      session.pending = (err) => {
        socket.off("data", onData);
        reject(err);
      };
      socket.on("data", onData);

      if (command) {
        socket.write(`${command}\r\n`);
      }
    });
  }

  async function sendSmtpMessage(to, subject, bodyLines) {
    const message = [
      `From: Chai Huah Auto Parts & Service <${from}>`,
      `To: ${to}`,
      `Subject: ${subject}`,
      "MIME-Version: 1.0",
      "Content-Type: text/plain; charset=UTF-8",
      "",
      ...bodyLines
    ].join("\r\n");

    const session = openSession();
    try {
      await sendCommand(session, null, [220]);
      await sendCommand(session, "EHLO localhost", [250]);
      await sendCommand(session, "AUTH LOGIN", [334]);
      await sendCommand(session, encodeSmtpLine(user), [334]);
      await sendCommand(session, encodeSmtpLine(pass), [235]);
      await sendCommand(session, `MAIL FROM:<${from}>`, [250]);
      await sendCommand(session, `RCPT TO:<${to}>`, [250, 251]);
      await sendCommand(session, "DATA", [354]);
      await sendCommand(session, `${message}\r\n.`, [250]);
      await sendCommand(session, "QUIT", [221]);
    } finally {
      await session.close();
    }
  }

  return { sendSmtpMessage };
}

module.exports = { createSmtpClient, encodeSmtpLine, DEFAULT_DEADLINE_MS };

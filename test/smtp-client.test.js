"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { once } = require("node:events");
const { createSmtpClient } = require("../scripts/smtp-client");

const SECRET_PASS = "super-secret-smtp-pass";
const OTP = "493817";

// Fake SMTP server. `script(command, socket)` returns a reply line, or performs an action itself.
async function startFakeSmtp(script) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    socket.write("220 fake.smtp ready\r\n");
    let buffer = "";
    let inData = false;
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let idx;
      while ((idx = buffer.indexOf("\r\n")) !== -1) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        if (inData) {
          if (line === ".") {
            inData = false;
            respond("<END-OF-DATA>");
          }
          continue;
        }
        if (line === "DATA") inData = true;
        respond(line);
      }
    });
    function respond(command) {
      if (socket.destroyed) return;
      const reply = script(command, socket);
      if (typeof reply === "string" && !socket.destroyed) socket.write(`${reply}\r\n`);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: server.address().port,
    async stop() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  };
}

function happyReply(command) {
  if (command.startsWith("EHLO")) return "250 fake.smtp";
  if (command === "AUTH LOGIN") return "334 VXNlcm5hbWU6";
  if (command === "DATA") return "354 go ahead";
  if (command === "<END-OF-DATA>") return "250 queued";
  if (command === "QUIT") return "221 bye";
  if (command.startsWith("MAIL FROM") || command.startsWith("RCPT TO")) return "250 ok";
  // base64 username then password
  return command === Buffer.from(SECRET_PASS).toString("base64") ? "235 authenticated" : "334 UGFzc3dvcmQ6";
}

function makeClient(port, logs, overrides = {}) {
  const record = (level) => (msg) => logs.push({ level, msg: String(msg) });
  return createSmtpClient({
    host: "127.0.0.1",
    port,
    user: "sender@example.test",
    pass: SECRET_PASS,
    from: "sender@example.test",
    connect: ({ host, port: p }) => net.connect({ host, port: p }),
    logger: { error: record("error"), warn: record("warn") },
    ...overrides
  });
}

function assertLogsSanitized(logs) {
  for (const { msg } of logs) {
    assert.ok(!msg.includes(SECRET_PASS), "log leaked SMTP password");
    assert.ok(!msg.includes(Buffer.from(SECRET_PASS).toString("base64")), "log leaked encoded password");
    assert.ok(!msg.includes(OTP), "log leaked OTP");
  }
}

test("rejects (does not crash) when the server resets the connection mid-session", async () => {
  const fake = await startFakeSmtp((command, socket) => {
    if (command === "AUTH LOGIN") {
      socket.resetAndDestroy();
      return undefined;
    }
    return happyReply(command);
  });
  const logs = [];
  try {
    const { sendSmtpMessage } = makeClient(fake.port, logs);
    await assert.rejects(sendSmtpMessage("to@example.test", "Subject", ["code", OTP]));
    assertLogsSanitized(logs);
  } finally {
    await fake.stop();
  }
});

test("rejects when the server resets between commands (no command pending)", async () => {
  const fake = await startFakeSmtp((command, socket) => {
    if (command.startsWith("EHLO")) {
      socket.write("250 fake.smtp\r\n");
      // Reset immediately after replying, before/while the client sends its next command.
      setImmediate(() => socket.resetAndDestroy());
      return undefined;
    }
    if (command === "AUTH LOGIN") return undefined; // never answer; the reset wins
    return happyReply(command);
  });
  const logs = [];
  try {
    const { sendSmtpMessage } = makeClient(fake.port, logs);
    await assert.rejects(sendSmtpMessage("to@example.test", "Subject", ["code", OTP]));
    assertLogsSanitized(logs);
  } finally {
    await fake.stop();
  }
});

test("resolves and logs (ignores) an ECONNRESET that arrives after QUIT is acknowledged", async () => {
  const fake = await startFakeSmtp((command, socket) => {
    if (command === "QUIT") {
      socket.write("221 bye\r\n");
      setTimeout(() => { if (!socket.destroyed) socket.resetAndDestroy(); }, 20);
      return undefined;
    }
    return happyReply(command);
  });
  const logs = [];
  try {
    const { sendSmtpMessage } = makeClient(fake.port, logs, {
      // Deliver a reset right after the 221 is parsed, before the client closes the socket.
      connect: ({ host, port }) => {
        const socket = net.connect({ host, port });
        socket.on("data", (chunk) => {
          if (chunk.toString("utf8").startsWith("221")) {
            process.nextTick(() => socket.emit("error", Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })));
          }
        });
        return socket;
      }
    });
    await sendSmtpMessage("to@example.test", "Subject", ["code", OTP]);
    assert.equal(logs.filter((entry) => entry.level === "error").length, 0);
    assert.ok(logs.some((entry) => entry.level === "warn" && /after QUIT ignored \(ECONNRESET/.test(entry.msg)));
    assertLogsSanitized(logs);
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    await fake.stop();
  }
});

test("a reset racing the QUIT reply settles the promise without crashing", async () => {
  const fake = await startFakeSmtp((command, socket) => {
    if (command === "QUIT") {
      socket.write("221 bye\r\n");
      socket.resetAndDestroy();
      return undefined;
    }
    return happyReply(command);
  });
  const logs = [];
  try {
    const { sendSmtpMessage } = makeClient(fake.port, logs);
    // On some platforms the RST discards the unread 221 (reject); otherwise it resolves.
    await sendSmtpMessage("to@example.test", "Subject", ["code", OTP]).catch((err) => {
      assert.match(String(err.code || err.message), /ECONNRESET|closed before responding/);
    });
    assertLogsSanitized(logs);
    await new Promise((resolve) => setTimeout(resolve, 100));
  } finally {
    await fake.stop();
  }
});

test("rejects when the server closes before responding", async () => {
  const fake = await startFakeSmtp((command, socket) => {
    if (command.startsWith("MAIL FROM")) {
      socket.end();
      return undefined;
    }
    return happyReply(command);
  });
  try {
    const { sendSmtpMessage } = makeClient(fake.port, []);
    await assert.rejects(sendSmtpMessage("to@example.test", "Subject", ["x"]), /closed before responding/);
  } finally {
    await fake.stop();
  }
});

test("enforces the connection deadline when the server stalls", async () => {
  const fake = await startFakeSmtp((command) => (command.startsWith("EHLO") ? undefined : happyReply(command)));
  const logs = [];
  try {
    const { sendSmtpMessage } = makeClient(fake.port, logs, { deadlineMs: 200 });
    await assert.rejects(sendSmtpMessage("to@example.test", "Subject", ["x"]), /deadline exceeded/);
  } finally {
    await fake.stop();
  }
});

test("sends the exact message headers and body", async () => {
  let dataPayload = "";
  const fake = await startFakeSmtp((command, socket) => {
    if (command === "DATA") {
      socket.on("data", (chunk) => { dataPayload += chunk.toString("utf8"); });
    }
    return happyReply(command);
  });
  try {
    const { sendSmtpMessage } = makeClient(fake.port, []);
    await sendSmtpMessage("to@example.test", "Password reset OTP", ["Your password reset OTP is:", "", OTP]);
    assert.match(dataPayload, /^From: Chai Huah Auto Parts & Service <sender@example\.test>\r\nTo: to@example\.test\r\nSubject: Password reset OTP\r\nMIME-Version: 1\.0\r\nContent-Type: text\/plain; charset=UTF-8\r\n\r\nYour password reset OTP is:\r\n\r\n493817\r\n\.\r\n/);
  } finally {
    await fake.stop();
  }
});

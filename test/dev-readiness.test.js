"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  FRONTEND_ORIGIN,
  BACKEND_HOST,
  DEVELOPMENT_FLAG,
  isLocalDevelopmentEnvironment,
  isLocalDevelopmentReadinessRequest,
  localDevelopmentReadinessResponse
} = require("../scripts/dev-readiness");

const localEnvironment = {
  NODE_ENV: "development",
  [DEVELOPMENT_FLAG]: "true"
};

function request(overrides = {}) {
  return {
    method: "GET",
    socket: { remoteAddress: "127.0.0.1" },
    headers: { host: BACKEND_HOST, origin: FRONTEND_ORIGIN },
    ...overrides
  };
}

test("readiness is enabled only by the exact local development opt-in", () => {
  assert.equal(isLocalDevelopmentEnvironment(localEnvironment), true);
  assert.equal(isLocalDevelopmentEnvironment({ ...localEnvironment, NODE_ENV: "production" }), false);
  assert.equal(isLocalDevelopmentEnvironment({ ...localEnvironment, VERCEL: "1" }), false);
  assert.equal(isLocalDevelopmentEnvironment({ ...localEnvironment, VERCEL_ENV: "preview" }), false);
  assert.equal(isLocalDevelopmentEnvironment({ NODE_ENV: "development" }), false);
  assert.equal(isLocalDevelopmentEnvironment({ ...localEnvironment, [DEVELOPMENT_FLAG]: "True" }), false);
  assert.equal(isLocalDevelopmentReadinessRequest(request(), localEnvironment, false), false);
});

test("readiness requires GET from loopback with the exact local backend Host and frontend Origin", () => {
  assert.equal(isLocalDevelopmentReadinessRequest(request(), localEnvironment), true);
  for (const candidate of [
    request({ method: "POST" }),
    request({ socket: { remoteAddress: "192.0.2.1" } }),
    request({ socket: { remoteAddress: "::ffff:192.0.2.1" } }),
    request({ headers: { host: "localhost:3000", origin: FRONTEND_ORIGIN } }),
    request({ headers: { host: "127.0.0.1:3001", origin: FRONTEND_ORIGIN } }),
    request({ headers: { host: BACKEND_HOST, origin: "http://localhost:5501" } }),
    request({ headers: { host: BACKEND_HOST } })
  ]) assert.equal(isLocalDevelopmentReadinessRequest(candidate, localEnvironment), false);
});

test("readiness withholds the instance ID until MongoDB is ready", () => {
  const notReady = localDevelopmentReadinessResponse({
    request: request(), environment: localEnvironment, instanceId: "instance-one", mongoReady: false
  });
  assert.deepEqual(notReady, { statusCode: 503, body: { available: true, ready: false } });

  const ready = localDevelopmentReadinessResponse({
    request: request(), environment: localEnvironment, instanceId: "instance-one", mongoReady: true
  });
  assert.deepEqual(ready, {
    statusCode: 200,
    body: { available: true, ready: true, instanceId: "instance-one" }
  });
});

test("production, hosted, and untrusted requests receive unavailable without an instance ID", () => {
  for (const environment of [
    { ...localEnvironment, NODE_ENV: "production" },
    { ...localEnvironment, VERCEL: "1" },
    { ...localEnvironment, VERCEL_ENV: "preview" },
    { NODE_ENV: "development" }
  ]) {
    const result = localDevelopmentReadinessResponse({
      request: request(), environment, instanceId: "instance-secret", mongoReady: true
    });
    assert.deepEqual(result, { statusCode: 404, body: { available: false } });
    assert.equal("instanceId" in result.body, false);
  }
  const untrusted = localDevelopmentReadinessResponse({
    request: request({ headers: { host: BACKEND_HOST, origin: "http://evil.example" } }),
    environment: localEnvironment,
    instanceId: "instance-secret",
    mongoReady: true
  });
  assert.deepEqual(untrusted, { statusCode: 404, body: { available: false } });
});

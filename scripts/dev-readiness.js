"use strict";

const FRONTEND_ORIGIN = "http://127.0.0.1:5501";
const BACKEND_HOST = "127.0.0.1:3000";
const DEVELOPMENT_FLAG = "FYP_LOCAL_BACKUP_DEVELOPMENT_MODE";

function isLocalDevelopmentEnvironment(environment = process.env) {
  return String(environment.NODE_ENV || "").toLowerCase() === "development" &&
    environment[DEVELOPMENT_FLAG] === "true" &&
    !environment.VERCEL && !environment.VERCEL_ENV;
}

function isLoopbackRequest(request) {
  return request && request.socket &&
    ["127.0.0.1", "::ffff:127.0.0.1"].includes(request.socket.remoteAddress);
}

function isLocalDevelopmentReadinessRequest(request, environment = process.env, developmentMode = isLocalDevelopmentEnvironment(environment)) {
  if (!developmentMode || !isLocalDevelopmentEnvironment(environment) || !request || request.method !== "GET" || !isLoopbackRequest(request)) {
    return false;
  }
  const headers = request.headers || {};
  return headers.host === BACKEND_HOST && headers.origin === FRONTEND_ORIGIN;
}

function localDevelopmentReadinessResponse({ request, environment, developmentMode, instanceId, mongoReady }) {
  if (!isLocalDevelopmentReadinessRequest(request, environment, developmentMode)) {
    return { statusCode: 404, body: { available: false } };
  }
  if (mongoReady !== true) {
    return { statusCode: 503, body: { available: true, ready: false } };
  }
  return { statusCode: 200, body: { available: true, ready: true, instanceId } };
}

module.exports = {
  FRONTEND_ORIGIN,
  BACKEND_HOST,
  DEVELOPMENT_FLAG,
  isLocalDevelopmentEnvironment,
  isLocalDevelopmentReadinessRequest,
  localDevelopmentReadinessResponse
};

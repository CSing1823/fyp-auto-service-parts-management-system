"use strict";

const { JOBS, jobId } = require("./production-restore-engine");

const PREVIEWS = "productionRestorePreviews";

async function publishPreview({ gate, control, operation, staged, intent }) {
  const _id = jobId(operation);
  const preview = {
    _id, operationId: operation.id, epoch: operation.epoch,
    destination: intent.destination, action: intent.action, planDigest: intent.planDigest,
    archive: { filename: staged.archive.filename, sha256: staged.archive.sha256 },
    collections: staged.plan.entries.map(({ name, action, count }) => {
      const target = intent.targets.find((entry) => entry.name === name);
      return target ? { name, action, count } :
        { name, action: action === "preserve-absent" ? action : "preserve-scope" };
    }),
    excluded: staged.plan.excludedArchiveCollections.map(({ name, classification }) => ({ name, classification })),
    publishedAt: new Date()
  };
  await gate.withExecutionWrite(operation, async (session) => {
    if (await control.collection(JOBS).findOne({ _id }, { session, projection: { _id: 1 } })) {
      throw new Error("The recovery job was already claimed.");
    }
    await control.collection(PREVIEWS).replaceOne({ _id }, preview, { upsert: true, session });
  });
  return preview;
}

async function assertPublishedHandoff({ control, operation, staged, intent, expectedDigest, session }) {
  if (!/^[a-f0-9]{64}$/.test(expectedDigest || "") || intent.planDigest !== expectedDigest) {
    throw new Error("The staged plan differs from the reviewed dashboard handoff.");
  }
  const preview = await control.collection(PREVIEWS).findOne({
    _id: jobId(operation), operationId: operation.id, epoch: operation.epoch,
    destination: intent.destination, action: intent.action, planDigest: expectedDigest,
    "archive.filename": staged.archive.filename, "archive.sha256": intent.archiveSha256
  }, { session, projection: { _id: 1 } });
  if (!preview) throw new Error("The published dashboard handoff has changed or expired.");
}

module.exports = { PREVIEWS, publishPreview, assertPublishedHandoff };

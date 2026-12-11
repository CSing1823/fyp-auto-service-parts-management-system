"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DATABASE_NAME, validateRestoreTarget, buildRestoreArgs, validateManifest, validateGzipFile, resolveRestoreUri, cleanupStaleCredentialDirs } = require("./backup-lib");
const { scopedLocalEnabled, SCOPED_SOURCE_IDENTITY_URI, SCOPED_RESTORE_URI } = require("./scoped-local-credentials");

const ROOT = path.resolve(__dirname, "..");
const BACKUP_DIR = path.join(ROOT, "backups");
const DEFAULT_TARGET = "fyp_restore_test";

function loadMongoUri(variableName = "MONGODB_URI") {
  if (process.env[variableName]) return process.env[variableName];
  const envPath = path.join(ROOT, ".env");
  if (!fs.existsSync(envPath)) return "";
  const pattern = new RegExp(`^\\s*${variableName}\\s*=`);
  const line = fs.readFileSync(envPath, "utf8").split(/\r?\n/).find((row) => pattern.test(row));
  if (!line) return "";
  let value = line.slice(line.indexOf("=") + 1).trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) value = value.slice(1, -1);
  return value;
}

function run(executable, args, options = {}) {
  const result = spawnSync(executable, args, { encoding: "utf8", windowsHide: true, ...options });
  if (result.error) throw new Error(`${path.basename(executable)} could not be started (${result.error.code || "process error"}).`);
  if (result.status !== 0) throw new Error(`${path.basename(executable)} failed with exit code ${result.status}.`);
  return `${result.stdout || ""}${result.stderr || ""}`;
}

function configuredRestoreUri(environment = process.env, readLegacy = loadMongoUri) {
  if (scopedLocalEnabled(environment)) {
    if (environment.MONGODB_URI !== SCOPED_SOURCE_IDENTITY_URI ||
        environment.MONGODB_RESTORE_URI !== SCOPED_RESTORE_URI) {
      throw new Error("Scoped Local Restore requires the credential-free source marker and fixed validation destination.");
    }
    return resolveRestoreUri(environment);
  }
  return resolveRestoreUri({
    MONGODB_URI: environment.MONGODB_URI || readLegacy(),
    MONGODB_RESTORE_URI: environment.MONGODB_RESTORE_URI || readLegacy("MONGODB_RESTORE_URI")
  });
}

function createConfig(uri) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const directory = fs.mkdtempSync(path.join(BACKUP_DIR, ".mongo-restore-"));
  const configPath = path.join(directory, "mongotools.yml");
  try {
    if (process.platform === "win32") {
      const identity = run("whoami", []).trim();
      const acl = spawnSync("icacls", [directory, "/inheritance:r", "/grant:r", `${identity}:(OI)(CI)F`], { encoding: "utf8", windowsHide: true });
      if (acl.error || acl.status !== 0) throw new Error("Could not restrict temporary MongoDB credential file permissions.");
    }
    fs.writeFileSync(configPath, `uri: ${JSON.stringify(uri)}\n`, { flag: "wx", mode: 0o600 });
    return { directory, configPath };
  } catch (error) {
    fs.rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

function parseArgs(argv) {
  const values = { target: DEFAULT_TARGET };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (["--archive", "--target", "--confirm-target", "--confirm-restore"].includes(arg)) {
      if (!argv[index + 1]) throw new Error(`Missing value for ${arg}.`);
      values[arg.slice(2).replace(/-([a-z])/g, (_, letter) => letter.toUpperCase())] = argv[++index];
    } else if (arg === "--help") {
      values.help = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return values;
}

async function preflight(archivePath, target) {
  if (!archivePath) throw new Error("Provide --archive <path>.");
  const resolved = path.resolve(archivePath);
  if (!fs.existsSync(resolved) || !fs.statSync(resolved).isFile()) throw new Error("Selected archive does not exist or is not a file.");
  if (fs.statSync(resolved).size <= 0) throw new Error("Selected archive is empty.");
  const manifestPath = `${resolved}.json`;
  if (!fs.existsSync(manifestPath)) throw new Error("Backup manifest is missing; refusing restore.");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (!validateManifest(manifest, path.basename(resolved), fs.statSync(resolved).size)) throw new Error("Backup manifest does not validate against the archive.");
  const gzipValidation = await validateGzipFile(resolved);
  return { archivePath: resolved, target: validateRestoreTarget(target), manifest, gzipValidation };
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log("Usage: node scripts/restore-database.js --archive <file> [--target fyp_restore_test] --confirm-target <target> --confirm-restore \"RESTORE <target>\"");
    return;
  }
  const checked = await preflight(options.archive, options.target);
  if (options.confirmTarget !== checked.target) throw new Error("Confirmation target must exactly match --target.");
  if (options.confirmRestore !== `RESTORE ${checked.target}`) throw new Error(`Destructive restore confirmation must exactly equal: RESTORE ${checked.target}`);
  const uri = configuredRestoreUri();

  console.log(`WARNING: --drop replaces collections in target database '${checked.target}' that are present in this archive.`);
  console.log(`Source namespace: ${DATABASE_NAME}.*; production database target is forbidden.`);
  cleanupStaleCredentialDirs(BACKUP_DIR);
  const config = createConfig(uri);
  try {
    run("mongorestore", ["--config", config.configPath, "--stopOnError", ...buildRestoreArgs(checked.archivePath, checked.target)]);
    console.log(`Restore completed to '${checked.target}'. Verify counts and indexes before using the database.`);
  } finally {
    fs.rmSync(config.directory, { recursive: true, force: true });
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`Restore stopped: ${String(error.message).replace(/mongodb(?:\+srv)?:\/\/[^\s"']+/gi, "[REDACTED_MONGODB_URI]")}`);
    process.exitCode = 1;
  });
}

module.exports = { parseArgs, preflight, configuredRestoreUri, DEFAULT_TARGET };

"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const LIVE_MODULE_ROOT = "/home/pi/MagicMirror/modules/MMM-Fintech";

function loadKey(keyPath) {
  const rawBuf = fs.readFileSync(keyPath);
  const rawStr = rawBuf.toString("utf8").trim();

  if (/^[0-9a-fA-F]{64}$/.test(rawStr)) {
    return Buffer.from(rawStr, "hex");
  }

  try {
    const b64 = Buffer.from(rawStr, "base64");
    if (b64.length === 32) {
      return b64;
    }
  } catch (_) {}

  if (rawBuf.length === 32) {
    return rawBuf;
  }

  throw new Error("Invalid key format in " + keyPath);
}

function decryptCredentials(encPath, key) {
  const payload = JSON.parse(fs.readFileSync(encPath, "utf8"));
  const iv = Buffer.from(payload.iv, "base64");
  const tag = Buffer.from(payload.tag, "base64");
  const data = Buffer.from(payload.data, "base64");
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(data), decipher.final()]);
  return JSON.parse(plain.toString("utf8"));
}

function findFirstExisting(paths) {
  for (let i = 0; i < paths.length; i += 1) {
    if (paths[i] && fs.existsSync(paths[i])) {
      return paths[i];
    }
  }
  return null;
}

function resolveModuleRoot(explicitRoot) {
  const candidates = [
    explicitRoot,
    process.env.MMM_FINTECH_MODULE_PATH,
    path.resolve(__dirname, ".."),
    LIVE_MODULE_ROOT,
  ].filter(Boolean);

  for (let i = 0; i < candidates.length; i += 1) {
    const root = candidates[i];
    if (fs.existsSync(path.join(root, "snaptrade-credentials.enc"))) {
      return root;
    }
  }

  throw new Error("Could not find MMM-Fintech module root with snaptrade-credentials.enc");
}

function loadSnaptradeSdk(moduleRoot) {
  const sdkPath = findFirstExisting([
    path.join(moduleRoot, "node_modules", "snaptrade-typescript-sdk"),
    path.join(LIVE_MODULE_ROOT, "node_modules", "snaptrade-typescript-sdk"),
  ]);

  if (!sdkPath) {
    throw new Error("Could not find snaptrade-typescript-sdk in local MMM-Fintech installs");
  }

  return require(sdkPath);
}

function createClient(explicitRoot) {
  const moduleRoot = resolveModuleRoot(explicitRoot);
  const keyPath = path.join(os.homedir(), ".mmm-fintech-key");
  const encPath = path.join(moduleRoot, "snaptrade-credentials.enc");
  const key = loadKey(keyPath);
  const credentials = decryptCredentials(encPath, key);
  const { Snaptrade, SnaptradeAuth } = loadSnaptradeSdk(moduleRoot);
  const client = new Snaptrade({
    auth: SnaptradeAuth.commercialApiKey({
      clientId: credentials.clientId,
      consumerKey: credentials.consumerKey,
    }),
  });

  return {
    client,
    credentials,
    moduleRoot,
    keyPath,
    encPath,
  };
}

function parseArgs(argv) {
  const out = { _: [] };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) {
      out._.push(arg);
      continue;
    }

    const key = arg.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith("--")) {
      out[key] = true;
      continue;
    }

    out[key] = next;
    i += 1;
  }

  return out;
}

function maskValue(value) {
  if (!value || typeof value !== "string") {
    return value;
  }
  if (value.length <= 8) {
    return value;
  }
  return value.slice(0, 4) + "..." + value.slice(-4);
}

module.exports = {
  LIVE_MODULE_ROOT,
  createClient,
  maskValue,
  parseArgs,
  resolveModuleRoot,
};

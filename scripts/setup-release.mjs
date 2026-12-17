#!/usr/bin/env node
// Sets the secrets .github/workflows/release.yml signs with, and the public key installed
// copies check updates against. Secret values go to `gh` on stdin and are never printed.
//
//   node scripts/setup-release.mjs --cert <developerID_application.cer> --key <AuthKey_ID.p8> --issuer <uuid>
//
// The certificate's private key has to be in this Mac's keychain, which it is when Keychain Access
// made the certificate request.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const REPO = "jesseditson/patch-review";
const TEAM = "9E22QU7D5A";
const ROOT = new URL("..", import.meta.url);
const CONFIG = new URL("src-tauri/tauri.conf.json", ROOT);
const UPDATER_KEY = join(homedir(), ".tauri", "patch-review.key");

process.umask(0o077);
process.on("uncaughtException", (e) => {
  console.error(e.message);
  process.exit(1);
});

function run(command, args, { input, env, cwd } = {}) {
  const result = spawnSync(command, args, { input, cwd, env: { ...process.env, ...env } });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`${command} ${args[0]} failed:\n${result.stderr.toString() || result.stdout}`);
  }
  return result.stdout;
}

function signingIdentity(path) {
  const about = run("/usr/bin/openssl", ["x509", "-inform", "DER", "-in", path, "-noout", "-subject", "-enddate"])
    .toString()
    .trim();
  if (!about.includes("Developer ID Application") || !about.includes(TEAM)) {
    throw new Error(`${path} is not a Developer ID Application certificate for team ${TEAM}:\n${about}`);
  }
  console.log(`${about}\nmacOS will ask for your login password to let the signing key out of the keychain.`);
  const password = randomBytes(24).toString("base64url");
  const p12 = run("xcrun", ["swift", fileURLToPath(new URL("scripts/export-identity.swift", ROOT)), path], {
    env: { P12_PASSWORD: password },
  });
  return { p12: p12.toString("base64"), password };
}

function updaterKeys() {
  if (!existsSync(UPDATER_KEY)) {
    run("npx", ["tauri", "signer", "generate", "--ci", "--password", "", "--write-keys", UPDATER_KEY], {
      cwd: ROOT,
    });
    console.log(`Made ${UPDATER_KEY}. Back it up: installed copies only accept updates signed with it.`);
  }
  return {
    privateKey: readFileSync(UPDATER_KEY, "utf8").trim(),
    publicKey: readFileSync(`${UPDATER_KEY}.pub`, "utf8").trim(),
  };
}

const { values } = parseArgs({
  options: { cert: { type: "string" }, key: { type: "string" }, issuer: { type: "string" } },
});
const keyId = /^AuthKey_(\w+)\.p8$/.exec(basename(values.key ?? ""))?.[1];
if (!values.cert || !keyId || !values.issuer) {
  throw new Error(
    "Usage: node scripts/setup-release.mjs --cert <developerID_application.cer> --key <AuthKey_ID.p8> --issuer <uuid>",
  );
}

const { p12, password } = signingIdentity(values.cert);
run("xcrun", ["notarytool", "history", "--key", values.key, "--key-id", keyId, "--issuer", values.issuer]);
console.log("Apple accepts the API key for notarizing.");

const { privateKey, publicKey } = updaterKeys();
const config = readFileSync(CONFIG, "utf8");
writeFileSync(CONFIG, config.replace(/"pubkey": "[^"]*"/, `"pubkey": "${publicKey}"`));

const secrets = {
  APPLE_CERTIFICATE: p12,
  APPLE_CERTIFICATE_PASSWORD: password,
  APPLE_API_KEY: keyId,
  APPLE_API_KEY_P8: readFileSync(values.key, "utf8"),
  APPLE_API_ISSUER: values.issuer,
  TAURI_SIGNING_PRIVATE_KEY: privateKey,
};
for (const [name, value] of Object.entries(secrets)) {
  run("gh", ["secret", "set", name, "--repo", REPO], { input: value });
  console.log(`Set ${name}`);
}
console.log("Commit src-tauri/tauri.conf.json, then release with `npm version minor`.");

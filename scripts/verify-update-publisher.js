#!/usr/bin/env node
// Fails a release whose packaged app-update.yml names no publisherName, or the
// wrong one. electron-updater checks a downloaded update's Authenticode
// signature only when that field is set; without it, every installed copy would
// run whatever the update feed serves.
// Usage: node scripts/verify-update-publisher.js <path to app-update.yml>
const fs = require("fs");
const yaml = require("js-yaml");

const EXPECTED_PUBLISHER = "Julsgaard Products";

const configPath = process.argv[2];
if (!configPath) {
  console.error("Usage: node scripts/verify-update-publisher.js <path to app-update.yml>");
  process.exit(2);
}

let config;
try {
  config = yaml.load(fs.readFileSync(configPath, "utf8")) || {};
} catch (error) {
  console.error(`Could not read ${configPath}: ${error.message}`);
  process.exit(1);
}

const raw = config.publisherName;
const publishers = (Array.isArray(raw) ? raw : raw == null ? [] : [raw]).map((name) =>
  String(name).trim()
);

if (publishers.length === 0) {
  console.error(
    `${configPath} has no publisherName, so the installed app would apply updates without checking their signature.`
  );
  process.exit(1);
}

if (publishers.length !== 1 || publishers[0] !== EXPECTED_PUBLISHER) {
  console.error(
    `${configPath} names publisherName ${JSON.stringify(publishers)}, expected ["${EXPECTED_PUBLISHER}"].`
  );
  process.exit(1);
}

console.log(`${configPath} requires updates signed by ${EXPECTED_PUBLISHER}.`);

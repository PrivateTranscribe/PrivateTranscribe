"use strict";

// Dependency free on purpose: the release workflows run
// scripts/check-signer.js with no node_modules installed.
const { X509Certificate } = require("crypto");

// Paths travel in an environment variable and the script holds no double
// quotes, so no file name can end up parsed as PowerShell. One JSON line per
// file: PowerShell 5.1 serialises an array as {value, Count} in some cases.
// Its ConvertFrom-Json also emits a JSON array as one item, so it is unrolled.
// Cmdlets and property reads only: PCs under WDAC or AppLocker run PowerShell
// in Constrained Language Mode, which refuses .NET setters, method calls and
// casts such as [pscustomobject]. So the status arrives as its enum number and
// the signer as its certificate's bytes, which Node parses below: a subject
// string is ambiguous (a quoted OU can hold "CN=..."), and its non-ASCII
// characters would reach Node through the console code page.
const SIGNATURE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$files = @($env:PT_ENGINE_FILES | ConvertFrom-Json | ForEach-Object { $_ })",
  "foreach ($f in $files) { Get-AuthenticodeSignature -LiteralPath $f | " +
    "Select-Object @{ n = 'status'; e = { $_.Status } }, " +
    "@{ n = 'certificate'; e = { $_.SignerCertificate.RawData } } | " +
    "ConvertTo-Json -Compress }",
].join("; ");

// System.Management.Automation.SignatureStatus, in enum order.
const SIGNATURE_STATUS_NAMES = [
  "Valid",
  "UnknownError",
  "NotSigned",
  "HashMismatch",
  "NotTrusted",
  "NotSupportedFileFormat",
  "Incompatible",
];

// What each status says about the file itself. Only these two mean the file
// is not what its publisher signed; every other non-Valid status means Windows
// could not finish the check (no trusted root on an offline PC, a revocation
// server it could not reach), which says nothing about the file.
const FILE_NOT_SIGNED_STATUSES = new Set(["NotSigned", "HashMismatch"]);

// Microsoft Artifact Signing issues short-lived certificates from several
// intermediate CAs (AOC CA 01 to 04, EOC CA 01 to 04 today).
const ARTIFACT_SIGNING_ISSUER = /^Microsoft ID Verified CS /;

/** Who may sign each kind of file: every attribute named must occur once and match. */
const SIGNERS = {
  julsgaard: {
    label: "Julsgaard Products",
    subject: { CN: "Julsgaard Products", O: "Julsgaard Products", C: "DK" },
    issuer: { CN: ARTIFACT_SIGNING_ISSUER, O: "Microsoft Corporation", C: "US" },
  },
  microsoft: {
    label: "Microsoft Corporation",
    subject: { O: "Microsoft Corporation", C: "US" },
    issuer: { O: "Microsoft Corporation", C: "US" },
  },
};

/** Undoes Node's RFC 4514 escapes: "\," and "\0A" style hex pairs. */
function unescapeValue(value) {
  return value.replace(/\\([0-9A-Fa-f]{2}|.)/g, (_, escaped) =>
    escaped.length === 2 ? String.fromCharCode(parseInt(escaped, 16)) : escaped
  );
}

/**
 * Node's multi-line name ("C=DK\nO=...\nCN=...") as attribute -> values. Node
 * escapes separators inside a value, so each line is one attribute.
 */
function parseDistinguishedName(text) {
  const attributes = new Map();
  for (const line of String(text || "").split("\n")) {
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim().toUpperCase();
    const values = attributes.get(key) || [];
    values.push(unescapeValue(line.slice(at + 1)));
    attributes.set(key, values);
  }
  return attributes;
}

/** One line of the script's output as `{ status, subject, issuer }`. */
function readSignatureLine(line) {
  const { status, certificate } = JSON.parse(line);
  const bytes = Array.isArray(certificate) ? certificate : certificate?.value;
  let subject = null;
  let issuer = null;
  if (Array.isArray(bytes) && bytes.length > 0) {
    const parsed = new X509Certificate(Buffer.from(bytes));
    subject = parsed.subject;
    issuer = parsed.issuer;
  }
  return {
    status:
      typeof status === "number" ? SIGNATURE_STATUS_NAMES[status] || `Status${status}` : status,
    subject,
    issuer,
  };
}

function nameMatches(text, rule) {
  const attributes = parseDistinguishedName(text);
  for (const [key, expected] of Object.entries(rule)) {
    const values = attributes.get(key) || [];
    if (values.length !== 1) return false;
    const ok = expected instanceof RegExp ? expected.test(values[0]) : values[0] === expected;
    if (!ok) return false;
  }
  return true;
}

/**
 * Judges one file's signature against a signer from SIGNERS:
 *   { verdict: "ok" }
 *   { verdict: "not_signed", reason }  unsigned, altered, or signed by someone else
 *   { verdict: "unverifiable", reason } Windows could not finish the check
 */
function judgeSignature({ status, subject, issuer }, signer) {
  if (status === "Valid") {
    const subjectOk = nameMatches(subject, signer.subject);
    if (subjectOk && nameMatches(issuer, signer.issuer)) return { verdict: "ok" };
    const shownName = (name) => {
      const names = parseDistinguishedName(name);
      return (names.get("CN") || names.get("O") || []).join(" + ") || "an unknown publisher";
    };
    return {
      verdict: "not_signed",
      reason: subjectOk
        ? `has a ${signer.label} certificate issued by ${shownName(issuer)}, which this app does not accept`
        : `is signed by ${shownName(subject)}, not ${signer.label}`,
    };
  }
  if (FILE_NOT_SIGNED_STATUSES.has(status)) {
    return { verdict: "not_signed", reason: `has no valid signature (${status})` };
  }
  return {
    verdict: "unverifiable",
    reason: `could not be checked by Windows (${status || "no answer"})`,
  };
}

module.exports = {
  SIGNATURE_SCRIPT,
  SIGNATURE_STATUS_NAMES,
  SIGNERS,
  parseDistinguishedName,
  readSignatureLine,
  judgeSignature,
};

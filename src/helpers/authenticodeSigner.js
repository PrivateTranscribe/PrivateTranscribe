"use strict";

// Dependency free on purpose: the release workflows run
// scripts/check-signer.js with no node_modules installed.

// Paths travel in an environment variable and the script holds no double
// quotes, so no file name can end up parsed as PowerShell. One JSON line per
// file: PowerShell 5.1 serialises an array as {value, Count} in some cases.
// Its ConvertFrom-Json also emits a JSON array as one item, so it is unrolled.
// Cmdlets and property reads only: PCs under WDAC or AppLocker run PowerShell
// in Constrained Language Mode, which refuses .NET setters, method calls and
// casts such as [pscustomobject]. So the status arrives as its enum number and
// the signer as its certificate's bytes, whose names are read below straight
// from the DER: a subject string is ambiguous (a quoted OU can hold "CN=...",
// a multi-valued RDN another CN), its non-ASCII characters would reach Node
// through the console code page, and the reading does not depend on how
// Node's or Electron's TLS library formats a name.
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

// Attribute types by their DER-encoded object identifier.
const ATTRIBUTE_NAMES = {
  550403: "CN",
  550406: "C",
  550407: "L",
  550408: "ST",
  "55040a": "O",
  "55040b": "OU",
};

/** One DER element at pos: its tag and where its content starts and ends. */
function readElement(der, pos, limit = der.length) {
  if (pos + 2 > limit) throw new Error("truncated certificate");
  const tag = der[pos];
  let length = der[pos + 1];
  let start = pos + 2;
  if (length & 0x80) {
    const count = length & 0x7f;
    if (count === 0 || count > 4 || start + count > limit) {
      throw new Error("unreadable certificate length");
    }
    length = 0;
    for (let i = 0; i < count; i += 1) length = length * 256 + der[start + i];
    start += count;
  }
  const end = start + length;
  if (end > limit) throw new Error("truncated certificate");
  return { tag, start, end };
}

function childElements(der, parent, expectedTag) {
  if (expectedTag !== undefined && parent.tag !== expectedTag) {
    throw new Error("unexpected certificate structure");
  }
  const children = [];
  for (let pos = parent.start; pos < parent.end;) {
    const child = readElement(der, pos, parent.end);
    children.push(child);
    pos = child.end;
  }
  return children;
}

function decodeString(der, { tag, start, end }) {
  const bytes = der.subarray(start, end);
  if (tag === 0x0c) return bytes.toString("utf8"); // UTF8String
  if (tag === 0x13 || tag === 0x16 || tag === 0x14) return bytes.toString("latin1");
  if (tag === 0x1e) return Buffer.from(bytes).swap16().toString("utf16le"); // BMPString
  return `#${bytes.toString("hex")}`; // never equal to a name the rules expect
}

/** Writes a value on one line: "\" and line breaks become \XX hex pairs. */
function escapeValue(value) {
  return value.replace(/[\\\r\n]/g, (c) => `\\${c.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

function unescapeValue(value) {
  return value.replace(/\\([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

/**
 * A Name read straight from the certificate's bytes, one "KEY=value" line per
 * attribute. A multi-valued RDN (OU=x+CN=y) gives one line per attribute too,
 * so a CN or O hidden inside one is counted like any other.
 */
function nameText(der, name) {
  const lines = [];
  for (const rdn of childElements(der, name, 0x30)) {
    for (const attribute of childElements(der, rdn, 0x31)) {
      const [type, value] = childElements(der, attribute, 0x30);
      if (!type || type.tag !== 0x06 || !value) throw new Error("unreadable certificate name");
      const oid = der.subarray(type.start, type.end).toString("hex");
      const key = ATTRIBUTE_NAMES[oid] || `OID.${oid}`;
      lines.push(`${key}=${escapeValue(decodeString(der, value))}`);
    }
  }
  return lines.join("\n");
}

/** The subject and issuer of a DER certificate, as nameText lines. */
function describeCertificate(der) {
  const certificate = readElement(der, 0);
  const [tbs] = childElements(der, certificate, 0x30);
  const fields = childElements(der, tbs, 0x30);
  // TBSCertificate: [0] version (optional), serial, signature, issuer,
  // validity, subject, ...
  const first = fields[0]?.tag === 0xa0 ? 1 : 0;
  const issuer = fields[first + 2];
  const subject = fields[first + 4];
  if (!issuer || !subject) throw new Error("unexpected certificate structure");
  return { subject: nameText(der, subject), issuer: nameText(der, issuer) };
}

/** nameText lines as attribute -> values. */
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
    ({ subject, issuer } = describeCertificate(Buffer.from(bytes)));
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
  describeCertificate,
  parseDistinguishedName,
  readSignatureLine,
  judgeSignature,
};

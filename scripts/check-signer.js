#!/usr/bin/env node
"use strict";

// Checks who signed a file, from its signer certificate, with the rule the app
// applies to the GPU engine (src/helpers/authenticodeSigner.js). The release
// workflows call it after Windows has said the signature is Valid:
//
//   node scripts/check-signer.js <julsgaard|microsoft> <certificate as base64>
//
// Exit 0 when the signer matches, 1 when it does not, 2 on bad usage.

const { X509Certificate } = require("crypto");
const { SIGNERS, judgeSignature } = require("../src/helpers/authenticodeSigner");

function checkSigner(signerName, certificateBase64) {
  const signer = SIGNERS[signerName];
  if (!signer || !certificateBase64) return { code: 2, message: "usage" };
  let certificate;
  try {
    certificate = new X509Certificate(Buffer.from(certificateBase64, "base64"));
  } catch (error) {
    return { code: 2, message: `not a certificate: ${error.message}` };
  }
  const judged = judgeSignature(
    { status: "Valid", subject: certificate.subject, issuer: certificate.issuer },
    signer
  );
  return judged.verdict === "ok"
    ? { code: 0, message: `signed by ${signer.label}` }
    : { code: 1, message: `The file ${judged.reason}` };
}

if (require.main === module) {
  const [signerName, certificateBase64] = process.argv.slice(2);
  const { code, message } = checkSigner(signerName, certificateBase64);
  if (code === 2 && message === "usage") {
    console.error("Usage: node scripts/check-signer.js <julsgaard|microsoft> <certificate base64>");
  } else {
    (code === 0 ? console.log : console.error)(message);
  }
  process.exit(code);
}

module.exports = { checkSigner };

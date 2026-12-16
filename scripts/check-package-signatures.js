// Fails a Windows build that ships a file without a valid, timestamped
// signature. The Microsoft Store asks for one on every .exe, .dll and .node
// file (policy 10.2.9), and Smart App Control can block a file without one.
// Usage: node scripts/check-package-signatures.js <unpacked app folder>
const path = require("path");
const { execFileSync } = require("child_process");
const { fileHasSignature, listFiles } = require("./lib/sign-bundled-libraries");

// Paths travel in an environment variable, which Windows caps at 32,767 characters.
const FILES_PER_QUESTION = 40;

const SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$files = @($env:PT_SIGNED_FILES | ConvertFrom-Json | ForEach-Object { $_ })",
  "foreach ($f in $files) { $s = Get-AuthenticodeSignature -LiteralPath $f; " +
    "[pscustomobject]@{ status = [string]$s.Status; " +
    "signer = [string]$s.SignerCertificate.Subject; " +
    "timestamped = [bool]$s.TimeStamperCertificate } | ConvertTo-Json -Compress }",
].join("; ");

/** Windows' view of each file's signature: `{ status, signer, timestamped }`, in order. */
function readSignatures(files) {
  const env = { ...process.env };
  // A PowerShell 7 step, GitHub's default, passes on a module path that breaks
  // Windows PowerShell (electron-builder#7127).
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "psmodulepath") delete env[key];
  }
  const signatures = [];
  for (let at = 0; at < files.length; at += FILES_PER_QUESTION) {
    const asked = files.slice(at, at + FILES_PER_QUESTION);
    const answers = execFileSync(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", SCRIPT],
      {
        encoding: "utf8",
        env: { ...env, PT_SIGNED_FILES: JSON.stringify(asked) },
        windowsHide: true,
      }
    )
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
    if (answers.length !== asked.length) {
      throw new Error(`Asked Windows about ${asked.length} files, got ${answers.length} answers.`);
    }
    signatures.push(...answers);
  }
  return signatures;
}

/** How many files were checked, who signed them, and each problem as a sentence. */
function findSignatureProblems(appDir, read = readSignatures) {
  const problems = [];
  const signed = [];
  let count = 0;
  for (const file of listFiles(appDir)) {
    const hasSignature = fileHasSignature(path.join(appDir, file));
    if (hasSignature === null) {
      if (!/\.(exe|dll|node)$/i.test(file)) continue;
      problems.push(`${file} is not a Windows file and does not belong in this package`);
    } else if (hasSignature) {
      signed.push(file);
    } else {
      problems.push(`${file} is not signed`);
    }
    count += 1;
  }
  if (count === 0) problems.push("found no files to check");

  const signers = {};
  const signatures = signed.length > 0 ? read(signed.map((file) => path.join(appDir, file))) : [];
  signatures.forEach(({ status, signer, timestamped }, i) => {
    if (status !== "Valid") {
      problems.push(`${signed[i]} has a signature Windows does not accept (${status})`);
    } else if (!timestamped) {
      problems.push(`${signed[i]} has a signature without a timestamp`);
    } else {
      signers[signer] = (signers[signer] || 0) + 1;
    }
  });
  return { count, problems, signers };
}

if (require.main === module) {
  const appDir = process.argv[2];
  if (!appDir) {
    console.error("Usage: node scripts/check-package-signatures.js <unpacked app folder>");
    process.exit(2);
  }
  const { count, problems, signers } = findSignatureProblems(appDir);
  for (const [signer, files] of Object.entries(signers)) console.log(`${files} by ${signer}`);
  if (problems.length > 0) {
    console.error(
      `[package-signatures] ${problems.length} of ${count} files fail:\n  ${problems.join("\n  ")}`
    );
    process.exit(1);
  }
  console.log(`[package-signatures] All ${count} files are signed and timestamped.`);
}

module.exports = { findSignatureProblems, readSignatures };

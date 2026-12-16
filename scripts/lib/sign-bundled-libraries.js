/**
 * Signs the .dll and .node files a Windows build ships. electron-builder signs
 * only .exe files. Its `win.signExts` can add ".dll", but that also matches
 * Microsoft's files, and an exclusion such as "!vcruntime140.dll" is read only
 * after ".dll" has already matched. Our signature would then replace
 * Microsoft's, and gpuBinaryManager.js refuses a Visual C++ runtime without it.
 * So the choice is made here, from the file itself: one that already carries a
 * signature keeps it.
 */
const path = require("path");
const { closeSync, openSync, readdirSync, readSync } = require("fs");
const { hasEmbeddedSignature } = require("./pe-file");

const HEADER_BYTES = 4096;

/** Every file under dir, as "/"-separated paths relative to it, sorted. */
function listFiles(dir, prefix = "") {
  return readdirSync(path.join(dir, prefix), { withFileTypes: true })
    .flatMap((entry) => {
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      return entry.isDirectory() ? listFiles(dir, relativePath) : [relativePath];
    })
    .sort();
}

/** hasEmbeddedSignature for a file on disk, without reading all of it. */
function fileHasSignature(file) {
  const header = Buffer.alloc(HEADER_BYTES);
  const fd = openSync(file, "r");
  try {
    return hasEmbeddedSignature(header.subarray(0, readSync(fd, header, 0, HEADER_BYTES, 0)));
  } finally {
    closeSync(fd);
  }
}

function findUnsignedLibraries(appOutDir) {
  return listFiles(appOutDir).filter(
    (file) => /\.(dll|node)$/i.test(file) && fileHasSignature(path.join(appOutDir, file)) === false
  );
}

/**
 * Signs them through electron-builder, so account, timestamp and retries are
 * those of the .exe files. Returns how many. A local build signs nothing.
 */
async function signBundledLibraries(packager, appOutDir) {
  const { signAndEditExecutable, signExecutable } = packager.platformSpecificBuildOptions;
  if (signAndEditExecutable === false || signExecutable === false) return 0;

  const files = findUnsignedLibraries(appOutDir);
  for (const file of files) {
    if (!(await packager.signIf(path.join(appOutDir, file)))) {
      throw new Error(`[sign-bundled-libraries] electron-builder did not sign ${file}`);
    }
  }
  return files.length;
}

module.exports = { fileHasSignature, findUnsignedLibraries, listFiles, signBundledLibraries };

#!/usr/bin/env node
/**
 * Generate app icons from SVG source
 * Generates every platform's app icon from icon.svg, so one logo ships everywhere:
 * icon.png and icon.ico (Windows), icon.icns and iconTemplate@3x.png (macOS), the
 * sized PNGs in resources/linux/icons (Linux), and the Microsoft Store's square
 * box art in docs/assets/store.
 */

const sharp = require("sharp");
const fs = require("fs");
const path = require("path");
const { execFileSync } = require("child_process");

const ASSETS_DIR = path.join(__dirname, "..", "src", "assets");
const SVG_SOURCE = path.join(ASSETS_DIR, "icon.svg");
const PNG_OUTPUT = path.join(ASSETS_DIR, "icon.png");
const ICO_OUTPUT = path.join(ASSETS_DIR, "icon.ico");
const ICNS_OUTPUT = path.join(ASSETS_DIR, "icon.icns");
const MAC_TRAY_OUTPUT = path.join(ASSETS_DIR, "iconTemplate@3x.png");
const LINUX_ICONS_DIR = path.join(__dirname, "..", "resources", "linux", "icons");
const ICO_SIZES = [16, 24, 32, 48, 64, 128, 256];
// Sizes the hicolor icon theme has a folder for. A larger one would be installed
// where no desktop looks.
const LINUX_SIZES = [16, 22, 24, 32, 48, 64, 96, 128, 256, 512];
// Desktop icons keep a margin, 8 of 128 px on each side for a rounded square. Without
// it the logo stood out as larger than every icon beside it in the dock.
const LINUX_MARGIN = 8 / 128;
// The macOS menu bar draws a 16 pt icon; this file is its 3x version.
const MAC_TRAY_SIZE = 48;

const STORE_DIR = path.join(__dirname, "..", "docs", "assets", "store");
// The two sizes the Store takes for 1:1 box art.
const STORE_SIZES = [1080, 2160];

const renderPng = (size, svg = SVG_SOURCE) =>
  sharp(svg)
    .resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } })
    .png()
    .toBuffer();

/** The five bars alone in black: macOS colours a template icon itself. */
function macTrayIconSvg() {
  const bars = fs
    .readFileSync(SVG_SOURCE, "utf8")
    .match(/<rect [^>]*fill="url\(#mintGrad\)"[^>]*\/>/g);
  if (!bars?.length) throw new Error("icon.svg has no waveform bars");
  const black = bars.map((bar) =>
    bar.replace("url(#mintGrad)", "#000").replace(/ opacity="[^"]*"/, "")
  );
  return Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="192 192 640 640">${black.join("")}</svg>`
  );
}

async function generateLinuxIcons() {
  fs.mkdirSync(LINUX_ICONS_DIR, { recursive: true });
  for (const size of LINUX_SIZES) {
    const margin = Math.round(size * LINUX_MARGIN);
    const png = await sharp(await renderPng(size - 2 * margin))
      .extend({
        top: margin,
        bottom: margin,
        left: margin,
        right: margin,
        background: { r: 0, g: 0, b: 0, alpha: 0 },
      })
      .png()
      .toBuffer();
    fs.writeFileSync(path.join(LINUX_ICONS_DIR, `${size}x${size}.png`), png);
  }
  console.log(`  ✓ Created ${LINUX_SIZES.length} sizes in ${LINUX_ICONS_DIR}`);
}

/** The logo to the edges of the square: the Store shows see-through corners on its own colour. */
async function generateStoreArt() {
  const svg = fs.readFileSync(SVG_SOURCE, "utf8");
  const square = svg.replace(' clip-path="url(#squircle)"', "");
  if (square === svg) throw new Error("icon.svg has no squircle clip to open up");
  fs.mkdirSync(STORE_DIR, { recursive: true });
  for (const size of STORE_SIZES) {
    const png = await sharp(Buffer.from(square)).resize(size, size).removeAlpha().png().toBuffer();
    fs.writeFileSync(path.join(STORE_DIR, `box-art-${size}.png`), png);
  }
  console.log(`  ✓ Created ${STORE_SIZES.length} sizes in ${STORE_DIR}`);
}

async function generateMacIcons() {
  const createIcns = require("./lib/create-icns");
  fs.writeFileSync(ICNS_OUTPUT, await createIcns(renderPng));
  fs.writeFileSync(MAC_TRAY_OUTPUT, await renderPng(MAC_TRAY_SIZE, macTrayIconSvg()));
  console.log(`  ✓ Created ${ICNS_OUTPUT} and ${MAC_TRAY_OUTPUT}`);
}

async function generateIcons() {
  console.log("🎨 Generating app icons from SVG...");

  // Check if source SVG exists
  if (!fs.existsSync(SVG_SOURCE)) {
    console.error(`❌ Source SVG not found: ${SVG_SOURCE}`);
    process.exit(1);
  }

  try {
    // Generate PNG (1024x1024 for high-quality app icon)
    console.log("  → Generating icon.png (1024x1024)...");
    await sharp(SVG_SOURCE)
      .resize(1024, 1024, {
        fit: "contain",
        background: { r: 0, g: 0, b: 0, alpha: 0 }, // Transparent background
      })
      .png()
      .toFile(PNG_OUTPUT);
    console.log(`  ✓ Created ${PNG_OUTPUT}`);

    // Generate ICO with multiple sizes
    console.log("  → Generating icon.ico (16, 32, 48, 256)...");

    // Create temporary PNG files for each size
    const tempDir = path.join(ASSETS_DIR, ".temp-ico");
    if (!fs.existsSync(tempDir)) {
      fs.mkdirSync(tempDir, { recursive: true });
    }

    const pngFiles = [];
    for (const size of ICO_SIZES) {
      const pngPath = path.join(tempDir, `icon-${size}.png`);
      await sharp(SVG_SOURCE)
        .resize(size, size, {
          fit: "contain",
          background: { r: 0, g: 0, b: 0, alpha: 0 },
        })
        .png()
        .toBuffer()
        .then((buffer) => fs.writeFileSync(pngPath, buffer));
      pngFiles.push(pngPath);
    }

    // Try to use imagemagick if available
    try {
      const magickPath = process.platform === "win32" ? "magick" : "convert";
      execFileSync(magickPath, [...pngFiles, ICO_OUTPUT], { stdio: "ignore" });
      console.log(`  ✓ Created ${ICO_OUTPUT}`);
    } catch {
      // ImageMagick not available, use Node.js approach
      console.log("  → ImageMagick not available, trying Node.js approach...");

      // Manual ICO creation
      const createIco = require("./lib/create-ico");
      const icoBuffer = await createIco(pngFiles);
      fs.writeFileSync(ICO_OUTPUT, icoBuffer);
      console.log(`  ✓ Created ${ICO_OUTPUT}`);
    }

    // Clean up temp files
    fs.rmSync(tempDir, { recursive: true, force: true });

    await generateMacIcons();
    await generateStoreArt();
    await generateLinuxIcons();

    console.log("✨ Icon generation complete!");
  } catch (error) {
    console.error("❌ Error generating icons:", error);
    process.exit(1);
  }
}

generateIcons();

/**
 * Simple ICNS file creator: a header, then one PNG per size macOS asks for.
 */
const ICNS_TYPES = [
  ["ic11", 32],
  ["ic12", 64],
  ["ic07", 128],
  ["ic08", 256],
  ["ic13", 256],
  ["ic09", 512],
  ["ic14", 512],
  ["ic10", 1024],
];

/** @param {(size: number) => Promise<Buffer>} renderPng */
async function createIcns(renderPng) {
  const chunks = [];
  for (const [type, size] of ICNS_TYPES) {
    const png = await renderPng(size);
    const header = Buffer.alloc(8);
    header.write(type, 0, "latin1");
    header.writeUInt32BE(png.length + 8, 4);
    chunks.push(header, png);
  }
  const body = Buffer.concat(chunks);
  const header = Buffer.alloc(8);
  header.write("icns", 0, "latin1");
  header.writeUInt32BE(body.length + 8, 4);
  return Buffer.concat([header, body]);
}

module.exports = createIcns;

// Counts the phoneme ids Kokoro makes of each text, with the shipped tokenizer
// and phonemizer, so the Read Aloud splitter's estimate can be checked
// against the real thing. Needs the Kokoro model installed by the app.
//
//   node scripts/count-kokoro-ids.mjs <in.json> <out.json>
//
// <in.json> maps a class name to a list of texts. <out.json> gets the same
// classes, each text with its phoneme id count (BOS and EOS not counted; the
// engine reads at most 510) and the splitter's estimate. Counting does not
// truncate, so a text past the limit shows how far past it is.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(path.join(repo, "package.json"));
const load = async (name, key) => {
  const loaded = await import(pathToFileURL(require.resolve(name)).href);
  return loaded[key] ? loaded : loaded.default;
};

const [input, output] = process.argv.slice(2);
if (!input || !output) {
  console.error("Usage: node scripts/count-kokoro-ids.mjs <in.json> <out.json>");
  process.exit(1);
}

const transformers = await load("@huggingface/transformers", "AutoTokenizer");
transformers.env.cacheDir = path.join(os.homedir(), ".cache", "PrivateTranscribe", "kokoro-models");
transformers.env.allowRemoteModels = false;
const { KokoroTTS } = await load("kokoro-js", "KokoroTTS");
const tokenizer = await transformers.AutoTokenizer.from_pretrained(
  "onnx-community/Kokoro-82M-v1.0-ONNX-timestamped",
  {}
);
// generate() phonemizes and tokenizes exactly as the engine does; the model
// itself never runs.
const tts = new KokoroTTS(null, tokenizer);
tts.tokenizer = (text, options) => tokenizer(text, { ...options, truncation: false });
tts.generate_from_ids = async (ids) => ids.dims.at(-1);
const { estimateIds } = require(path.join(repo, "src", "helpers", "readAloudText.js"));

const classes = JSON.parse(fs.readFileSync(input, "utf8"));
const result = {};
for (const [name, texts] of Object.entries(classes)) {
  result[name] = [];
  for (const text of texts) {
    const phonemeIds = (await tts.generate(text, { voice: "bm_lewis" })) - 2;
    const estimate = Math.round(estimateIds(text));
    result[name].push({ text, phonemeIds });
    console.log(`${name}: ${phonemeIds} ids, estimate ${estimate}  ${text.slice(0, 40)}`);
  }
}
fs.writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`);

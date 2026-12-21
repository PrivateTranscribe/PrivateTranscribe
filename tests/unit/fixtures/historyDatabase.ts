import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";

const filename = path.resolve("src/helpers/database.js");
const requireHelper = createRequire(filename);

/** The real DatabaseManager on a real SQLite file in `userData`, without Electron. */
export function openHistoryDatabase(userData: string): any {
  const module = { exports: undefined as any };
  vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
    module,
    __dirname: path.dirname(filename),
    console: { log() {}, error() {}, warn() {} },
    process: { platform: process.platform, env: {} },
    require: (name: string) => {
      if (name === "electron") return { app: { getPath: () => userData } };
      return requireHelper(name);
    },
  });
  return new module.exports();
}

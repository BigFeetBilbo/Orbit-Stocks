// Builds dist/Orbit.exe: a single file that runs the dashboard (with its page embedded) without Node installed.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { inject } from "postject";

const root = dirname(fileURLToPath(import.meta.url));
const dist = join(root, "dist");
const outputName = process.argv[2] ?? "Orbit.exe";
if (basename(outputName) !== outputName || !outputName.endsWith(".exe")) {
  throw new Error("Output must be an executable filename, such as Orbit-updated.exe.");
}
// Build in a temp folder: OneDrive and antivirus can lock files written inside this synced folder.
const staging = mkdtempSync(join(tmpdir(), "orbit-build-"));
const bundle = join(staging, "orbit-bundle.cjs");
const blob = join(staging, "orbit.blob");
const exe = join(staging, "Orbit.exe");

mkdirSync(dist, { recursive: true });

await build({
  entryPoints: [join(root, "dashboard.js")],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: bundle,
  banner: { js: 'var __bundleUrl = require("url").pathToFileURL(__filename).href;' },
  define: { "import.meta.url": "__bundleUrl" },
  logLevel: "warning",
});

const seaConfig = join(staging, "sea-config.json");
writeFileSync(seaConfig, JSON.stringify({
  main: bundle,
  output: blob,
  disableExperimentalSEAWarning: true,
  assets: { "dashboard.html": join(root, "dashboard.html") },
}));
execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit" });

copyFileSync(process.execPath, exe);
await inject(exe, "NODE_SEA_BLOB", readFileSync(blob), {
  sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
});
const finalExe = join(dist, outputName);
copyFileSync(exe, finalExe);
rmSync(staging, { recursive: true, force: true });
console.log(`Built ${finalExe}`);

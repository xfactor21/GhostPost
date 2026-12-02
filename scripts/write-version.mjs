// Writes public/version.json with the current build fingerprint so the
// client can tell a long-lived tab that a new deploy landed. Runs as the
// `prebuild` step (npm runs it automatically before `next build`).
// Never fails the build: if git and the env var are both unavailable, the
// fingerprint falls back to a timestamp.
import { execSync } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
let build = process.env.VERCEL_GIT_COMMIT_SHA || "";
if (!build) {
  try {
    build = execSync("git rev-parse HEAD", {
      cwd: root,
      encoding: "utf8",
    }).trim();
  } catch {
    build = "";
  }
}
if (!build) build = "dev-" + Date.now();
mkdirSync(join(root, "public"), { recursive: true });
writeFileSync(
  join(root, "public", "version.json"),
  JSON.stringify({ build, builtAt: new Date().toISOString() }) + "\n",
);
console.log("version.json:", build);

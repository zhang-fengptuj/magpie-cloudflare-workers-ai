import { spawnSync } from "node:child_process";
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
async function syntax(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if ([".git", ".tmp", ".local", "node_modules"].includes(entry.name)) continue;
    const path = new URL(entry.name + (entry.isDirectory() ? "/" : ""), directory);
    if (entry.isDirectory()) await syntax(path);
    else if (entry.name.endsWith(".mjs")) run(["--check", fileURLToPath(path)]);
  }
}
function run(args) {
  const result = spawnSync(process.execPath, args, { cwd: fileURLToPath(root), stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
await syntax(root);
run(["scripts/verify-upstream.mjs"]);
run(["--test"]);

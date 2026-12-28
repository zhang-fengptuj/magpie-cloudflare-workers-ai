import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";

const root = new URL("../", import.meta.url);
const manifest = JSON.parse(await readFile(new URL("UPSTREAM.json", root), "utf8"));
const vendor = new URL("vendor/cloudflare-workers-ai/", root);
async function files(directory, prefix = "") {
  const result = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = prefix + entry.name;
    if (entry.isDirectory()) result.push(...await files(new URL(entry.name + "/", directory), path + "/"));
    else result.push(path);
  }
  return result;
}
const actual = (await files(vendor)).sort();
if (JSON.stringify(actual) !== JSON.stringify(Object.keys(manifest.files).sort())) throw new Error("Upstream file inventory differs");
for (const [path, expected] of Object.entries(manifest.files)) {
  const digest = createHash("sha256").update(await readFile(new URL(path, vendor))).digest("hex");
  if (digest !== expected) throw new Error("Upstream file changed: " + path);
}
console.log("Verified " + actual.length + " unchanged upstream files at " + manifest.revision);

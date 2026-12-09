import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { build } from "esbuild";

const nodeDir = dirname(dirname(fileURLToPath(import.meta.url)));
const solverDir = join(nodeDir, "solver");
const outfile = join(solverDir, "solver.min.js");
const manifestPath = join(solverDir, "manifest.json");
const check = process.argv.includes("--check");
const output = check ? `${outfile}.check` : outfile;

const pkg = JSON.parse(await readFile(join(nodeDir, "package.json"), "utf8"));
const versions = {
  ejs: "0.9.0",
  meriyah: pkg.devDependencies.meriyah,
  astring: pkg.devDependencies.astring,
  esbuild: pkg.devDependencies.esbuild,
};

const [ejsLicense, meriyahLicense, astringLicense] = await Promise.all([
  readFile(join(nodeDir, "vendor/ejs/LICENSE"), "utf8"),
  readFile(join(nodeDir, "node_modules/meriyah/LICENSE.md"), "utf8"),
  readFile(join(nodeDir, "node_modules/astring/LICENSE"), "utf8"),
]);

const banner = `/*!
 * ytrust challenge solver, generated from yt-dlp/ejs ${versions.ejs}.
 * Bundles meriyah ${versions.meriyah} and astring ${versions.astring}.
 * DO NOT EDIT: run \`pnpm build:solver\` instead.
 *
 * yt-dlp/ejs (Unlicense):
${indent(ejsLicense)}
 *
 * meriyah ${versions.meriyah} (ISC):
${indent(meriyahLicense)}
 *
 * astring ${versions.astring} (MIT):
${indent(astringLicense)}
 */`;

await build({
  entryPoints: [join(nodeDir, "vendor/ejs/entry.ts")],
  outfile: output,
  bundle: true,
  minify: true,
  format: "iife",
  platform: "node",
  target: "node26",
  legalComments: "none",
  banner: { js: banner },
  logLevel: "warning",
});

const bytes = await readFile(output);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const manifest = {
  solver: "ytrust-ejs",
  ...versions,
  sha256,
  bytes: bytes.length,
};

if (check) {
  await rm(output, { force: true });
  const existing = JSON.parse(await readFile(manifestPath, "utf8"));
  const mismatches = Object.entries(manifest)
    .filter(([key, value]) => existing[key] !== value)
    .map(([key, value]) => `${key}: expected ${existing[key]}, got ${value}`);
  if (mismatches.length > 0) {
    console.error("solver bundle is out of date:");
    for (const mismatch of mismatches) console.error(`  ${mismatch}`);
    console.error("run `pnpm build:solver` and commit the result");
    process.exit(1);
  }
  console.log(`solver bundle OK (${manifest.bytes} bytes, sha256 ${sha256})`);
} else {
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  console.log(`wrote ${outfile} (${manifest.bytes} bytes, sha256 ${sha256})`);
}

function indent(text) {
  return text
    .trimEnd()
    .split("\n")
    .map((line) => (line.length > 0 ? ` * ${line}` : " *"))
    .join("\n");
}

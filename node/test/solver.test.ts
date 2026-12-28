import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { solve, solveWithContext } from "../solver/index.js";

test("bundled solver exposes a callable jsc global", () => {
  assert.throws(
    () => solve("not a player", [{ type: "n", challenges: ["abc"] }]),
    (error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      assert.doesNotMatch(message, /Dynamic require|jsc is not a function|did not expose jsc/);
      return true;
    },
  );
});

test("bundled solver manifest matches solver.min.js", async () => {
  const directory = new URL("../solver/", import.meta.url);
  const [bundle, manifest, packageJson] = await Promise.all([
    readFile(new URL("solver.min.js", directory)),
    readFile(new URL("manifest.json", directory), "utf8"),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
  ]);
  const parsed = JSON.parse(manifest) as {
    sha256?: string;
    ejs?: string;
    meriyah?: string;
    astring?: string;
    esbuild?: string;
  };
  const pkg = JSON.parse(packageJson) as {
    devDependencies: Record<string, string>;
  };
  assert.equal(parsed.ejs, "0.9.0");
  assert.equal(parsed.meriyah, pkg.devDependencies.meriyah);
  assert.equal(parsed.astring, pkg.devDependencies.astring);
  assert.equal(parsed.esbuild, pkg.devDependencies.esbuild);
  assert.equal(createHash("sha256").update(bundle).digest("hex"), parsed.sha256);
});

test("bundled solver solves a live tcl player", { skip: process.env.YTRUST_INTEGRATION !== "1" }, async () => {
  const native = createRequire(import.meta.url)("../native.cjs");
  const playerUrl = await native.playerJsUrl("dQw4w9WgXcQ");
  const player = await native.fetchPlayerJs(playerUrl);
  const output = solve(player, [
    { type: "sig", challenges: ["test"] },
    { type: "n", challenges: ["test"] },
  ]);
  assert.equal(output.type, "result");
  assert.equal(output.responses?.length, 2);
  assert.equal(output.responses?.[0]?.type, "result");
  assert.equal(output.responses?.[1]?.type, "result");
});

test("challenge solver passes a structured input object to jsc", () => {
  const ctx = vm.createContext({});
  vm.runInContext(
    `
    globalThis.jsc = (input) => {
      if (input === null || typeof input !== "object") {
        throw new TypeError("jsc expected an object");
      }
      if (typeof input.player !== "string") throw new Error("missing player");
      if (!Array.isArray(input.requests)) throw new Error("missing requests");
      return {
        type: "result",
        responses: input.requests.map((request) => ({
          type: "result",
          data: Object.fromEntries(request.challenges.map((challenge) => [challenge, challenge])),
        })),
        preprocessed_player: "preprocessed-source",
      };
    };
  `,
    ctx,
  );

  const output = solveWithContext("player source", [{ type: "n", challenges: ["abc"] }], ctx);

  assert.equal(output.type, "result");
  assert.equal(output.responses?.length, 1);
  assert.equal(output.responses?.[0]?.type, "result");
  assert.equal(output.responses?.[0]?.data?.abc, "abc");
  assert.equal(output.preprocessed_player, "preprocessed-source");
});

test("challenge solver accepts a preprocessed player", () => {
  const seen: { type?: string; preprocessed_player?: string }[] = [];
  const ctx = vm.createContext({
    record: (input: { type?: string; preprocessed_player?: string }) => seen.push(input),
  });
  vm.runInContext(
    `
    globalThis.jsc = (input) => {
      globalThis.record(input);
      if (!Array.isArray(input.requests)) throw new Error("missing requests");
      return {
        type: "result",
        responses: input.requests.map(() => ({ type: "result", data: {} })),
      };
    };
  `,
    ctx,
  );

  solveWithContext("player source", [{ type: "n", challenges: ["abc"] }], ctx);
  solveWithContext("player source", [{ type: "sig", challenges: ["def"] }], ctx, {
    preprocessed: "preprocessed-source",
  });

  assert.equal(seen.length, 2);
  assert.equal(seen[0]?.type, "player");
  assert.equal(seen[1]?.type, "preprocessed");
  assert.equal(seen[1]?.preprocessed_player, "preprocessed-source");
});

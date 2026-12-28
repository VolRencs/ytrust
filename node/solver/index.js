import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const here = dirname(fileURLToPath(import.meta.url));
const solver = readFileSync(join(here, "solver.min.js"), "utf8");

const SOLVE_TIMEOUT_MS = 30_000;

// Player code runs in the same process as the protocol-speaking solver
// worker on the CLI. A stray console.log() must not corrupt its stdout stream,
// so expose silent no-op console functions inside the VM instead.
const silentConsole = Object.freeze({
  log() {},
  info() {},
  warn() {},
  error() {},
  debug() {},
  trace() {},
  dir() {},
  table() {},
  assert() {},
  clear() {},
  count() {},
  countReset() {},
  group() {},
  groupEnd() {},
  time() {},
  timeEnd() {},
  timeLog() {},
});

let context;

function solverContext() {
  if (context) return context;
  // `vm` contexts do not inherit Node globals. meriyah 7 uses structuredClone,
  // and player code may touch common web globals, so expose the Node 26
  // implementations before loading the bundle.
  context = vm.createContext({
    structuredClone,
    TextEncoder,
    TextDecoder,
    URL,
    URLSearchParams,
    atob,
    btoa,
    crypto: globalThis.crypto,
    performance,
    console: silentConsole,
  });
  // The ytrust EJS bundle is self-contained and exposes `jsc` as a callable
  // global, so no `require` shim or lib/core split is needed.
  vm.runInContext(solver, context, { filename: "yt.solver.js" });
  if (typeof context.jsc !== "function") {
    throw new Error("challenge solver did not expose jsc()");
  }
  return context;
}

/**
 * Solve YouTube `n`/`sig` challenges with the bundled ytrust EJS solver.
 * `requests` is [{ type: "n" | "sig", challenges: string[] }].
 *
 * The player source is passed as a VM global instead of being interpolated
 * into a script string, so remote player code cannot break out of a template
 * literal and the VM timeout still applies.
 */
export function solve(player, requests, options = {}) {
  return solveWithContext(player, requests, solverContext(), options);
}

export function solveWithContext(player, requests, ctx, options = {}) {
  const preprocessed = typeof options.preprocessed === "string" ? options.preprocessed : "";
  const input = preprocessed
    ? {
        type: "preprocessed",
        preprocessed_player: preprocessed,
        requests,
        output_preprocessed: false,
      }
    : {
        type: "player",
        player,
        requests,
        output_preprocessed: true,
      };
  ctx.__ytrust_input = JSON.stringify(input);
  let output;
  try {
    output = vm.runInContext("jsc(JSON.parse(__ytrust_input))", ctx, {
      filename: "yt.solver.run.js",
      timeout: SOLVE_TIMEOUT_MS,
    });
  } finally {
    delete ctx.__ytrust_input;
  }
  if (!output || typeof output !== "object") {
    throw new Error("challenge solver returned an invalid result");
  }
  if (output.type === "error") {
    throw new Error(String(output.error ?? "challenge solver failed"));
  }
  return output;
}

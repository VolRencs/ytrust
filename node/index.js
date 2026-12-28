import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const require = createRequire(import.meta.url);

let native;
let nativeLoadError;
try {
  native = require("./native.cjs");
} catch (error) {
  nativeLoadError = error;
}

function requireNative() {
  if (!native) {
    const detail =
      nativeLoadError instanceof Error ? nativeLoadError.message : String(nativeLoadError ?? "unknown error");
    throw new YtrustError("NATIVE_LOAD", `native addon is unavailable: ${detail}`, { cause: nativeLoadError });
  }
  return native;
}

const ERROR_CODES = [
  ["NATIVE_LOAD", /native addon is unavailable|Cannot find native binding|Failed to load native binding/i],
  ["AGE_RESTRICTED", /age.?restricted|confirm your age/i],
  ["BOTCHECK", /confirm you.?re not a bot|sign in to confirm you.?re not a bot|requires login|login required/i],
  ["PRIVATE", /private video|video is private/i],
  ["FORMAT_NOT_FOUND", /format not available|no format matched/i],
  [
    "UNAVAILABLE",
    /unavailable|does not exist|removed|terminated|isn['’]?t available|is not available|not available|members[- ]only|channel's members/i,
  ],
  ["CHALLENGE_FAILED", /challenge|player js|cipher/i],
  ["FFMPEG", /ffmpeg/i],
  ["COOKIES", /cookie/i],
  [
    "UNSUPPORTED_URL",
    /not a YouTube URL|unsupported YouTube URL|only YouTube is supported|channel URLs are not supported/i,
  ],
  [
    "INVALID_INPUT",
    /invalid (url|playlist|search|download section|video id|numeric filter)|search query is empty|playlist items start at 1|playlist URL has no list parameter|multiple download sections|unsupported format (selector|filter)|unclosed format filter|empty format selector/i,
  ],
  ["NO_AUDIO", /no audio/i],
  ["TIMEOUT", /timed out|timeout/i],
  ["HTTP", /HTTP \d{3}|status \d{3}/i],
  ["IO", /I\/O:|os error|no such file|broken pipe/i],
  ["NETWORK", /request failed|connection|dns|tls|network|unreachable/i],
  ["INVALID_RESPONSE", /JSON:|invalid JSON|no video details|no streaming data|invalid response/i],
];

const KNOWN_CODES = new Set([...ERROR_CODES.map(([code]) => code), "UNKNOWN"]);

export class YtrustError extends Error {
  constructor(code, message, options) {
    super(message, options);
    this.name = "YtrustError";
    this.code = code;
  }
}

const ERROR_PREFIX = /^\[([A-Z_]+)\]\s*([\s\S]*)$/;

export function errorCode(message) {
  const text = String(message ?? "");
  const prefixed = ERROR_PREFIX.exec(text);
  if (prefixed && KNOWN_CODES.has(prefixed[1])) return prefixed[1];
  for (const [code, pattern] of ERROR_CODES) {
    if (pattern.test(text)) return code;
  }
  return "UNKNOWN";
}

function toYtrustError(error) {
  if (error instanceof YtrustError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const match = ERROR_PREFIX.exec(message);
  if (match && KNOWN_CODES.has(match[1])) {
    return new YtrustError(match[1], match[2], { cause: error });
  }
  return new YtrustError(errorCode(message), message, { cause: error });
}

export function version() {
  return requireNative().version();
}

const OPTION_KEYS = new Set([
  "cookiesPath",
  "cookiesFromBrowser",
  "proxy",
  "timeout",
  "playlistLimit",
  "playlistItems",
  "noPlaylist",
  "ensurePlayable",
  "solveChallenges",
]);

/** Options handled in JavaScript and never forwarded to the native addon. */
const JS_ONLY_OPTION_KEYS = new Set(["ensurePlayable"]);

function nativeOptions(options) {
  const forwarded = {};
  for (const [key, value] of Object.entries(options)) {
    if (!JS_ONLY_OPTION_KEYS.has(key)) forwarded[key] = value;
  }
  return forwarded;
}

function normalizeOptions(options) {
  if (options == null) return {};
  if (typeof options !== "object" || Array.isArray(options)) {
    throw new YtrustError("INVALID_INPUT", "options must be an object");
  }
  const normalized = {};
  for (const [key, value] of Object.entries(options)) {
    if (!OPTION_KEYS.has(key)) {
      throw new YtrustError("INVALID_INPUT", `unknown option: ${key}`);
    }
    if (value != null) normalized[key] = value;
  }
  for (const key of ["timeout", "playlistLimit"]) {
    if (normalized[key] == null) continue;
    if (typeof normalized[key] !== "number" || !Number.isInteger(normalized[key])) {
      throw new YtrustError("INVALID_INPUT", `${key} must be an integer`);
    }
    if (normalized[key] < 1 || normalized[key] > 0xffffffff) {
      throw new YtrustError("INVALID_INPUT", `${key} must be between 1 and 4294967295`);
    }
  }
  for (const key of ["cookiesPath", "cookiesFromBrowser", "proxy", "playlistItems"]) {
    if (normalized[key] == null) continue;
    if (typeof normalized[key] !== "string" || normalized[key].length === 0) {
      throw new YtrustError("INVALID_INPUT", `${key} must be a non-empty string`);
    }
  }
  if (normalized.noPlaylist != null && typeof normalized.noPlaylist !== "boolean") {
    throw new YtrustError("INVALID_INPUT", "noPlaylist must be a boolean");
  }
  if (normalized.ensurePlayable != null && typeof normalized.ensurePlayable !== "boolean") {
    throw new YtrustError("INVALID_INPUT", "ensurePlayable must be a boolean");
  }
  if (normalized.solveChallenges != null && typeof normalized.solveChallenges !== "boolean") {
    throw new YtrustError("INVALID_INPUT", "solveChallenges must be a boolean");
  }
  return normalized;
}

function normalizeInput(input) {
  if (typeof input !== "string" || input.trim().length === 0) {
    throw new YtrustError("INVALID_INPUT", "input must be a non-empty YouTube URL or search query");
  }
  return input;
}

const PLAYER_JS_CACHE = new Map();
const PREPROCESSED_PLAYER_CACHE = new Map();
const SOLVED_N_CACHE = new Map();
const SOLVED_SIG_CACHE = new Map();
const INFLIGHT_SOLVES = new Map();
const UNRESOLVED_FORMATS = new WeakSet();
const PLAYER_JS_CACHE_LIMIT = 4;
const CHALLENGE_CACHE_LIMIT = 1024;
const PREPROCESSED_DISK_ENTRIES = 8;
const PREPROCESSED_DISK_MAX_BYTES = 64 * 1024 * 1024;

const PREPROCESSED_CACHE_VERSION = (() => {
  try {
    const manifest = JSON.parse(readFileSync(new URL("./solver/manifest.json", import.meta.url), "utf8"));
    const hash = typeof manifest.sha256 === "string" ? manifest.sha256.slice(0, 16) : "";
    return /^[0-9a-f]{16}$/.test(hash) ? hash : null;
  } catch {
    return null;
  }
})();

let playerCacheRoot;
function preprocessedCacheRoot() {
  if (playerCacheRoot !== undefined) return playerCacheRoot;
  const disabled = /^(?:1|true|yes|on)$/i.test((process.env.YTRUST_NO_PLAYER_CACHE ?? "").trim());
  if (!PREPROCESSED_CACHE_VERSION || disabled) {
    playerCacheRoot = null;
    return playerCacheRoot;
  }
  let base = process.env.YTRUST_PLAYER_CACHE_DIR?.trim();
  if (!base) {
    const xdg = process.env.XDG_CACHE_HOME?.trim();
    if (xdg) base = xdg;
    else if (process.platform === "win32")
      base = process.env.LOCALAPPDATA?.trim() || join(homedir(), "AppData", "Local");
    else if (process.platform === "darwin") base = join(homedir(), "Library", "Caches");
    else base = join(homedir(), ".cache");
    base = join(base, "ytrust", "player-cache");
  }
  playerCacheRoot = join(base, PREPROCESSED_CACHE_VERSION);
  return playerCacheRoot;
}

function preprocessedCacheFile(playerUrl) {
  const root = preprocessedCacheRoot();
  if (!root) return null;
  return join(root, `${createHash("sha256").update(playerUrl).digest("hex")}.preprocessed`);
}

async function loadPreprocessedFromDisk(playerUrl) {
  const file = preprocessedCacheFile(playerUrl);
  if (!file) return null;
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size === 0 || info.size > PREPROCESSED_DISK_MAX_BYTES) return null;
    const value = await readFile(file, "utf8");
    return value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

async function prunePreprocessedCache(dir, keep) {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".preprocessed")) continue;
    const full = join(dir, entry.name);
    try {
      const info = await stat(full);
      files.push({ full, mtime: info.mtimeMs });
    } catch {
      // A concurrent process may have removed it.
    }
  }
  if (files.length <= PREPROCESSED_DISK_ENTRIES) return;
  files.sort((a, b) => a.mtime - b.mtime);
  let remaining = files.length;
  for (const file of files) {
    if (remaining <= PREPROCESSED_DISK_ENTRIES) break;
    if (file.full === keep) continue;
    try {
      await rm(file.full, { force: true });
      remaining -= 1;
    } catch {
      // Best-effort cache cleanup.
    }
  }
}

async function savePreprocessedToDisk(playerUrl, value) {
  const file = preprocessedCacheFile(playerUrl);
  if (!file || typeof value !== "string" || value.length === 0) return;
  if (Buffer.byteLength(value, "utf8") > PREPROCESSED_DISK_MAX_BYTES) return;
  const dir = dirname(file);
  const temp = join(dir, `.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
  try {
    await mkdir(dir, { recursive: true });
    await writeFile(temp, value, "utf8");
    try {
      await rename(temp, file);
    } catch {
      await rm(file, { force: true });
      await rename(temp, file);
    }
    await prunePreprocessedCache(dir, file);
  } catch {
    await rm(temp, { force: true }).catch(() => {});
  }
}

async function deletePreprocessedFromDisk(playerUrl) {
  const file = preprocessedCacheFile(playerUrl);
  if (file) await rm(file, { force: true }).catch(() => {});
}

async function preprocessedFor(playerUrl) {
  if (!playerUrl) return undefined;
  const cached = PREPROCESSED_PLAYER_CACHE.get(playerUrl);
  if (cached) {
    remember(PREPROCESSED_PLAYER_CACHE, playerUrl, cached, PLAYER_JS_CACHE_LIMIT);
    return cached;
  }
  const fromDisk = await loadPreprocessedFromDisk(playerUrl);
  if (fromDisk) remember(PREPROCESSED_PLAYER_CACHE, playerUrl, fromDisk, PLAYER_JS_CACHE_LIMIT);
  return fromDisk ?? undefined;
}

function warn(message, error) {
  process.emitWarning(error ? `${message}: ${error.message}` : message, { code: "YTRUST_CHALLENGE" });
}

function remember(cache, key, value, limit = CHALLENGE_CACHE_LIMIT) {
  if (cache.has(key)) cache.delete(key);
  if (cache.size >= limit) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, value);
}

function challengeValue(url) {
  try {
    return new URL(url).searchParams.get("n");
  } catch {
    return null;
  }
}

function encodeQueryValue(value) {
  return encodeURIComponent(value).replace(/[!'()*]/g, (character) => {
    return `%${character.charCodeAt(0).toString(16).toUpperCase()}`;
  });
}

function setQueryParam(rawUrl, key, value) {
  const question = rawUrl.indexOf("?");
  const base = question >= 0 ? rawUrl.slice(0, question) : rawUrl;
  const query = question >= 0 ? rawUrl.slice(question + 1) : "";
  const pairs = query
    .split("&")
    .filter(Boolean)
    .filter((pair) => pair.split("=")[0] !== key);
  pairs.push(`${key}=${encodeQueryValue(value)}`);
  return `${base}?${pairs.join("&")}`;
}

function cipherParams(format) {
  const raw = format?.signature_cipher ?? format?.cipher;
  if (typeof raw !== "string" || !raw) return null;
  const params = new URLSearchParams(raw);
  const url = params.get("url");
  if (!url) return null;
  return { url, s: params.get("s"), sp: params.get("sp") || "signature" };
}

function cacheKey(playerUrl, challenge) {
  return `${playerUrl}\u0000${challenge}`;
}

async function playerSource(url, options) {
  const cached = PLAYER_JS_CACHE.get(url);
  if (cached) {
    remember(PLAYER_JS_CACHE, url, cached, PLAYER_JS_CACHE_LIMIT);
    return cached;
  }
  const pending = Promise.resolve()
    .then(() => requireNative().fetchPlayerJs(url, options))
    .catch((error) => {
      if (PLAYER_JS_CACHE.get(url) === pending) PLAYER_JS_CACHE.delete(url);
      throw error;
    });
  remember(PLAYER_JS_CACHE, url, pending, PLAYER_JS_CACHE_LIMIT);
  return pending;
}

async function singleFlight(key, work) {
  const existing = INFLIGHT_SOLVES.get(key);
  if (existing) return existing;
  const pending = Promise.resolve()
    .then(work)
    .finally(() => {
      if (INFLIGHT_SOLVES.get(key) === pending) INFLIGHT_SOLVES.delete(key);
    });
  INFLIGHT_SOLVES.set(key, pending);
  return pending;
}

async function solveInWorker(player, requests, playerUrl, loadPlayer, preprocessed = undefined) {
  const { solve } = await import("./solver/pool.js");
  let output;
  let usedPreprocessed = false;
  const cached = preprocessed ?? (playerUrl ? await preprocessedFor(playerUrl) : undefined);

  if (cached) {
    try {
      output = await solve("", requests, { preprocessed: cached });
      usedPreprocessed = true;
    } catch {
      if (playerUrl) {
        PREPROCESSED_PLAYER_CACHE.delete(playerUrl);
        await deletePreprocessedFromDisk(playerUrl);
      }
    }
  }
  if (!output) {
    const source = player || (loadPlayer ? await loadPlayer() : player);
    output = await solve(source, requests);
  }

  if (!usedPreprocessed && playerUrl && typeof output?.preprocessed_player === "string") {
    remember(PREPROCESSED_PLAYER_CACHE, playerUrl, output.preprocessed_player, PLAYER_JS_CACHE_LIMIT);
    void savePreprocessedToDisk(playerUrl, output.preprocessed_player).catch(() => {});
    delete output.preprocessed_player;
  }
  return output;
}

function responseData(responses, requests) {
  const data = {};
  for (let index = 0; index < requests.length; index += 1) {
    const response = responses[index];
    if (response?.type === "result" && response.data) {
      data[requests[index].type] = response.data;
    }
  }
  return data;
}

async function ensurePlayerUrl(result, options) {
  if (typeof result?.player_js_url === "string" && result.player_js_url) return result.player_js_url;
  if (typeof result?.id !== "string" || !result.id) return null;
  try {
    const url = await requireNative().playerJsUrl(result.id, options);
    if (typeof url === "string" && url) {
      result.player_js_url = url;
      return url;
    }
  } catch (error) {
    warn("could not resolve player JS URL", error);
  }
  return null;
}

function collectFormats(result) {
  const formats = [];
  if (result?.best_audio) formats.push(result.best_audio);
  if (Array.isArray(result?.formats)) formats.push(...result.formats);
  return formats;
}

async function applyChallenges(result, options, formats = collectFormats(result)) {
  const knownPlayerUrl = typeof result?.player_js_url === "string" ? result.player_js_url : "";
  const sigChallenges = new Set();
  const nChallenges = new Set();
  let needsWork = false;
  for (const format of formats) {
    if (!format) continue;
    const cipher = cipherParams(format);
    if (cipher?.s) {
      needsWork = true;
      if (!SOLVED_SIG_CACHE.has(cacheKey(knownPlayerUrl, cipher.s))) sigChallenges.add(cipher.s);
    } else if (cipher && !format.url) {
      format.url = cipher.url;
      format.needs_challenge = Boolean(challengeValue(format.url));
      delete format.signature_cipher;
      delete format.cipher;
    }
    const url = typeof format.url === "string" && format.url ? format.url : cipher?.url;
    const value = typeof url === "string" ? challengeValue(url) : null;
    if (value) {
      needsWork = true;
      if (!SOLVED_N_CACHE.has(cacheKey(knownPlayerUrl, value))) nChallenges.add(value);
    }
  }
  if (!needsWork) return result;

  const playerUrl = (await ensurePlayerUrl(result, options)) || knownPlayerUrl;
  if (!playerUrl) {
    warn("resolved formats need challenge solving, but the player JS URL is unknown");
  }

  if (knownPlayerUrl !== playerUrl) {
    for (const challenge of sigChallenges) {
      if (SOLVED_SIG_CACHE.has(cacheKey(playerUrl, challenge))) sigChallenges.delete(challenge);
    }
    for (const challenge of nChallenges) {
      if (SOLVED_N_CACHE.has(cacheKey(playerUrl, challenge))) nChallenges.delete(challenge);
    }
  }

  let sigData = {};
  let nData = {};
  if (playerUrl && (sigChallenges.size || nChallenges.size)) {
    try {
      const requests = [];
      if (sigChallenges.size) requests.push({ type: "sig", challenges: [...sigChallenges].sort() });
      if (nChallenges.size) requests.push({ type: "n", challenges: [...nChallenges].sort() });
      const preprocessed = await preprocessedFor(playerUrl);
      const player = preprocessed ? "" : await playerSource(playerUrl, options);
      const key = `${playerUrl}\u0000${JSON.stringify(requests)}`;
      const output = await singleFlight(key, () =>
        solveInWorker(player, requests, playerUrl, () => playerSource(playerUrl, options), preprocessed),
      );
      const responses = Array.isArray(output?.responses) ? output.responses : [];
      const solved = responseData(responses, requests);
      sigData = solved.sig ?? {};
      nData = solved.n ?? {};
      for (const [challenge, value] of Object.entries(sigData)) {
        if (typeof value === "string") remember(SOLVED_SIG_CACHE, cacheKey(playerUrl, challenge), value);
      }
      for (const [challenge, value] of Object.entries(nData)) {
        if (typeof value === "string") remember(SOLVED_N_CACHE, cacheKey(playerUrl, challenge), value);
      }
    } catch (error) {
      warn("challenge solving failed", error);
    }
  }

  let unresolved = 0;
  for (const format of formats) {
    if (!format) continue;
    UNRESOLVED_FORMATS.delete(format);
    let formatUnresolved = false;
    const cipher = cipherParams(format);
    if (cipher) {
      let cipherResolved = false;
      if (!cipher.s) {
        format.url = cipher.url;
        cipherResolved = Boolean(format.url);
        if (cipherResolved) format.needs_challenge = false;
      } else {
        const sig = sigData[cipher.s] ?? SOLVED_SIG_CACHE.get(cacheKey(playerUrl, cipher.s));
        if (sig) {
          format.url = setQueryParam(cipher.url, cipher.sp, sig);
          cipherResolved = true;
        }
      }
      if (cipherResolved) {
        delete format.signature_cipher;
        delete format.cipher;
        format.needs_challenge = false;
      } else {
        formatUnresolved = true;
      }
    }
    if (typeof format.url === "string" && format.url) {
      const value = challengeValue(format.url);
      const replacement = value ? (nData[value] ?? SOLVED_N_CACHE.get(cacheKey(playerUrl, value))) : null;
      if (replacement) {
        format.url = setQueryParam(format.url, "n", replacement);
        format.needs_challenge = false;
      } else if (value) {
        formatUnresolved = true;
      }
    }
    if (formatUnresolved) {
      format.needs_challenge = true;
      unresolved += 1;
      UNRESOLVED_FORMATS.add(format);
    }
  }
  if (unresolved > 0) {
    warn(`${unresolved} format(s) could not be challenge-solved`);
  }
  return result;
}

function needsChallenge(format) {
  if (!format) return true;
  if (format.needs_challenge != null) return Boolean(format.needs_challenge);
  if (format.signature_cipher || format.cipher) return true;
  return false;
}

function isPlayable(format) {
  return Boolean(
    format &&
      typeof format.url === "string" &&
      format.url &&
      !needsChallenge(format) &&
      !UNRESOLVED_FORMATS.has(format),
  );
}

function markPlayable(result) {
  if (result?.best_audio) result.best_audio.playable = isPlayable(result.best_audio);
  if (Array.isArray(result?.formats)) {
    for (const format of result.formats) {
      if (format) format.playable = isPlayable(format);
    }
  }
  return result;
}

function audioRate(format) {
  return Number(format.abr ?? format.tbr ?? 0);
}

function isOpus(format) {
  return typeof format.acodec === "string" && format.acodec.toLowerCase().startsWith("opus");
}

function pickPlayableAudio(formats) {
  if (!Array.isArray(formats)) return null;
  let best = null;
  let bestKey = null;
  for (const format of formats) {
    if (!isPlayable(format)) continue;
    const hasAudio = typeof format.acodec === "string" && format.acodec !== "none";
    if (!hasAudio && format.protocol !== "m3u8_native") continue;
    const key = audioKey(format);
    if (!best || compareKeys(key, bestKey) > 0) {
      best = format;
      bestKey = key;
    }
  }
  return best;
}

function compareKeys(a, b) {
  for (let index = 0; index < a.length; index += 1) {
    if (a[index] === b[index]) continue;
    return a[index] > b[index] ? 1 : -1;
  }
  return 0;
}

function formatKey(format) {
  const track = format?.audio_track?.id ?? "";
  if (typeof format?.format_id === "string" && format.format_id) {
    return `id:${format.format_id}:${track}`;
  }
  return `${format?.url ?? ""}\u0000${format?.signature_cipher ?? format?.cipher ?? ""}`;
}

function audioKey(format) {
  return [
    format.protocol === "m3u8_native" ? 0 : 1,
    format.audio_track?.audio_is_default ? 1 : 0,
    format.vcodec === "none" ? 1 : 0,
    isOpus(format) ? 1 : 0,
    audioRate(format),
  ];
}

function compareAudioCandidates(a, b) {
  return compareKeys(audioKey(b), audioKey(a));
}

function audioCandidates(result) {
  const candidates = [];
  const seen = new Set();
  const add = (format) => {
    if (!format) return;
    const hasAudio = typeof format.acodec === "string" && format.acodec !== "none";
    if (!hasAudio && format.protocol !== "m3u8_native") return;
    const key = formatKey(format);
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(format);
  };
  add(result?.best_audio);
  const formats = Array.isArray(result?.formats) ? [...result.formats] : [];
  formats.sort(compareAudioCandidates);
  for (const format of formats) add(format);
  return candidates;
}

async function ensureFormatPlayable(format, options) {
  if (!format || typeof format.url !== "string" || !format.url) return false;
  const headers = format.http_headers ?? {};
  const userAgent = headers["User-Agent"] ?? headers["user-agent"];
  const referer = headers.Referer ?? headers.referer;
  try {
    await requireNative().warmUp(
      format.url,
      typeof userAgent === "string" ? userAgent : undefined,
      typeof referer === "string" ? referer : undefined,
      nativeOptions(options),
    );
    return true;
  } catch {
    return false;
  }
}

export async function resolve(input, options = {}) {
  let result;
  try {
    const source = normalizeInput(input);
    const normalized = normalizeOptions(options);
    if (normalized.ensurePlayable === true) {
      throw new YtrustError("INVALID_INPUT", "ensurePlayable is only supported by resolveAudio");
    }
    const forwarded = nativeOptions(normalized);
    result = await requireNative().resolve(source, forwarded);
    if (normalized.solveChallenges !== false) {
      result = await applyChallenges(result, forwarded);
    }
    if (result?.best_audio && !isPlayable(result.best_audio)) {
      const alternative = pickPlayableAudio(result.formats);
      if (alternative) result.best_audio = alternative;
    }
    return markPlayable(result);
  } catch (error) {
    throw toYtrustError(error);
  }
}

/**
 * Resolve a single video and return its best playable audio stream together
 * with the HTTP headers required to fetch it.
 */
export async function resolveAudio(input, options = {}) {
  try {
    const source = normalizeInput(input);
    const normalized = normalizeOptions(options);
    if (normalized.solveChallenges === false) {
      throw new YtrustError("INVALID_INPUT", "solveChallenges=false is not supported by resolveAudio");
    }
    const forwarded = nativeOptions(normalized);
    const result = await requireNative().resolve(source, {
      ...forwarded,
      noPlaylist: true,
    });
    if (result?._type !== "video") {
      throw new YtrustError("NO_AUDIO", `no audio format found for ${source}`);
    }

    const candidates = audioCandidates(result);
    let chosen = null;

    // Solve only the most likely audio formats first. The full solve below is
    // a safety net for unusual players where the preferred format is unusable.
    for (const candidate of candidates.slice(0, 3)) {
      await applyChallenges(result, forwarded, [candidate]);
      if (isPlayable(candidate)) {
        chosen = candidate;
        break;
      }
    }

    if (!chosen) {
      await applyChallenges(result, forwarded);
      chosen = pickPlayableAudio(candidates) ?? pickPlayableAudio(result.formats);
    }

    if (!chosen) {
      const code = result.best_audio ? "CHALLENGE_FAILED" : "NO_AUDIO";
      throw new YtrustError(code, `no playable audio format found for ${source}`);
    }

    if (normalized.ensurePlayable && chosen.protocol !== "m3u8_native") {
      const ensureCandidates = candidates.filter(
        (candidate) => isPlayable(candidate) && candidate.protocol !== "m3u8_native",
      );
      if (!ensureCandidates.includes(chosen)) {
        ensureCandidates.unshift(chosen);
      }
      let ensured = null;
      for (const candidate of ensureCandidates) {
        if (await ensureFormatPlayable(candidate, normalized)) {
          ensured = candidate;
          break;
        }
      }
      if (!ensured) {
        throw new YtrustError("HTTP", `audio URL is still rejected by YouTube after retries for ${source}`);
      }
      chosen = ensured;
    }

    return {
      ...chosen,
      playable: true,
      id: result.id,
      title: result.title,
      duration: result.duration,
      thumbnail: result.thumbnail,
      webpage_url: result.webpage_url,
      uploader: result.uploader,
      channel: result.channel,
      upload_date: result.upload_date,
      is_live: result.is_live,
    };
  } catch (error) {
    throw toYtrustError(error);
  }
}

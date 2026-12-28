# Changelog

## 1.7.2

### Changed

- Code cleanup: removed the unused `SolveReport::attempted` field, the
  redundant playlist continuation fallback traversal, duplicate subtitle
  format validation, an always-`None` `parse_video_info` argument,
  unreachable browser-cookie branches, and dead HTTP error-body buffering.
  Simplified cookie database snapshot ownership and deduplicated error
  classification patterns.

## 1.7.1

### Added

- Persistent preprocessed-player cache shared by the CLI and Node module,
  stored under the platform cache directory (`ytrust/player-cache`) and keyed
  by the exact player URL plus the solver bundle hash. Repeated resolves skip
  fetching and preprocessing the multi-megabyte player JS (cache keeps up to 8
  entries per solver version, 64 MiB max per entry). `YTRUST_NO_PLAYER_CACHE=1`
  disables it; `YTRUST_PLAYER_CACHE_DIR` overrides the cache root.
- Player JS variant override for player id `75013312`, matching yt-dlp
  2026.12.12 (`tv-player-ias-tcl`).

### Fixed

- Format parsing now accepts numeric fields (`itag`, bitrates, dimensions,
  fps) encoded as JSON strings, mirroring yt-dlp's numeric-string handling
  fixes and preventing those formats from being dropped.

- Restored the `ytcfg`-selected player JS URL for `tv_samsung` (removed the
  forced `player_ias_tcl` rewrite introduced in 1.7.0). YouTube already
  returns the matching `player_es6_tcl` variant for TVHTML5; forcing the
  larger variant grew the solver input by ~0.4 MB and slowed full `-J`
  resolves by about 1 second. `tv_downgraded` keeps the `tcl` variant and
  8-digit STS behavior. Player JS/STS fallback and cache invalidation fixes
  from 1.7.0 remain.

## 1.7.0

### Changed

- Updated direct and transitive dependencies: `rusqlite` 0.44.0,
  `tokio` 1.55.1, `thiserror` 2.0.27, `tracing` 0.1.45,
  `tracing-subscriber` 0.3.24, `napi` 3.18.0, `napi-derive` 3.9.0 and
  `napi-build` 2.8.0. The pinned toolchain is Rust 1.101.0 and the MSRV is
  1.101.
- Updated Node tooling: Biome 2.6.12, `@napi-rs/cli` 3.13.0,
  `@types/node` 26.6.12, `meriyah` 7.4.7 and TypeScript 7.1.2. The EJS
  solver bundle was rebuilt with meriyah 7.4.7 (manifest and SHA-256 updated).
- CI and release workflows now use Rust 1.101.0 and pnpm 12.31.0, matching the
  workspace package manager.
- Both TVHTML5 clients now solve challenges with the `tcl` player variant and
  an 8-digit signature timestamp (`FORCE_STS_SUFFIX` parity with yt-dlp);
  `tv_samsung` still reads `STS` from `ytcfg` for its fast path, while
  `tv_downgraded` reads it from the tcl player JS.

### Fixed

- A valid player response is no longer discarded when the player JS URL cannot
  be resolved; its formats are kept as an unresolved fallback instead of
  failing after other clients are tried.
- Player JS URL/source caches are invalidated after challenge solver failures
  and timeouts, and the CLI solver cache evicts the oldest entry instead of
  clearing the whole cache when full.
- New YouTube playability messages (content isn't available, members-only,
  login required) map to stable `UNAVAILABLE`/`BOTCHECK` codes; the Node error
  classifier matches the same messages.
- Browser cookie loading accepts bare cookie paths (including Windows drive
  paths), CLI cookie loading no longer blocks the async runtime, and cookie
  domain matching no longer allocates a `String` per check.
- Playlist and search responses now collect entries and the continuation token
  in one traversal instead of walking each page twice.
- Node solver workers no longer inherit the host environment, and the solver
  VM has a silent `console` so remote player logs cannot corrupt the CLI
  solver's JSON-lines protocol.
- Progress byte sums saturate instead of wrapping at `u64::MAX`.
- `index.d.ts` documents `extractor`, `extractor_key` and `epoch` on video and
  playlist results.

## 1.6.0

### Changed

- Updated direct dependencies to their latest releases: `clap` 4.6.10,
  `serde` 1.0.230, `serde_json` 1.0.157, `sha2` 0.11.3, `url` 2.5.9,
  `napi` 3.17.0, `napi-derive` 3.8.0, `napi-build` 2.7.0. Transitive crates
  were refreshed with `cargo update`; the toolchain is Rust 1.100.1 and pnpm
  is 12.28.0.
- Node.js 26+ is now the only supported runtime for the CLI solver and the
  native module. Older runtimes are rejected.
- Replaced the vendored EJS 0.8.0 assets with a ytrust build of yt-dlp/ejs
  0.9.0: one self-contained `solver.min.js` (meriyah 7.4.5, astring 1.9.0)
  exposing a direct `jsc()` global, with a versioned manifest and SHA-256.
  The separate `lib.min.js`/`core.min.js` files and the 0.9 `require` shim are
  gone.
- `tcl` player variants are used as-is; the `*_tcl`/`*_tcc` → `*_vflset`
  rewrite was removed. Signature timestamps now accept 5–8 digits instead of
  truncating to 6.
- Added the `tv_downgraded` authenticated TV fallback (Cobalt UA, `tcl`
  player, 8-digit STS) and the `ios_producer` made-for-kids fallback.
- Removed the general `web_embedded` fallback, its dead client context, and
  the `WEB_EMBEDDED_*` constants. It now shares the web PO-token policy and no
  longer works without a token.
- Removed speculative player JS prefetching, the `JS_URL`/`VISITOR_DATA`
  legacy config variants, the redundant signature timestamp cache check, and
  the unresolved `partial` response fallback.
- `best_audio()` now uses a single ordering instead of four fallback passes.
- Parallel range downloads now write each range at its final offset with
  positional writes instead of serializing `seek` + `write` behind a shared
  file mutex.
- `tokio` uses explicit features instead of `full`; `clap` and
  `tracing-subscriber` are optional CLI-only dependencies, so the Node addon
  no longer compiles them.

### Fixed

- `tv_downgraded` resolves no longer mix a 5-digit Samsung STS with a `tcl`
  player, which produced different `n`/`sig` results.
- EJS solver loading no longer depends on the 0.8 bundle shape
  (`lib`/`jsc`), which broke with 0.9.0's esbuild output.

## 1.5.1

### Changed

- Removed dead code and no-op compatibility flags, and narrowed several
  internal APIs and caches to reduce memory use.
- Cookie handling now uses one shared `Arc<CookieJar>` instead of duplicating
  Cookie headers in request and download configuration.
- Parallel download state is persisted in batches instead of after every chunk.
- Node challenge URL rewriting now preserves the original query bytes, matching
  the Rust solver.

### Fixed

- `language~=`, `vcodec~=` and `acodec~=` format filters now work.
- `--no-solve` accepts `--list-audio-tracks`.
- `--merge-output-format webm` with `--embed-subs` fails before downloading.
- `resolveAudio(..., { ensurePlayable: true })` no longer fails for HLS-only
  audio, and `resolve(..., { ensurePlayable: false })` is accepted.
- Parallel downloads fall back to a single request when the server ignores
  range requests and returns HTTP 200.

## 1.5.0

### Changed

- Download locks are stored under the platform cache directory
  (`ytrust/locks`), keyed by a hash of the absolute `.part` path, instead of
  leaving `<file>.part.lock` files next to downloaded media. Existing 1.4.0
  `.part.lock` files are safe to delete.
- Signature timestamps for TVHTML5 now come from the watch page's `ytcfg.STS`,
  so cold resolves no longer download the multi-megabyte player JS before the
  player API request. On that path player JS is fetched only for challenge
  solving or the narrow reload fallback below, and its signature timestamp is
  cached for later requests.
- The player JS source cache is now LRU-bounded and deduplicates concurrent
  fetches. When challenge solving is enabled, the source download can be
  prefetched in parallel with the player API request. Cached sources are shared
  through `Arc<str>` instead of being cloned per access.
- `resolve_player_js` is only enabled when challenge solving is actually
  needed, avoiding player URL discovery for format listings.

### Fixed

- A TVHTML5 player response with `The page needs to be reloaded.` now retries
  once with a fresh signature timestamp extracted from the player JS instead of
  failing the resolve. The fallback is limited to that specific error and does
  not change the existing client order.

## 1.4.0

### Added

- Resumable parallel range downloads. A `.part.state` sidecar records completed
  chunks; interrupted downloads retry only missing ranges and never delete the
  partial media file on range errors. Incompatible state is quarantined as
  `.orphan-*`, and a `.part.lock` prevents concurrent writers.
- Selective challenge solving for downloads: the CLI now pre-selects formats
  and solves only the selected video/audio streams. Muxed-only requests skip
  the solver entirely.
- Fast metadata mode for `--simulate`, `--skip-download` and `--no-solve`:
  these paths prefer the JSLess client and do not resolve a player JS URL.
- `-c:a copy` extraction/remux for compatible audio codecs, avoiding
  AAC→AAC and Opus→Opus re-encoding.
- Node idle solver workers are retired after 60 seconds, and preprocessed
  player data is reused without transferring the raw player source again.

### Fixed

- Removed a leftover debug dump of player responses.
- Parallel downloads no longer start without a known content length or fall
  back to a single connection on the same sparse `.part`.
- Fixed container extension mapping for 3GP, Matroska, FLAC, Opus, M4A, MP3,
  WAV and MOV formats.
- Formats with unresolved challenges are no longer selected for download.
- Merge failures clean up intermediate streams, and an existing remux target
  no longer leaves the redundant merged file behind.
- FFmpeg error redaction handles `Authorization` before `Cookie`, proxy
  authorization and URL credentials.
- Release CLI builds use an Ubuntu 22.04 glibc baseline and are checked in CI.
- `--list-audio-tracks` conflicts with `-J`/`-j`; `--skip-download -o -` and
  `--embed-subs --remux-video webm` fail before network access.
- `resolve()` rejects `ensurePlayable` instead of silently ignoring it.
- System HTTP proxies and zstd responses are supported by the HTTP client.

### Removed

- The automatic muxed fallback and the `--no-fallback` flag. A persistent
  `403`/`410` now fails the selected format instead of silently switching to a
  lower-quality muxed stream; partial range state remains for an explicit retry.

## 1.3.0

### Added

- `--concurrent-fragments N` now performs parallel range requests for direct
  HTTP downloads (1-8 connections, default 1).
- `--no-solve` for metadata-only CLI runs; `resolve(..., { solveChallenges: false })`
  in the Node module. Unresolved formats are marked `needs_challenge: true`.
- Shared in-memory player JS source cache between signature-timestamp extraction
  and challenge solving.
- `needs_challenge` and `playable` fields in JSON output.

### Changed

- Cookie jars are shared via `Arc` and Cookie headers are cached per host/path.
- Node challenge timeout now matches the CLI solver timeout (30 seconds).
- Normalize `*_tcl` player JS variants to `*_vflset` so EJS can solve
  challenges when YouTube serves the newer variant.

## 1.2.0

### Added

- Added the `tv_samsung` TVHTML5 client as the primary player client, matching
  current yt-dlp defaults. It supports cookies and does not require a GVS PO
  token, so age-restricted and authenticated videos keep adaptive formats.
  TVHTML5 omits title/description metadata, so it is merged from the watch
  page's initial player response.
- Player requests now send cookies and authorization headers only to clients
  that support them; VisionOS requests no longer carry account cookies.

### Changed

- Raised the minimum Rust version to 1.100 and modernized internals to current
  standard-library APIs (`LazyLock`, `Mutex::clear_poison`, `Duration::from_mins`,
  `String::from_utf8_lossy_owned`, `floor_char_boundary`).
- Updated `rusqlite` to 0.43, the Rust dependency graph, pnpm to 12.21 and
  Biome to 2.6.8.
- The player client order is now `tv_samsung → visionos` for anonymous
  requests and `tv_samsung` for authenticated requests. VisionOS remains first
  when the JavaScript challenge solver is explicitly disabled.
- Removed the legacy Cobalt TVHTML5 client; `tv_samsung` now covers the
  PO-token-free TV path.

## 1.1.2

### Fixed

- Fresh googlevideo URLs are redirected to a cold CDN edge that can answer
  `403` for a few seconds. ytrust now retries the same URL with a short
  cold-start backoff even when `--retries 0` is used, instead of immediately
  treating the stream as rejected. The extra attempts also apply to stdout
  streaming.
- The muxed fallback is now a last resort after the cold-start retries; its
  description no longer claims that adaptive streams were rejected.
- The Node addon exposes `ensurePlayable` for `resolveAudio` (and an internal
  `warmUp` native helper) so callers can wait for the CDN edge before handing
  a URL to ffmpeg or another downloader. Documentation now warns that
  `playable: true` only means the challenge is solved, not that the CDN has
  warmed up.

## 1.1.1

### Fixed

- Adaptive video/audio streams rejected by YouTube with `403`/`410` now fall
  back to a muxed format once instead of failing the whole download. The
  fallback prefers a muxed format no taller than the requested quality and
  works for video, audio extraction and playlist entries.
- `--no-fallback` disables the muxed retry. Progress JSON emits a `fallback`
  event with the original and replacement formats.

## 1.1.0

### Fixed

- Media downloads now validate `Content-Range` before resuming, retry
  connection/body failures, and retry transient `403`/`410` CDN responses.
  ffmpeg, merge and audio-conversion outputs are written to a temporary file and
  atomically renamed, so interrupted postprocessing cannot leave a corrupt final
  file. ffmpeg children are killed on cancellation and their stderr is bounded.
- `-o -` now sends the range header required by googlevideo, exits cleanly on a
  closed pipe, and rejects playlists/multiple URLs before network access.
- `best_audio` only recommends playable URLs, audio bitrate is used correctly,
  upload dates are parsed from ISO timestamps when YouTube reports one, and
  `language=en` matches `en-US` tracks.
- Error selection now prefers `BOTCHECK`/`AGE_RESTRICTED`/`PRIVATE` over generic
  network failures; broken-pipe detection survives playlist context wrapping.
- `resolveAudio` never returns a URL with an unresolved `n`/signature challenge.
  Challenge workers ignore problematic `NODE_OPTIONS` values, and the CLI reuses
  one persistent solver process instead of starting Node for every video.
- Cookie headers are scoped by host and path, oversized cookies can no longer
  exceed the header cap, and Firefox profiles are found on Windows/macOS.

### Changed

- Progress JSON throttles before aggregation, emits phase progress during
  ffmpeg/HLS work, includes playlist metadata on all per-item events, and no
  longer blocks downloads on a slow stdout consumer.
- Playlist/search responses are traversed once per page; format selectors are
  parsed once and candidates are chosen in linear time.
- Node options are validated strictly (unknown keys and zero timeout are
  rejected), caches are bounded, and cookie loading no longer blocks the event
  loop.
- `--embed-subs` implies subtitle download, and audio-only multi-track and
  `--remux-video`/`--embed-subs` combinations are validated up front.

## 1.0.1

### Fixed

- Browser cookie loading no longer sends Google `ST-*` secure-token cookies.
  Large Firefox profiles could produce a ~400 KB `Cookie` header and fail with
  `error sending request`. Non-essential cookies are now also capped at 16 KiB,
  while authentication/consent cookies are kept first.

## 1.0.0

### Added

- CLI support for `signatureCipher` and `n` challenges through the bundled
  yt-dlp EJS solver and an external JavaScript runtime:
  `--js-runtimes node[:PATH]` / `YTRUST_JS_RUNTIMES`.
- Machine-readable `--progress-json` NDJSON events (`start`, `progress`,
  `postprocess`, `file`, `done`, `error`, `playlist`) with absolute final file
  paths, aggregate byte progress, speed, ETA and playlist indexes.
- Format filters for `language`, `language!=`, `language^=` and `language~=`.
- Multiple audio tracks in one video container via
  `--audio-multistreams`, including language metadata. Audio-only multi-select
  produces one file per language.
- `--ignore-errors`, real flat playlist output (`-j --flat-playlist`),
  `--skip-download` with thumbnail/subtitle writing, `--encoding`,
  `--windows-filenames`, `--convert-subs`, `--continue` and `--part`
  compatibility options.
- `--embed-subs`, `--remux-video` and `--audio-quality`.
- yt-dlp-style output templates such as `%(title)s [%(id)s].%(ext)s`.
- Browser profile selection by name, including Windows `Default` profiles.

### Changed

- The Rust toolchain remains pinned to the installed 1.99.1 release and the
  MSRV remains 1.99.
- Updated GitHub Actions, Biome 2.6.7, TypeScript 7 strict settings and
  transitive Rust dependencies, including the `ctutils` security fix
  (RUSTSEC-2026-0385).
- `--skip-download` now means "skip media but write requested extras", matching
  yt-dlp. `--simulate` remains a no-file mode.
- `--no-warnings` now actually suppresses warning events.
- Video JSON formats include `language`, `language` in `audio_track`, and
  `filesize_approx`; playlist entries include `playlist_index`.
- The CLI tolerates a closed stdout (`... | head`) instead of panicking with
  broken pipe.

### Fixed

- `youtu.be/ID?list=...` and Shorts/embed URLs with an attached playlist now
  resolve inline playlists correctly.
- Download retries only retry transient failures instead of 403/404 responses.
- Subtitle sidecars respect `--force-overwrites`.
- `worst` no longer selects a 4K HLS manifest just because it is the only muxed
  entry.
- Signed URLs are removed from reqwest errors and ffmpeg stderr.
- Removed the deprecated `probe()` Node.js alias.

## 0.4.3

- Cached the player JS URL for 30 minutes in the native addon, avoiding a
  watch-page request for every video.
- Cached the EJS-preprocessed player source in the Node module, cutting
  challenge-solving overhead from roughly 0.8 s to 0.1 s on subsequent videos.
- `resolveAudio()` now solves challenges for the preferred audio formats first
  and only falls back to a full solve when none of them becomes playable.
- Added solver tests for preprocessed player input.

## 0.4.2

- Fixed the Node challenge solver passing a JSON string instead of an object to
  the EJS `jsc` entrypoint, which made `resolve()` and `resolveAudio()` fail
  with `CHALLENGE_FAILED` for ciphered formats.
- Added a regression test for the solver input contract.

## 0.4.1

- Node.js 26 is now the only supported runtime.
- The Node addon CI/release build uses an isolated Rust cache key on Ubuntu
  22.04, so cached artifacts built on newer glibc cannot leak into the shipped
  addon and break loading on glibc 2.35.
- Added a CI smoke-load step for `native.cjs` to fail fast if the addon cannot
  be loaded.

## 0.4.0

### Added

- `--download-sections` now supports one time range for file downloads and
  stdout, including `HH:MM:SS`, `inf` and `*` prefixes.
- Stable structured error codes shared by Rust and the Node module:
  `FORMAT_NOT_FOUND`, `FFMPEG`, `IO`, `CHALLENGE_FAILED` and the existing codes.
- Node challenge solving runs in a bounded worker pool and player JS is fetched
  through the native proxy/timeout/cookies configuration.
- `--dump-json` now prints one object per playlist/search entry; `-J` still
  prints one playlist object per URL.

### Changed

- Shared resolve pipeline between the CLI and Node addon.
- Shared HTTP client cache, typed Innertube responses and request read timeouts.
- Search pagination now honours `playlistLimit` and fetches continuations.
- `-x` honours `-f`, falls back to muxed audio and `--audio-format` implies
  audio extraction.
- HLS and section downloads pass User-Agent/Referer/Cookie headers to ffmpeg.
- YouTube cookies are no longer sent to googlevideo/i.ytimg hosts.
- Node.js 26+ and both ESM/CommonJS are supported; the addon is built against
  glibc 2.35 for modern Linux distributions.
- `best_audio` prefers the default audio track and playable URLs.
- CLI `--quiet` hides progress and informational status; `--simulate` no longer
  writes thumbnails or subtitles.
- Filenames are truncated on UTF-8 boundaries; Windows reserved names are
  prefixed and `--restrict-filenames` replaces spaces.
- Download retries/resume validate sizes, work on Windows and do not silently
  accept stale partial files.

### Fixed

- Ciphered formats from the regular player clients now get `player_js_url`, so
  the Node solver can rewrite `sig`/`n` challenges for the main resolve path.
- `resolveAudio` never returns an empty URL; it falls back to a playable audio
  format or throws `CHALLENGE_FAILED`.
- Open-ended playlist ranges beyond the playlist length no longer fail.
- `parse_item_ranges` and playlist/search item filtering are consistent between
  CLI downloads and JSON output.
- `original_url` now contains the caller's URL for videos.
- Missing cookies files are reported as `COOKIES` instead of `UNKNOWN`.
- `--write-thumbnail` cannot overwrite the media file; manual and automatic
  subtitles no longer overwrite each other.
- `--socket-timeout`/`--timeout` are applied to response bodies as well.
- Redacted signed URLs in logs.
- `--merge-output-format` and `--audio-format` are validated before downloading.
- `--fragment-retries` is honoured as the download retry count.

## 0.3.0

- Ciphered formats (`signatureCipher`/`cipher`) are no longer discarded.
  `url` remains empty for them and the raw cipher is included in JSON.
- The Node module now solves both `sig` and `n` challenges with the bundled
  EJS solver and rebuilds ciphered URLs before returning results.
- `best_audio` falls back to HLS for live streams when no progressive audio
  format exists.
- Unified cookie header construction; the full YouTube cookie set is used for
  API/player requests.
- Added JSON and solver tests for ciphered formats.

## 0.2.0

- `watch?v=...&list=...` URLs are now resolved as inline playlists (including
  YouTube radio/mix `RD...` playlists), with `next` pagination matching
  yt-dlp. This fixes radio links returning an empty playlist.
- Added cookie authentication headers (`SAPISIDHASH`, `SAPISID1PHASH`,
  `SAPISID3PHASH`) using the account user-session ID from ytcfg.
- Added a `web_embedded` player fallback with visitor data, player JS URL and
  encrypted host flags for videos that reject the regular clients.
- Video JSON includes `player_js_url`.
- The Node module now bundles yt-dlp's EJS challenge solver and rewrites `n`
  challenge URLs before returning formats or `resolveAudio`.
- Cookie headers now include the full YouTube cookie set instead of only the
  essential names, matching yt-dlp.

## 0.1.3

- Fixed the Node package `LICENSE` file to contain the GPL-3.0 text.

## 0.1.2

- Relicensed under GPL-3.0.

## 0.1.1

- Added `http_headers` (`User-Agent`, `Referer`) and `expires_at` to every
  format in JSON output.
- Added `best_audio` to video JSON with the preferred playable audio stream.
- Added `resolveAudio()` to the Node.js module.
- Added `YtrustError` with stable error codes and `errorCode()` to the Node.js
  module.
- The Node addon now builds with the `napi` Cargo profile (`panic = "unwind"`),
  so Rust panics become rejected promises instead of aborting the host process.
- Added README docs for the CLI and Node.js API.

## 0.1.0

- Initial release: YouTube videos, Shorts, live streams, playlists, search,
  separate audio/video formats, cookies and proxies.
- CLI and napi-rs Node.js bindings.

# ytrust for Node.js

Native napi-rs bindings for [ytrust](https://github.com/VolRencs/ytrust). The
package ships a prebuilt Linux x64 glibc addon (glibc 2.35+), so no Rust
toolchain is required at install time. Node.js 26+ is supported; both ESM and
CommonJS consumers are supported.

```js
import { resolve, resolveAudio } from "ytrust";

const meta = await resolve("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
const audio = await resolveAudio("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
```

```js
const { resolveAudio } = require("ytrust");
```

## API

- `resolve(input, options?)` — metadata and formats, `yt-dlp -J` compatible.
- `resolveAudio(input, options?)` — best playable audio format plus video
  metadata. Throws `CHALLENGE_FAILED` if every audio format remains unsolvable.
  Pass `ensurePlayable: true` to retry transient googlevideo `403`s and return
  only after the URL responds successfully.
- `version()` — addon version string.
- `YtrustError` — error class with a stable `code`.
- `errorCode(message)` — classify a raw error message.

Setting `solveChallenges: false` on `resolve` skips player JS URL resolution as
well, so `player_js_url` may be `null`.

Every format includes `http_headers`, `expires_at`, `is_hls`, `language`,
`filesize_approx` (when it can be estimated) and `playable` (false while a
signature/`n` challenge is unresolved). `playable: true` means the URL is
challenge-free, not that YouTube's CDN edge has warmed up yet. Downloaders
should retry `403` for a few seconds (for ffmpeg use
`-reconnect_on_http_error 403`), or `resolveAudio(..., { ensurePlayable: true })`
will do it for you. Ciphered formats are solved with ytrust's own build of the
yt-dlp EJS 0.9.0 bundle (single self-contained file, meriyah 7.4.7, astring
1.9.0) in a bounded worker pool, and player JS is fetched through the same
proxy/timeout/cookies configuration as the API requests. This keeps challenge
solving off the Node event loop. The player JS cache deduplicates concurrent
fetches, and the preprocessed EJS player is reused across videos, so subsequent
resolves skip most of the solver warm-up cost. The preprocessed player is also
cached on disk under the platform cache directory (`ytrust/player-cache`,
shared with the CLI and keyed by the solver bundle hash), so a fresh Node
process can reuse it; set `YTRUST_NO_PLAYER_CACHE=1` to disable it or
`YTRUST_PLAYER_CACHE_DIR` to relocate it. Signature timestamps come from the
watch page's `ytcfg`; the multi-megabyte player JS is downloaded only for
challenge solving or a narrow page-reload retry. `tv_downgraded` uses the
`tcl` player variant with an 8-digit signature timestamp.

## Browser cookies

`cookiesFromBrowser` supports Firefox and Chromium-based browsers on Linux and
Windows. Chromium cookies encrypted with platform keyrings (macOS Keychain,
newer Windows app-bound encryption) are skipped with a warning; export a
`cookies.txt` or use Firefox in that case.

## Build

```bash
pnpm install
pnpm build
pnpm build:solver       # regenerate solver/solver.min.js from vendor/ejs
pnpm check:solver       # verify the committed bundle and manifest
pnpm test
pnpm test:integration   # network tests; set YTRUST_COOKIES to run the ciphered-format case
pnpm lint               # Biome
```

The release build uses the `napi` Cargo profile, which unwinds panics so napi-rs
can reject the JavaScript promise instead of aborting the host process.

## License

GPL-3.0 — see [LICENSE](https://github.com/VolRencs/ytrust/blob/main/LICENSE).

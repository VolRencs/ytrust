# Vendored yt-dlp/ejs

Source imported from [yt-dlp/ejs](https://github.com/yt-dlp/ejs) tag `0.9.0`
(commit `5af8de3bb853104ef77f0718d3f08cd75e7735f6`, Unlicense). Only the solver
sources are kept; upstream tests and build scripts are not vendored.

ytrust changes:

- `entry.ts` exposes the default export as the callable global `jsc`.
- `scripts/build-solver.mjs` bundles the solver, meriyah, and astring into one
  self-contained `solver/solver.min.js` (no runtime `require`, no separate
  `lib.min.js`).
- meriyah and astring are pinned by `node/package.json`; the build records the
  exact versions and SHA-256 in `solver/manifest.json`.

Update procedure:

1. Update `vendor/ejs` from the desired upstream tag.
2. Adjust the pinned meriyah/astring versions if upstream changed them.
3. Run `pnpm build:solver`.
4. Run `pnpm check:solver`, `pnpm test`, and the Rust test suite.
5. Update `THIRD_PARTY_NOTICES.md` if the dependency set changed.

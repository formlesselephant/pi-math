# Source

Fork of `@monotykamary/pi-math@0.5.14` (upstream <https://github.com/monotykamary/pi-math>), installed via `git:github.com/formlesselephant/pi-math` in Pi's `settings.json`. Upstream MIT license, documentation, and sources are retained.

Local changes live in `src/` (including `tex-scan.ts`, `markdown-context.ts`, `markdown-patch.ts`, `image-layout.ts`, `renderer.ts`, `svg-renderer.ts`, `transform.ts`, and `index.ts`). Verified against host Pi `1.11.0` (`@earendil-works/pi-tui@1.11.0`). Run `npm test` (or `node test/regression.mjs`) to execute the lightweight regression suite against the locally installed Pi host.

Upstream npm installation (`~/.pi/agent/npm/node_modules/@monotykamary/pi-math`) may remain on disk as an unregistered rollback copy.

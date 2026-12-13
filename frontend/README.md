# Kubenoire frontend

SvelteKit + Tailwind UI, built with Bun. See the [root README](../README.md) and the `Makefile`
for how to run it; the `make` targets build the local registry (the cases) first.

| script | what |
|---|---|
| `bun run dev` | dev server (`make dev`) |
| `bun run build` | static build into `build/` (`make build`) |
| `bun run check` | types (`make check`) |
| `bun run test` | unit tests, Vitest (`src/**/*.test.ts`) |
| `bun run test:e2e` | Playwright (`e2e/`): builds, serves `build/` with `wrangler dev` and plays cases in Chromium (`make e2e`) |

Deployed as a Cloudflare Worker (`wrangler.jsonc`): static assets, plus `src/worker/` for
`/registry/*` (byte ranges and 404s). `make preview-worker` serves it locally the same way.

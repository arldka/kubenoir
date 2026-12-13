# Kubenoir

A browser-based Kubernetes detective game. You are the SRE on a noir case: read the briefing,
investigate a broken cluster from a web terminal, and fix it before the 15 minutes are up.

The cluster is real and runs in your browser tab: k3s on
[unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly. You get
a real shell with the real `kubectl`. No backend: the page is static files.

**Live demo:** https://kubenoir.arldka.cloud

Needs a browser with WebAssembly JSPI (Chrome or Edge 137+, Firefox 153+, Safari 27+) and 2 CPUs.
A case takes about 40 seconds to come up; the machine (about 100 MiB) downloads once.

## Quick start

```sh
make setup   # frontend and vm/ packages (needs Node 24+, bun, rustup)
make dev     # builds the cases' clusters (about 10 min the first time), starts the dev server
make ci      # everything the GitHub workflow runs
```

`make doctor` diagnoses a broken toolchain. See `make` for all targets.

## Testing

| command | what |
|---|---|
| `make lint` | rustfmt and clippy on the apps |
| `make test` | unit tests: apps, `vm/` (type check, judge, tooling), frontend (incl. the Worker script) |
| `make check` | frontend type check |
| `make vm-check` | plays every case's solution and alternates on its real cluster; skips ones already passed against the same cluster and rules (`FORCE=1` replays all) |
| `make e2e` | plays cases in Chromium, with the build served by `wrangler dev` as it is deployed (run `cd frontend && bunx playwright install chromium` once first) |

`make vm` skips cases whose inputs did not change (`FORCE=1` rebuilds); `VM_SCENARIO=path` limits
`make vm` and `make vm-check` to one case.

## Layout

| folder | what |
|---|---|
| `scenarios/` | one folder per case: story, rules, the cluster as YAML, solutions |
| `vm/` | the case machine: guest scripts, cluster builder, case checker, the judge (TypeScript, Node 24) |
| `apps/` | template container apps and the case registry (Rust, arm64 Linux) |
| `frontend/` | SvelteKit UI and terminal (Bun) |
| `docs/` | [scenario format](docs/scenario-format.md), [the machine](docs/vm.md), [apps](docs/apps.md), [registries](docs/registry.md) |

## Write a case

A case is a folder in `scenarios/` with a `scenario.json`, the YAML it lists and a
`solution.json`. Start from [docs/scenario-format.md](docs/scenario-format.md), then build and
check it with `make vm VM_SCENARIO=scenarios/<id>/scenario.json` and
`make vm-check VM_SCENARIO=scenarios/<id>/scenario.json`.

## Deploying

The build is static (`make build` → `frontend/build/`, the cases' clusters included). The demo is
a Cloudflare Worker serving those files (`frontend/wrangler.jsonc`), with a small script
(`frontend/src/worker/`) that answers byte ranges for the machine's files: the guest's disk image
is read in ranges and Workers' static assets ignore `Range`. Any other host must answer ranges
with `206`. CI deploys it from `main`
after all checks pass, using the `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` repository
secrets. `make preview-worker` serves the build locally the same way. The page must be served
cross-origin isolated (COOP/COEP headers, see `frontend/static/_headers`). `VITE_*` settings are
build-time (see [docs/registry.md](docs/registry.md)).

## License

MIT, see [LICENSE](LICENSE). The guest runs unkernel (GPL-2.0 kernel, MIT SDK), Alpine and k3s
under their own licenses. Sound credits: `frontend/src/lib/audio/assets/CREDITS.md`.

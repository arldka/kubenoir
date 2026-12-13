# Project Instructions: Kubenoire (Kubernetes noir detective game)

## Product Vision & Architecture
- **Name**: Kubenoire; the lowercase `kubenoire` is used for repo and package names.
- **Concept**: A 100% open-source, browser-based SRE/Kubernetes detective game. Players investigate and debug real incidents on a real cluster through a web terminal (`xterm.js`).
- **The cluster**: every case runs on k3s (one node, embedded etcd) inside [unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to WebAssembly, in the player's tab. The player gets a real shell with the real `kubectl`. Each case's cluster is built ahead of time (`make vm`: manifests applied, backstory left to run, saved) and restored when the case opens. Tooling and guest scripts in `vm/` (TypeScript run as is by Node 24, shared with the browser); see `docs/vm.md`.
- **Container apps**: what a container does is a real program, a template app in `apps/` (its own cargo workspace, static `aarch64-unknown-linux-musl` binaries) packed as an OCI image and served by the case's own registry (`apps/registry`, run on the node). Scenarios pick a template per image and configure it; see `docs/apps.md`. Template config describes the app; behavior lives in the app's code, never in `when/then` tables. Apps talk over real TCP (`kit::serve`, `kit::ask`).
- **Judging**: the judge (`vm/lib/judge.ts`, rules in `rules.ts`, command matching in `matcher.ts`) reads the scenario's `success` and `findings`, and is fed the cluster's objects, the commands the player ran (a logging `kubectl` wrapper), what they wrote (the apiserver's audit log) and the files they read (logging `cat`/`vi`/...). Outcomes `closed`, `closedWithCost`, `timeUp`. Recording scores is a separate service, not built.
- **Frontend**: SvelteKit + Tailwind CSS, powered by **Bun**. Renders narrative briefings, timers, scoreboards, and the terminal (xterm.js on the case machine's shell) in a vintage look.
- **Registries**: cases (scenario, built cluster) and the machine they run on are fetched over HTTP from configurable sources (`VITE_SCENARIO_SOURCES`) with the same layout everywhere; the local registry (`make registry` = `make vm` → `frontend/static/registry/`) is the default and ships this repo's cases. See `docs/registry.md`.
- **Community**: all scenarios, narrative lore, cluster manifests, and win/hidden validation rules are 100% open-source (public JSON and YAML files).
- **Scenarios**: a folder per case (`scenarios/<id>/`): `scenario.json` (schemaVersion 3) has the story and the rules, every Kubernetes object is YAML in the files it lists (`manifests`), plus `solution.json` and `alternates/*.json`; the format is in `docs/scenario-format.md`. Every case gets a fixed 15 minutes, and loading or restarting one restores its cluster afresh.

## Build & Test Commands
Use `make` (run `make` for the list); it sets `PATH` so rustup's toolchain wins. `make doctor` diagnoses a broken setup, `make ci` runs what the GitHub workflow (`.github/workflows/ci.yml`) runs.
- **First time**: `make setup` (frontend and `vm/` packages); `cd frontend && bunx playwright install chromium` once for the browser tests. Needs Node 24+, bun and rustup.
- **Apps**: `make apps` (arm64 Linux binaries), `make lint` (rustfmt check + clippy as errors), `make fmt`
- **Cases**: `make vm [VM_SCENARIO=path]` builds the cases' clusters into the local registry (unchanged cases are skipped; `FORCE=1` rebuilds), `make vm-check [VM_SCENARIO=path]` plays each case's solution and alternates on its restored cluster (ones already passed against the same inputs are skipped; `FORCE=1` replays)
- **Tests**: `make test` (apps, `vm/` type check and unit tests incl. the judge, frontend unit tests incl. the Worker script), `make e2e` (builds, serves the build through `wrangler dev` as it is deployed, and plays cases in Chromium)
- **Frontend**: `make dev`, `make check` (types), `make build` (dev and build build the local registry first), `make preview-worker` (the build behind its Worker, locally), `make deploy`
- **Deploy**: a Cloudflare Worker (`frontend/wrangler.jsonc`) serves the static build; its script (`frontend/src/worker/`) runs only for `/registry/*`, answering byte ranges (the guest's disk image is read in ranges, which static assets ignore) and 404s for missing files. CI deploys from `main` once every job passes.

## Sound
- Web Audio, in `frontend/src/lib/audio/`. One long ambience track (`ambience.ogg`: jazz, vinyl, rain, breathing and smoking are all mixed into it) is looped with a crossfade, plus per-keystroke typewriter sounds (`key-*.ogg`). Audio files are optional and discovered by file name; see `frontend/src/lib/audio/assets/README.md` for names, format, loop guidance and the licensing/credits rule.
- Sound starts on the player's first click or key press (browser autoplay rules); master volume and mute are saved in localStorage.

## Coding Style & Guardrails
- **Separation of Concerns**: Rules and judging live in `vm/lib` (TypeScript, shared by the browser and the Node tools); what the guest does at boot and how it logs is in `vm/guest`; what a container does is app code in `apps/`. The frontend (`/frontend`) handles UI layout, stores, and terminal rendering using Bun.
- **The cluster is real**: never re-implement Kubernetes behaviour; if a case needs something, set it up in the cluster (manifests, apps, the guest) and let k3s do it.
- **Extensibility**: Keep scenario loading and judging generic so any valid open-source scenario works from any source.
- **Explanations**: Briefly outline complex state machine changes before writing code.

# Registries: where cases come from

The game loads its case over HTTP: the scenario, its built cluster, and the machine every case
runs on. The same layout is served by the **local registry**, a folder of static files built from
this repository, and by any **remote** source. One client (`frontend/src/lib/registry.ts`) talks
to both.

## Layout

```
{source}/scenarios/index.json             [{ "id", "title", "objective", "chapter"? }]
{source}/scenarios/{id}/scenario.json     the scenario file
{source}/scenarios/{id}/case.json         its built cluster: { inputs, takenAt, k3sVersion,
                                          k3sArgs, files: { name: { sha256, size, parts } } }
{source}/scenarios/{id}/{part}            the parts of those files (images, server.tar.gz,
                                          the registry's config, the player's starting files)
{source}/machine/manifest.json            the machine: { unkernel, k3sVersion, files: {...} }
{source}/machine/{part}                   k3s, the system images, the guest scripts, the case
                                          registry, the Alpine image, unkernel.wasm
```

- **Content-named parts.** Every file is published under its content's hash and cut into parts
  of at most 20 MiB (static hosts limit file sizes), listed with its SHA-256. A part's URL never
  changes meaning, so the browser keeps it (Cache API) and checks each file it puts together.
- **A case runs on its source's machine.** The page takes `machine/` beside the `scenarios/`
  that served the case, so a source is self-contained.
- **Safe path segments.** Ids use only `A-Z a-z 0-9 . _ -`.
- **Byte ranges.** The Alpine image is read lazily: its host must answer `Range` requests with
  `206` and an exact `Content-Range` (Cloudflare Workers' static assets do not, so the demo's
  Worker cuts them itself: `frontend/src/worker/`).
- **CORS and isolation.** The page is cross-origin isolated (its CPUs are workers on shared
  memory), so a source on another origin must send CORS headers (`Access-Control-Allow-Origin`)
  or `Cross-Origin-Resource-Policy: cross-origin`.

## The local registry

`make registry` (= `make vm`) builds it into `frontend/static/registry/` (gitignored) from this
repository's sources: it builds the apps for arm64, publishes the machine, and builds each case
that has a `vm` block: boots k3s, applies its manifests, lets its backstory run, saves the cluster
(see [vm.md](vm.md)). A case whose cluster inputs did not change is skipped (`FORCE=1` rebuilds);
its `scenario.json` is still copied, so story and rule edits show at once. The index lists every
built case with a `briefing` (a scenario without one is a test fixture). The folder must be named
after the scenario's `id`.

## Pointing the game at other sources

Build-time settings (Vite env vars, e.g. in `frontend/.env.local`):

| variable | meaning | default |
|---|---|---|
| `VITE_SCENARIO_SOURCES` | comma-separated base URLs serving `scenarios/` and `machine/` | the local registry |
| `VITE_VM_KERNEL` | where the kernel comes from: `cdn` (jsDelivr, at the SDK's version), `local` (`machine/`), or a URL | `cdn` |
| `VITE_PROGRESS_URL` | the progress service (reserved, not used yet) | none |
| `VITE_SCORES_URL` | the scores and leaderboard service (reserved, not used yet) | none |

Sources are tried in order: the first that has a case wins, and a missing or unreachable one falls
through to the next. Indexes from all sources are merged (an id listed twice comes from the first).

```
VITE_SCENARIO_SOURCES=https://cases.example.com,/registry
```

## Choosing the case

The index is in campaign order (by `chapter`, then id). The page plays `?case={id}`, or else the
first case the player has not solved yet (progress lives in the browser's local storage). The case
list in the sidebar shows what is done, current and locked, and a solved case offers "Next case".
`?case=` is a plain link, not a lock: it plays any published case, which is how authors test one.
In `make dev` builds, `?scenarioUrl=https://…/scenarios/{id}/scenario.json` plays a case from any
source laid out as above.

## Writing scenarios

See [scenario-format.md](scenario-format.md) and [vm.md](vm.md). The loop:

1. Put the scenario in `scenarios/{id}/` with its manifests, a `solution.json` and, ideally,
   `alternates/*.json` (other fixes that must work too).
2. `make vm VM_SCENARIO=scenarios/{id}/scenario.json` builds its cluster;
   `make vm-check VM_SCENARIO=…` plays its solutions on it.
3. Play it with `make dev`, then open `/?case={id}`.

You only need Rust for a new kind of app (see [apps.md](apps.md)).

# The real cluster

Every case runs on a real Kubernetes in the browser tab: k3s (`v1.36.7+k3s1`, embedded etcd, one
node) inside [unkernel](https://github.com/pithings/unkernel), a Linux kernel compiled to
WebAssembly that runs arm64 programs. The player types into a real shell with the real `kubectl`.

## How a case runs

1. **Build time** (`make vm`, Node 24): for each case, boot k3s in unkernel (under Node), with
   the case's registry serving its images, `kubectl apply` its `manifests`, let it run for
   `backstory.settleSeconds` (crash loops, restarts, events), then package it
   (`boot.sh package`): an etcd snapshot, restored into a clean k3s server directory (which
   compacts etcd to the cluster without its history), tarred. The result goes to
   the local registry (`frontend/static/registry/scenarios/<id>/`, see [registry.md](registry.md)).
2. **Play** (the browser): fetch the machine's files (below), boot unkernel in workers (the page
   must be cross-origin isolated), hand the guest k3s, the images and the server directory
   through an in-memory filesystem, set the clock to when the case was saved, unpack the server
   directory and start k3s (no reset step), wait until every case pod runs again, then attach
   xterm.js to a login shell on a pty.
3. **Judging**: `vm/lib/judge.ts` (rules in `rules.ts`, command matching in `matcher.ts`, kinds
   in `kinds.ts`) runs the scenario's `success` and `findings`, shared by the browser and
   `make vm-check`. Every 3 s it is fed, through a
   `kubectl proxy` on the guest's loopback reached with `vm.fetch` (no process started per poll):
   - the cluster's objects (each kind the rules select, listed through the API);
   - the commands the player ran: the guest's `kubectl` is a wrapper (`vm/guest/kubectl`) that
     logs each command's words, exit status and a fresh id; the words are read for their verb,
     kind and names (`vm/lib/matcher.ts`), so `findings` and `forbid` match the same verbs. A command the parser
     refuses (a flag it lacks) unlocks no finding but still breaks a `forbid` of its verb
     through what it touched;
   - what each command wrote or deleted: each call acts as `detective` (in `system:masters`)
     with its id as the impersonated uid, which the apiserver's audit log
     (`vm/guest/audit-policy.yaml`: the player's writes only) records with every write. So
     `apply -f`, `delete -f`, `replace` and `patch` are judged by exactly the objects they
     touched. A command is handed to the judge one poll after it is logged, once its audit
     events (written after the apiserver answers) are in.
   - the files the player read: `cat`, `head`, `tail`, `less`, `more`, `vi` and `vim` in the
     player's shell are a wrapper (`vm/guest/readlog`) that logs each file opened (paths relative
     to the player's home), matched by the verb `cat`. Only the player's shell logs (its profile
     sets `KUBENOIRE_PLAYER`).
   The logs are read by HTTP range, from where the last poll stopped. The kinds to list come
   from the judge (`judge.kinds()`).

The guest needs no network: k3s's own images come from its air-gap tarball, and the case's
images are built from the template apps (below) and pulled from the case's own registry.

Now and then the API server's watches on etcd stall at boot and it never comes up. `boot.sh`
gives up after a minute and the host boots a new machine (once), which comes up normally.

## Files

| Path | What |
|---|---|
| `vm/guest/boot.sh` | Brings the cluster up in the guest (fresh, or restored from the snapshot). |
| `vm/guest/kubectl` | The logging `kubectl` (and the `kubectl edit` reprimand). |
| `vm/guest/readlog` | The logging `cat`/`head`/`tail`/`less`/`more`/`vi`/`vim`. |
| `vm/lib/session.ts` | The case machine and the judge loop, shared by the browser and the Node tools. |
| `vm/lib/judge.ts`, `rules.ts`, `matcher.ts`, `kinds.ts` | The judge: rules read and checked, conditions on the cluster, commands matched. |
| `vm/lib/oci.ts` | OCI image archives without Docker. |
| `vm/lib/publish.ts` | Publishing: content-named files cut into parts; k3s's images cut down to the ones used. |
| `vm/guest/audit-policy.yaml` | What the apiserver's audit log records for the judge. |
| `vm/lib/assets.ts` | Pinned downloads (k3s, its images), cached in `vm/.cache`. |
| `apps/registry` | The case's registry (see below). |
| `vm/build.ts`, `vm/check.ts` | `make vm`, `make vm-check`. |
| `frontend/src/lib/case.ts`, `machine.ts`, `terminal/Terminal.svelte` | The page's case store, downloads and terminal. |

## Delivery

`make vm` publishes every file under its content's name (`k3s.<sha256 prefix>.<n>`), cut into parts
of at most 20 MiB (static hosts limit file sizes: Cloudflare's is 25 MiB), and lists them with
their SHA-256 in `machine/manifest.json` (shared files) and `scenarios/<id>/case.json` of the
registry (see [registry.md](registry.md)).
The tab fetches the parts, keeps them in the Cache API (their names never change meaning), puts
each file back together and checks its SHA-256. Cached files that a newer build no longer lists
are dropped.

| Shared file | Size |
|---|---|
| `k3s` | 69 MiB (4 parts) |
| `system-images.tar.zst` | 21 MiB (2 parts): k3s's air-gap set cut down to pause and CoreDNS (from 159 MiB) |
| `alpine.erofs` | 3.9 MiB, one file (the SDK reads it lazily with HTTP ranges) |
| `boot.sh`, `kubectl`, `audit-policy.yaml` | a few KiB |
| A case | about 1.4 MiB (server directory 0.6 MiB, images 0.75 MiB) |

The kernel (`unkernel.wasm`, 13 MiB) comes from jsDelivr, pinned to the version of the SDK the
page runs (`https://cdn.jsdelivr.net/npm/unkernel@<version>/dist/unkernel.wasm`; it sends the
CORS and CORP headers an isolated page needs). `VITE_VM_KERNEL=local` uses the copy `make vm`
publishes instead, or set it to another URL.

## Images: template apps as Linux binaries

The template apps in `apps/` are built for `aarch64-unknown-linux-musl` (`make apps`; static,
linked with the toolchain's `rust-lld`). `kit::serve` listens on a real TCP port and `kit::ask`
makes a real connection, both speaking a minimal HTTP/1.1, so `wget` gets answers. Each
`images` entry of a scenario becomes one image: its app's binary as `/app`, run as
`/app '<config JSON>'`, on busybox's layer (from k3s's pinned image set) so exec probes and
`kubectl exec` find `sh`, `true` and the usual commands. Images are named by tag, not by digest
(a digest could not be that of the image built here).

## The case's registry

`apps/registry` runs on the guest's node (outside Kubernetes) and serves the case's images (the
unpacked `images.tar`, an OCI layout) with the Registry API's pull side. containerd uses it as
the mirror of every registry (`registries.yaml`), so pulls behave as on a real one: a tag that
was not built (`"exists": false`, or a typo) is `manifest unknown`, `imagePullPolicy` and
`:latest` mean what they mean. An `images` entry with `"auth": {"username", "password"}` needs
that login: the registry answers 401 until the pod's pull secret gives it. containerd only sends
a pull secret's credentials to the host the secret names, so such a registry is reached under its
own name (`/etc/hosts` points it at the node).

## Writing a case

The format (manifests, images, backstory, rules, findings, solutions) is in
[scenario-format.md](scenario-format.md).

## Commands

| | |
|---|---|
| `make vm` | Build every case's real cluster (`VM_SCENARIO=path` for one). Machines build side by side: `VM_JOBS=n` (default: one per 4 CPUs and 4 GiB of the host). |
| `make vm-check` | Restore each case, play its solution and each alternate through the guest's shell, require `closed`. A solution that already passed against the same cluster, scenario, machine and judge code is skipped (recorded in `vm/.state/checked.json`; `FORCE=1` plays all). |
| `make vm-test` | Type check and unit tests of the tooling and the judge. |
| `make dev`, then `/?case=<id>` | Play it. |
| `make e2e` | Play cases in Chromium, the build served by `wrangler dev` (the deployed Worker and its script). |
| `make preview-worker` | Serve the build as deployed, to play it by hand. |

## CI

The `vm` job (`.github/workflows/ci.yml`) runs `make vm-test`, `make vm` and `make vm-check`, and
hands the registry to the frontend, e2e and deploy jobs; e2e plays the build behind `wrangler dev`,
as deployed. The pinned downloads are cached by pin,
and the built cases with the record of passed checks are cached from the last successful run, so
a push that changes no case (or only its story) neither rebuilds nor replays anything. The guest
CPU is emulated, so the job is CPU-bound: the `VM_RUNNER` repository variable picks its runner
(e.g. `ubuntu-24.04-arm`).

## Measured (2026-12-10, arm64 Mac, 4 guest CPUs)

- Case ready in Chromium in 41 s on a first visit (local server), 34 s on a reload (files from
  the Cache API); 33 s under Node; about 60 s on a first visit through `wrangler dev`. Control plane up at about 17–20 s, then about 15 s until the
  kubelet has started every case container again.
- About 450 MiB used in the guest; a `kubectl get pods` round trip takes 0.6 s.
- Downloads: about 91 MiB on a first visit plus the kernel from the CDN; nothing on later ones.

## Limits

- `kubectl` plugins don't run through the wrapper (it puts impersonation flags before the verb).
- Restart builds a new machine (a full restore).
- Requires JSPI (Chrome/Edge 137+, Firefox 153+, Safari 27+) and 2+ CPUs (k3s needs the SMP
  kernel's cgroup controllers).

# VM runtime (v86): objectives, work items and tests (spec only, no code)

> Status: proposal. No implementation code until the objectives, work items and tests below are agreed and the M0 spike numbers are in.

## Context
Tabernetes' author runs real Docker images in a browser tab with **v86**, a 32-bit x86 emulator in wasm:
- Each pod gets its own VM, as in Kata Containers. The kernel boots once, and every further pod resumes from a snapshot in about **40 ms**. nginx answers after about **2 s**.
- Real TCP works between pods. The VM is about 40x slower than native.
- He rejected QEMU-wasm (14–28 s for nginx, more than 2 GB per pod) and TinyEMU (unmaintained).

Kubenoire today runs each container as a wasm32-wasip1 template app under wasmi (`engine/src/apps/`). The run is computed up front against a virtual clock into a `Program`, which `controllers/kubelet.rs` plays out. Connections go through the connectivity oracle (`engine/src/net/`). We will build our own very small, scenario-specific images rather than reuse Docker Hub ones.

**Direction:** add v86 as a second container runtime chosen per image (`runtime: "vm"`), the way Kata plugs into Kubernetes through `RuntimeClass`. The wasm apps stay the default runtime.

---

## 1. Objectives
| ID | Objective | Measured by |
|---|---|---|
| O1 | A scenario can declare an image that runs as a real Linux process in a v86 VM, next to wasm-app images in the same cluster | A case with both kinds is playable end to end in Chromium |
| O2 | VM pods behave like any pod for the player: phases, `kubectl logs`, restarts, `CrashLoopBackOff`, probes, Services and endpoints, events | The same kubectl output shapes as wasm-app pods (golden tests) |
| O3 | The engine stays the single source of truth and can still be judged and replayed: a recorded session replays to the same verdict without booting a VM | `Engine::replay` on a recorded VM session gives an identical status |
| O4 | Networking between VMs, and between VMs and wasm apps, obeys the oracle's rules (DNS search path, Service port and targetPort, ready endpoints, NetworkPolicy) | The oracle test matrix gives the same verdicts across all four directions (VM↔VM, VM↔app, app↔VM, app↔app) |
| O5 | Images are tiny, built in-repo, versioned and immutable, and served by the registry like apps | `make registry` produces them, and their size stays within budget |
| O6 | Existing scenarios and wasm apps don't change at all | `make ci` and `make scenario-check` pass with no diff in their output |
| O7 | The player can open a real shell in a VM container (`kubectl exec -it … -- sh`) | e2e test |

## 2. Non-goals (for now)
- Running arbitrary Docker Hub images. The converter may allow it later, but it's not a goal.
- 64-bit images, QEMU-wasm, GPU.
- Fast-forwarding VM time or simulating a backstory with VM pods running.
- Packet-level simulation inside the engine. Bytes flow in the JS switch, and the engine only decides admission.
- Anything that leaves the browser (the browser-only decision stands).

## 3. Decisions to make before coding
| ID | Question | Proposed default |
|---|---|---|
| D1 | Where v86 runs | One dedicated Worker per VM, or one Worker hosting all VMs: picked from the spike's numbers |
| D2 | How a VM container's time relates to the cluster clock | While any VM pod is running, `advance` is clamped to real elapsed time, and `+N min` style skips are disabled with a visible notice |
| D3 | When the oracle reads the cluster for VM connections | At connection time (VMs are long-lived). wasm apps keep the start-time snapshot |
| D4 | Whether template apps also compile to `i686-unknown-linux-musl` (one source, two runtimes, through a linux backend in `kit`) | Yes, as a later milestone (M6). Not required for M1–M5 |
| D5 | Cap on VM pods per case | Set from the spike (target 4) |
| D6 | Where the spec lives | `docs/design/vm-runtime.md` |

## 4. Performance budgets (targets, confirmed or revised by M0)
| Metric | Budget |
|---|---|
| Kernel and snapshot download (gzip) | ≤ 6 MB |
| Image size (9p blobs, gzip) | ≤ 5 MB per image |
| Pod resume from snapshot to `init` exec | ≤ 150 ms |
| Static HTTP server answering after resume | ≤ 3 s |
| Memory per VM | ≤ 64 MB guest RAM, ≤ 96 MB total per VM in the tab |
| Engine tick cost with 4 VM pods running | No regression above 5 ms per tick versus a no-VM scenario |

---

## 5. Milestones, work items, tests

### M0: Spike (throwaway branch, nothing merged)
**Objective:** confirm v86 works for us and get real numbers.

**Work:**
- M0.1 Build a minimal i386 kernel (9p root, ne2k or virtio-net, serial console, no modules) and a busybox rootfs.
- M0.2 Boot it in v86 in a Worker. Save a post-boot snapshot and resume N VMs from it.
- M0.3 Inject a per-VM 9p overlay (a different image per VM after resume) and run its entrypoint.
- M0.4 A JS virtual switch between 2 VMs. `wget` from A to an HTTP server in B.

**Exit criteria:** a table of measured resume time, memory per VM, sizes and HTTP latency against the §4 budgets, plus decisions on D1 and D5. If memory per VM is above 128 MB, revisit the design before M1.

### M1: Image toolchain (`images/`, `make images`)
**Objective:** O5.

**Work:**
- M1.1 `images/<name>/Containerfile` convention: `--platform linux/386`, `FROM scratch` or a static busybox base, static musl binaries only. A label holds the version.
- M1.2 `images/kernel/`: the kernel config plus the script that produces `vm/kernel@<version>` and its post-boot snapshot.
- M1.3 Converter: OCI image → flattened rootfs → v86 9p format (a JSON index plus content-addressed blobs). Deterministic: the same input always gives byte-identical output.
- M1.4 `make images`, wired into `make registry`, outputs to `frontend/static/registry/images/<name>@<version>/`. Document the layout in `docs/registry.md`.
- M1.5 Immutability check: a published `name@version` with different content fails the build (same rule as apps).
- M1.6 First images: `vm-httpd` (static busybox httpd plus a config) and `vm-crashy` (exits 1 after printing an error). They're for tests.

**Tests:**
- T1.1 Running the converter twice gives identical output (hash compare).
- T1.2 Converted index: every file, mode, symlink and its target are present. No absolute host paths leak in.
- T1.3 Size budget check in CI: fail if an image goes over budget.
- T1.4 Registry index lists the images, and `registry.test.ts` resolves `images/<name>@<version>`.
- T1.5 Changing the content without bumping the version fails `make registry`.

### M2: Scenario format and loader
**Objective:** scenarios can declare VM images. O6 for old scenarios.

**Work:**
- M2.1 `ImageSpec` (`controllers/config.rs`): `runtime: "app" | "vm"` (default `app`), plus `image: "<name>@<version>"` for `vm` and the optional `command`/`args` override.
- M2.2 `scenario::required_images` (alongside `required_apps`). The frontend fetches the images and the kernel before building the engine.
- M2.3 Loader rules (`scenario.rs`): if any VM image is referenced, then `now == startedAt` (no backstory), the VM pod count is at most D5, and the referenced image and kernel must be present. Errors are clear and name the field.
- M2.4 `docs/scenario-format.md` section.

**Tests:**
- T2.1 Parsing `runtime` (default, `app`, `vm`, unknown value rejected).
- T2.2 Loader rejects: a VM image with a backstory, too many VM replicas, a missing image, `vm` without `image`.
- T2.3 `required_images` lists exactly the referenced images, deduplicated.
- T2.4 All existing scenarios load with an identical state hash before and after the change.

### M3: Kubelet external-container state machine (engine, native, no v86)
**Objective:** O2 and O3. This is the core engine change, and it is fully testable natively.

**State machine:** today `start → Program{lines, exit, listens} computed → played by clock`. For `runtime: vm`:
`Waiting(ContainerCreating) → [emit StartVm intent] → Running(external, Program open) → apply Vm steps as they arrive → Terminated(exit) → normal restart policy → emit StartVm again`. Deleting the pod emits `StopVm`.

**Work:**
- M3.1 `Intent` queue in `Engine`: `StartVm { id, pod, ns, container, image, kernel, env, mounts(files at now), resolv_conf, hostname, command }` and `StopVm { id }`. `id` is unique per container start.
- M3.2 `Step::Vm { id, event }` with these events: `Log { line }`, `Listen { port }`, `Exit { code }`, `FileWrite { path, text }` (emptyDir only), `Started`. An event for an unknown or stale `id` is ignored, not an error.
- M3.3 Kubelet applies each event to the container's open `Program` at the current `now`, so the existing playback, logs, restart backoff, probes and endpoints code is reused unchanged.
- M3.4 `advance` clamp (D2) while a VM container is running. `api.rs` reports this so the UI can show it.
- M3.5 `api.rs`: `take_intents() -> JSON`, `vm_event(json)`. Both are recorded in the transcript (`frontend/src/lib/engine.ts`).
- M3.6 Exec probes against VM containers: either an intent and reply round trip, or unsupported at first with a clear event (decide in review).

**Tests (all native, `cargo test`):**
- T3.1 Starting a VM pod emits exactly one `StartVm`, with the correct env (including `valueFrom` and `envFrom`), mounts, resolv.conf and hostname.
- T3.2 `Log` events show up in `kubectl logs` with the timestamp of when they arrived. `logs --previous` works after a restart.
- T3.3 `Exit{1}` repeated leads to `CrashLoopBackOff` with the same backoff timings as a wasm app. Each restart emits a fresh `StartVm` with a new `id`. Events for the old `id` are ignored.
- T3.4 `Listen{8080}` plus a readiness HTTP probe through the bridge (stubbed) makes the pod Ready and the Service endpoints filled.
- T3.5 Deleting the pod emits `StopVm`. A rollout replaces VM pods (Stop then Start for each).
- T3.6 `FileWrite` to an emptyDir is visible to a sibling wasm-app container. A write to a configMap mount is rejected.
- T3.7 `advance(3600)` with a running VM pod is clamped. Without VM pods it's unchanged.
- T3.8 **Replay:** a recorded transcript (evals, advances, Vm steps) replayed on a fresh engine gives the identical judge status and store hash.
- T3.9 Golden kubectl output (`get pods`, `describe pod`, `get events`) for a VM pod matches the wasm-app equivalent apart from the image.

### M4: VM host in the frontend
**Objective:** O1. Run the intents for real.

**Work:**
- M4.1 `frontend/src/lib/vm/host.ts`: fetches and caches the kernel and snapshot plus images, and keeps a pool of Workers (D1).
- M4.2 `StartVm`: resume the snapshot, attach the image's 9p root plus volume files, write the env and resolv.conf, exec the entrypoint through a tiny init. Serial or stdout lines become `Log` events, and the process exit becomes `Exit`.
- M4.3 Listen detection: the init or a small agent reports listening sockets (`/proc/net/tcp` polling) as `Listen`.
- M4.4 `StopVm`: terminate it and free its memory.
- M4.5 Wire it into the engine store loop: after every `eval` or `advance`, drain `take_intents()`. Events go through `vm_event` so they're recorded.
- M4.6 Errors: an image fetch failure or a VM crash becomes `Exit{137}` plus an event, so the cluster shows something believable.

**Tests:**
- T4.1 Unit (bun, mocked v86): intents are turned into the right host calls, and events are forwarded in order.
- T4.2 Unit: StopVm frees the Worker, and starting the same container again gets a fresh VM.
- T4.3 Playwright: a `vm-httpd` pod reaches Running and `kubectl logs` shows its startup line within budget.
- T4.4 Playwright: a `vm-crashy` pod reaches CrashLoopBackOff.
- T4.5 Performance check in e2e: resume time and memory are logged and compared against §4 (warning first, failure later).

### M5: Networking through the oracle
**Objective:** O4.

**Work:**
- M5.1 JS virtual switch between the VMs' NICs, with DHCP or static IPs given by the engine (pod IP from the store).
- M5.2 DNS responder in the switch, answering through the engine (cluster names, search path, ExternalName). Same resolution code as `net::connect`.
- M5.3 Admission: a TCP SYN to a ClusterIP, Service name or pod IP calls engine `net_admit(src_pod, dst, port)`, which returns Connected, Refused or Timeout (`net::connect`, `net::policy::allows`). Decided at connection time (D3).
- M5.4 VM → VM: splice real TCP. VM → wasm app: HTTP bridge to `apps::request` (HTTP only, other protocols refused).
- M5.5 wasm app → VM (`kit::ask` with a VM target): async, so the engine emits an `HttpRequest` intent and the reply comes back as a recorded `Step::VmReply`. Define what the app sees in the meantime (the run is pre-computed). **Open design point:** wasm apps that call VM pods may need to wait for replies in a later run. Restrict this in the first version if it gets complicated.
- M5.6 `kubectl exec curl` from a wasm-app pod to a VM pod goes through the same bridge.

**Tests:**
- T5.1 Native: `net_admit` matrix (NXDOMAIN, no endpoints → refused, wrong port → timeout, NetworkPolicy deny, allowed), shared with the existing oracle tests.
- T5.2 Native: a DNS answer for a short name, `svc.ns`, the FQDN and ExternalName, matching `net::connect`.
- T5.3 Playwright: a VM client (busybox `wget`) to a VM `vm-httpd` through a Service works. After a NetworkPolicy deny, a new connection times out.
- T5.4 Playwright: a VM to a wasm `http-responder` returns its banner. A wasm `db-client`-style app to a VM server works or fails according to the restriction chosen in M5.5.
- T5.5 Replay of a session that includes `VmReply` steps is identical.

### M6: Shell and authoring polish
**Objective:** O7, plus an optional D4.

**Work:**
- M6.1 `kubectl exec -it <vm-pod> -- sh`: parser support (`parser.rs`), an `AttachVm` intent, and a second xterm pane wired to the VM's console. Ctrl-D returns to kubectl.
- M6.2 `kubectl exec` into a wasm-app pod keeps today's curl-only behavior and its message.
- M6.3 Optional D4: a linux backend in `kit` (real sockets and clock), with the `apps/*` crates building for `i686-unknown-linux-musl` into images, so the same app can switch runtime.
- M6.4 Docs: `docs/apps.md` (runtimes), `docs/scenario-format.md`, `docs/registry.md`, and the CLAUDE.md architecture paragraph.
- M6.5 A sample scenario using VM pods, with a recorded `solution.json` (including Vm steps) that `make scenario-check` replays.

**Tests:**
- T6.1 Parser: `exec -it pod -- sh`, `-c container`, unsupported command on a wasm pod.
- T6.2 Playwright: open a shell, `cat /etc/resolv.conf` shows the search path, `env` shows the pod env, and `wget` to a Service works.
- T6.3 Optional D4: the same `http-responder` scenario judged `closed` under both runtimes.
- T6.4 The sample scenario passes `make scenario-check` and `make e2e`.

---

## 6. Cross-cutting test gates (every milestone)
- `make ci` green. `make scenario-check` output for existing scenarios byte-identical to `main`.
- No new non-determinism in native engine tests (run them twice and compare hashes).
- The transcript format stays backward compatible: old recorded sessions still replay.

## 7. Risks
| Risk | Mitigation |
|---|---|
| Memory per VM too high for more than 2 pods | Measure in M0, enforce the cap (D5), keep images tiny |
| Snapshot restore with a different 9p root is fragile | Prove it in M0.3 before committing to the design |
| App → VM calls clash with pre-computed wasm runs (M5.5) | Restrict them in the first version, and revisit with real scenario needs |
| Clamped time makes VM cases feel slow | VM cases are designed around short real-time effects (a 2 s start, not minutes) |
| v86 licence (BSD-2) and kernel (GPL) redistribution | Credit them in the registry README, and ship the kernel config plus a source pointer |

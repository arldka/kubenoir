// Build every case's cluster (or SCENARIO=path/to/scenario.json's) into the local registry, frontend/static/registry (docs/registry.md). Files are
// published by lib/publish.ts: named by content, cut into parts, listed with their SHA-256.
//
//   machine/manifest.json          the shared files: k3s, system-images.tar.zst (the images k3s
//                                  runs: pause, CoreDNS), boot.sh, kubectl, readlog, registry,
//                                  audit-policy.yaml, alpine.erofs, unkernel.wasm (the page takes
//                                  the kernel from a CDN; this copy is the fallback)
//   scenarios/index.json           [{ id, title, objective, chapter? }]: every built case
//   scenarios/<id>/scenario.json   the case
//   scenarios/<id>/case.json       { inputs, takenAt, k3sVersion, k3sArgs, files: {...} }:
//     images.tar        the case's images (template apps built for arm64, see lib/oci.ts), which
//                       the case's registry serves (apps/registry)
//     registry.json, registries.yaml, hosts   how the node pulls from it
//     server.tar.gz     k3s's server directory after the backstory (`manifests` applied, then left
//                       running for `backstory.settleSeconds`), saved through an etcd snapshot and a
//                       restore so it holds the cluster without its history (guest/boot.sh package)
//     home/...          the player's starting files
//
// A case whose cluster inputs did not change since its last build (`inputs`: a hash of its
// images, manifests, files, backstory, the shared files and the build code) is not built again; FORCE=1
// builds anyway. Needs Node 24, the apps built for aarch64-unknown-linux-musl (`make apps`) and
// network access the first time (pinned downloads, cached in vm/.cache).
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { createKernel, MemoryFs } from "unkernel";

import { asset, distro, K3S_VERSION, kernelPath, read, VM_DIR } from "./lib/assets.ts";
import { imageArchive, normalizeRef, refProblem } from "./lib/oci.ts";
import type { BaseImage, CaseImage } from "./lib/oci.ts";
import { baseImage, publishFile, readPublished, trimImages, type Entry } from "./lib/publish.ts";
import { Judge } from "./lib/judge.ts";
import { CaseMachine } from "./lib/session.ts";
import { jobs, pool } from "./lib/pool.ts";
import { writeIndex } from "./index.ts";

const ROOT = dirname(VM_DIR);
/** The local registry, as any scenario source serves it (docs/registry.md). */
export const REGISTRY = join(ROOT, "frontend/static/registry");
const MACHINE = join(REGISTRY, "machine");
const CASES = join(REGISTRY, "scenarios");
const APPS = join(ROOT, "apps/target/aarch64-unknown-linux-musl/release");
/** The images k3s itself runs in a case's cluster (everything else in its air-gap set is off). */
/** The shared files a case's machine gets under /kw (the rest of manifest.json is for the SDK). */
export const SHARED = ["k3s", "system-images.tar.zst", "boot.sh", "kubectl", "readlog", "registry", "audit-policy.yaml"];
const SYSTEM_IMAGES = ["docker.io/rancher/mirrored-pause", "docker.io/rancher/mirrored-coredns-coredns"];
/** What every app image is built on: a shell and the usual commands, for exec probes and `kubectl exec`. */
const BASE_IMAGE = "docker.io/rancher/mirrored-library-busybox";
const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s`, ...a);

/** A scenario's JSON, the parts the build reads. */
export interface Scenario {
  id: string;
  title?: string;
  objective?: string;
  briefing?: string;
  chapter?: number;
  images?: Record<string, { app?: string; config?: unknown; exists?: boolean; auth?: { username: string; password: string } }>;
  files?: string[];
  /** What to `kubectl apply` (paths relative to the scenario). */
  manifests?: string[];
  backstory?: { settleSeconds?: number };
}

/** The scenario format build.ts and the judge read (docs/scenario-format.md). */
export const SCHEMA_VERSION = 3;

/** machine/manifest.json */
interface Manifest {
  unkernel: string;
  k3sVersion: string;
  files: Record<string, Entry>;
}

/** scenarios/<id>/case.json */
interface CaseMeta {
  /** What the cluster was built from (see `inputsOf`): the same inputs give the same cluster. */
  inputs: string;
  takenAt: number;
  k3sVersion: string;
  k3sArgs: string;
  files: Record<string, Entry>;
}

export function scenarios(): string[] {
  if (process.env.SCENARIO) return [process.env.SCENARIO];
  const dir = join(ROOT, "scenarios");
  return readdirSync(dir)
    .map((id) => join(dir, id, "scenario.json"))
    .filter((p) => existsSync(p));
}

function appBinary(name: string): string {
  const binary = join(APPS, name);
  if (!existsSync(binary)) throw new Error(`${binary} is missing: run make apps`);
  return binary;
}

/**
 * How the guest's containerd reaches the case's registry (apps/registry), as files for /kw/case:
 * - `registry.json`: the registry's config, with the logins `images.<ref>.auth` asks for;
 * - `registries.yaml`: k3s's mirrors: every registry is the case's;
 * - `hosts`: the registries whose images need a login, by name: containerd only sends a pull
 *   secret's credentials to the host the secret is for.
 */
export function registryFiles(scenario: Scenario): Record<string, string> {
  const auth: Record<string, string> = {};
  const hosts = new Set<string>();
  for (const [ref, spec] of Object.entries(scenario.images ?? {})) {
    if (!spec.auth) continue;
    const name = normalizeRef(ref);
    const repo = name.slice(0, name.lastIndexOf(":"));
    auth[repo] = `${spec.auth.username}:${spec.auth.password}`;
    hosts.add(repo.split("/")[0]);
  }
  const mirrors = [...hosts].map((h) => `  "${h}":\n    endpoint: ["http://${h}"]\n`).join("");
  return {
    "registry.json": JSON.stringify({ root: "/var/lib/kubenoire/registry", port: 80, auth }),
    "registries.yaml": `mirrors:\n${mirrors}  "*":\n    endpoint: ["http://127.0.0.1"]\n`,
    hosts: [...hosts].map((h) => `127.0.0.1 ${h}\n`).join(""),
  };
}

/** The case's images: each `images` entry's template app (`app: name@version`) and config. */
export function caseImages(scenario: Scenario): CaseImage[] {
  return Object.entries(scenario.images ?? {})
    .filter(([, spec]) => spec.exists !== false && spec.app)
    .map(([ref, spec]): CaseImage => {
      const problem = refProblem(ref);
      if (problem) throw new Error(`${scenario.id}: image ${ref}: ${problem}`);
      const [name] = spec.app!.split("@");
      return { ref, binary: read(appBinary(name)), args: [JSON.stringify(spec.config ?? {})] };
    });
}

/**
 * Extra k3s flags for a case, the same when it is built and played. The NetworkPolicy
 * controller costs CPU on every sync: only cases with a policy keep it.
 */
export function k3sArgs(scenario: Scenario, dir: string): string {
  const manifests = (scenario.manifests ?? []).map((ref) => readFileSync(join(dir, ref), "utf8"));
  const policies = manifests.some((text) => /^kind:\s*NetworkPolicy\s*$/m.test(text));
  return policies ? "" : "--disable-network-policy";
}

/** The files every case's machine gets under /kw, by guest path. */
async function sharedFiles(): Promise<Record<string, Uint8Array>> {
  return {
    k3s: read(await asset("k3s", log)),
    "system-images.tar.zst": new Uint8Array(trimImages(read(await asset("airgap.tar.zst", log)), SYSTEM_IMAGES)),
    "boot.sh": read(join(VM_DIR, "guest/boot.sh")),
    kubectl: read(join(VM_DIR, "guest/kubectl")),
    readlog: read(join(VM_DIR, "guest/readlog")),
    registry: read(appBinary("registry")),
    "audit-policy.yaml": read(join(VM_DIR, "guest/audit-policy.yaml")),
  };
}

async function publishShared(shared: Record<string, Uint8Array>): Promise<Manifest> {
  mkdirSync(MACHINE, { recursive: true });
  for (const f of readdirSync(MACHINE, { withFileTypes: true })) {
    if (f.isFile()) rmSync(join(MACHINE, f.name));
  }
  const files: Record<string, Entry> = {};
  for (const [name, bytes] of Object.entries(shared)) files[name] = publishFile(MACHINE, name, bytes);
  // Read by the SDK with HTTP ranges: one file.
  files["alpine.erofs"] = publishFile(MACHINE, "alpine.erofs", read(await distro()), { split: false });
  files["unkernel.wasm"] = publishFile(MACHINE, "unkernel.wasm", read(kernelPath()), { split: false });
  const unkernel = JSON.parse(readFileSync(join(VM_DIR, "node_modules/unkernel/package.json"), "utf8")).version;
  const manifest = { unkernel, k3sVersion: K3S_VERSION, files };
  writeFileSync(join(MACHINE, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

/**
 * What a case's cluster is built from, as one hash: the shared machine, the build code, and the
 * case's images (with their app binaries), manifests, starting files and `vm` block. The story
 * (title, briefing, hints) and the rules are not in it: changing them does not rebuild the cluster.
 */
function inputsOf(scenario: Scenario, dir: string, manifest: Manifest, base: BaseImage): string {
  const hash = createHash("sha256");
  const add = (label: string, bytes: Uint8Array | string) => hash.update(`${label}\0`).update(bytes).update("\0");
  add("machine", JSON.stringify(manifest.files));
  base.layers.forEach((l, i) => add(`base${i}`, l.bytes));
  for (const code of ["build.ts", "lib/oci.ts", "lib/publish.ts", "lib/session.ts"]) add(code, read(join(VM_DIR, code)));
  add("images", JSON.stringify(scenario.images ?? {}));
  for (const image of caseImages(scenario)) add(image.ref, image.binary);
  add("backstory", JSON.stringify(scenario.backstory ?? {}));
  for (const ref of [...(scenario.manifests ?? []), ...(scenario.files ?? [])]) add(ref, read(join(dir, ref)));
  return hash.digest("hex");
}

/** A case that has to be built: read and checked, with what its cluster is built from. */
interface Stale {
  path: string;
  scenario: Scenario;
  dir: string;
  inputs: string;
}

/** Read and check a case; null if its cluster is up to date (its story and rules are copied over). */
function prepare(path: string, manifest: Manifest, base: BaseImage): Stale | null {
  const scenario: Scenario = JSON.parse(readFileSync(path, "utf8"));
  const dir = dirname(path);
  if ((scenario as { schemaVersion?: unknown }).schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`${relative(ROOT, path)}: schemaVersion must be ${SCHEMA_VERSION} (docs/scenario-format.md)`);
  }
  if (scenario.id !== dir.split("/").pop()) throw new Error(`${relative(ROOT, path)}: its id is "${scenario.id}"; the folder must be named after it`);
  Judge.forScenario(scenario); // the rules are read and checked before anything is built
  const done = join(CASES, scenario.id);
  const inputs = inputsOf(scenario, dir, manifest, base);
  const built = join(done, "case.json");
  if (!process.env.FORCE && existsSync(built) && (JSON.parse(readFileSync(built, "utf8")) as CaseMeta).inputs === inputs) {
    copyFileSync(path, join(done, "scenario.json")); // the story and rules may have changed
    log(`${scenario.id}: up to date`);
    return null;
  }
  return { path, scenario, dir, inputs };
}

async function build({ path, scenario, dir, inputs }: Stale, shared: Record<string, Uint8Array>, base: BaseImage): Promise<void> {
  const done = join(CASES, scenario.id);
  // Built aside and swapped in at the end: an interrupted build leaves the last good one.
  const out = `${done}.building`;
  rmSync(out, { recursive: true, force: true });
  const args = k3sArgs(scenario, dir);
  log(`${scenario.id}: images`);
  const images = imageArchive(caseImages(scenario), base);
  const registry = registryFiles(scenario);
  const registryCase = Object.fromEntries(Object.entries(registry).map(([name, text]) => [`case/${name}`, text]));

  const machine = await CaseMachine.start({
    sdk: { createKernel, MemoryFs },
    kernel: { cpus: 4, memoryMiB: 3072, distro: await distro() },
    files: { ...shared, ...registryCase, "case/images.tar": images, "case/k3s.args": args },
    boot: { mode: "fresh" },
    onProgress: (line) => log(`${scenario.id}: ${line}`),
  });
  try {
    for (const ref of scenario.manifests ?? []) {
      const text = readFileSync(join(dir, ref), "utf8");
      // A namespace and what goes in it can be in one file: its default ServiceAccount is made
      // by a controller moments after the namespace, so retry as a person would.
      let r = await machine.vm.exec("/usr/local/bin/kubectl", ["apply", "-f", "-"], { user: "root", input: text });
      for (let tries = 0; r.exitCode !== 0 && tries < 30; tries++) {
        await new Promise((res) => setTimeout(res, 2000));
        r = await machine.vm.exec("/usr/local/bin/kubectl", ["apply", "-f", "-"], { user: "root", input: text });
      }
      if (r.exitCode !== 0) throw new Error(`${ref}: ${r.stderr}`);
      log(`${scenario.id}: applied ${ref}\n${r.stdout.trim()}`);
    }
    const settle = scenario.backstory?.settleSeconds ?? 60;
    for (let left = settle; left > 0; left -= 15) {
      await new Promise((r) => setTimeout(r, Math.min(15, left) * 1000));
      const r = await machine.sh("kubectl get pods -A --no-headers | grep -v kube-system");
      log(`${scenario.id}: ${Math.max(0, left - 15)}s of backstory left\n${r.stdout.trimEnd()}`);
    }
    const pack = await machine.sh("sh /kw/boot.sh package /tmp/server.tar.gz");
    if (pack.exitCode !== 0) throw new Error(`packaging the cluster failed:\n${pack.stdout}${pack.stderr}`);
    // Read once k3s is stopped: nothing in the saved cluster is newer, so a container that
    // started after it can only have started in the machine that restores it.
    const takenAt = await machine.now();
    const server = (await machine.vm.exec("cat", ["/tmp/server.tar.gz"], { user: "root", encoding: "buffer" })).stdout;

    const files: Record<string, Entry> = {
      "images.tar": publishFile(out, "images.tar", images),
      ...Object.fromEntries(Object.entries(registry).map(([name, text]) => [name, publishFile(out, name, Buffer.from(text))])),
      "server.tar.gz": publishFile(out, "server.tar.gz", server),
    };
    for (const ref of scenario.files ?? []) files[`home/${ref}`] = publishFile(out, ref, read(join(dir, ref)));
    const meta: CaseMeta = { inputs, takenAt, k3sVersion: K3S_VERSION, k3sArgs: args, files };
    writeFileSync(join(out, "case.json"), JSON.stringify(meta, null, 2) + "\n");
    copyFileSync(path, join(out, "scenario.json"));
    rmSync(done, { recursive: true, force: true });
    renameSync(out, done);
    log(`${scenario.id}: cluster ${server.length} bytes at ${new Date(takenAt * 1000).toISOString()} → ${relative(ROOT, done)}`);
  } finally {
    await machine.stop();
  }
}

/** A case's files as the guest sees them under /kw, read back from what was published. */
export function publishedFiles(id: string): { meta: CaseMeta; files: Record<string, Uint8Array | string> } {
  const manifest: Manifest = JSON.parse(readFileSync(join(MACHINE, "manifest.json"), "utf8"));
  const dir = join(CASES, id);
  const meta: CaseMeta = JSON.parse(readFileSync(join(dir, "case.json"), "utf8"));
  const files: Record<string, Uint8Array | string> = { "case/k3s.args": meta.k3sArgs };
  for (const name of SHARED) {
    files[name] = readPublished(MACHINE, manifest.files[name]);
  }
  for (const [name, entry] of Object.entries(meta.files)) files[`case/${name}`] = readPublished(dir, entry);
  return { meta, files };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  // Earlier layouts: apps and per-case manifests in the registry, and static/vm.
  rmSync(join(REGISTRY, "apps"), { recursive: true, force: true });
  rmSync(join(ROOT, "frontend/static/vm"), { recursive: true, force: true });
  mkdirSync(CASES, { recursive: true });
  for (const d of readdirSync(CASES, { withFileTypes: true })) {
    if (d.isDirectory() && !existsSync(join(CASES, d.name, "case.json"))) rmSync(join(CASES, d.name), { recursive: true });
  }
  const shared = await sharedFiles();
  const base = baseImage(read(await asset("airgap.tar.zst", log)), BASE_IMAGE);
  const manifest = await publishShared(shared);
  const total = Object.values(manifest.files).reduce((n, f) => n + f.size, 0);
  log(`shared files: ${(total / 1048576).toFixed(1)} MiB in ${Object.values(manifest.files).flatMap((f) => f.parts).length} files`);
  const list = scenarios();
  if (list.length === 0) log("no scenario has a `vm` block");
  // A full build: a case removed or renamed in scenarios/ leaves the registry too (a cache may
  // have brought its old folder back).
  if (!process.env.SCENARIO) {
    const ids = new Set(list.map((p) => (JSON.parse(readFileSync(p, "utf8")) as Scenario).id));
    for (const d of readdirSync(CASES, { withFileTypes: true })) {
      if (d.isDirectory() && !ids.has(d.name)) {
        rmSync(join(CASES, d.name), { recursive: true });
        log(`${d.name}: no longer a case, removed`);
      }
    }
  }
  // Each case's machine is mostly waiting (the backstory), so several are built side by side
  // (VM_JOBS; see lib/pool.ts).
  const failed: string[] = [];
  const stale: Stale[] = [];
  for (const path of list) {
    try {
      const s = prepare(path, manifest, base);
      if (s) stale.push(s);
    } catch (e) {
      failed.push(relative(ROOT, path));
      console.error((e as Error).stack ?? e);
    }
  }
  const n = jobs();
  if (stale.length) log(`building ${stale.length} case(s), ${Math.min(n, stale.length)} at a time`);
  const results = await pool(stale, n, (s) => build(s, shared, base));
  results.forEach((r, i) => {
    if (r.ok) return;
    failed.push(relative(ROOT, stale[i].path));
    console.error((r.error as Error).stack ?? r.error);
  });
  writeIndex();
  log(failed.length ? `failed: ${failed.join(", ")}` : "done");
  process.exit(failed.length ? 1 : 0);
}

import assert from "node:assert/strict";
import { test } from "node:test";

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { imageArchive, normalizeRef, refProblem, tar, untar as untarFiles } from "./oci.ts";
import { PART_BYTES, publishFile, readPublished, trimImages } from "./publish.ts";
import { registryFiles } from "../build.ts";
import { auditWrite, CaseMachine, fileTree, parseCommandLine } from "./session.ts";

/** The entries of a ustar archive: path -> bytes. */
function untar(buf: Buffer): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  for (let at = 0; at + 512 <= buf.length; ) {
    const header = buf.subarray(at, at + 512);
    if (header.every((b: number) => b === 0)) break;
    const path = header.subarray(0, 100).toString().replace(/\0.*$/s, "");
    const size = parseInt(header.subarray(124, 136).toString(), 8);
    let sum = 0;
    for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
    assert.equal(parseInt(header.subarray(148, 156).toString(), 8), sum, `checksum of ${path}`);
    files.set(path, buf.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

test("tar round-trips files with valid headers", () => {
  const files = untar(tar([{ path: "a/b.txt", bytes: Buffer.from("hello") }, { path: "empty", bytes: Buffer.alloc(0) }]));
  assert.equal(files.get("a/b.txt")!.toString(), "hello");
  assert.equal(files.get("empty")!.length, 0);
});

test("image names get Docker Hub's defaults, as containerd stores them", () => {
  assert.equal(normalizeRef("nginx:1.27"), "docker.io/library/nginx:1.27");
  assert.equal(normalizeRef("bitnami/redis"), "docker.io/bitnami/redis:latest");
  assert.equal(normalizeRef("registry.example.com/payments-api:2.4.1"), "registry.example.com/payments-api:2.4.1");
  assert.equal(normalizeRef("localhost:5000/app"), "localhost:5000/app:latest");
});

test("case images may be named by any tag, not by digest", () => {
  for (const ok of ["nginx:1.27", "nginx", "nginx:latest", "registry.example.com:5000/team/api:2.4.1"]) assert.equal(refProblem(ok), null);
  assert.match(refProblem("nginx@sha256:" + "a".repeat(64)) ?? "", /digest/);
});

test("the registry config gives logins, and names the registries that need one", () => {
  const files = registryFiles({
    id: "x",
    images: {
      "registry.example.com/badge-scanner:1.0": { app: "nginx@0.1.0", auth: { username: "scanner", password: "pw" } },
      "postgres:16": { app: "postgres@0.1.0" },
    },
  });
  assert.deepEqual(JSON.parse(files["registry.json"]).auth, { "registry.example.com/badge-scanner": "scanner:pw" });
  assert.equal(files.hosts, "127.0.0.1 registry.example.com\n");
  assert.match(files["registries.yaml"], /"registry.example.com":\n    endpoint: \["http:\/\/registry.example.com"\]/);
  assert.match(files["registries.yaml"], /"\*":\n    endpoint: \["http:\/\/127.0.0.1"\]/);
});

test("an image archive runs the binary with the config as its argument, on the base layers", () => {
  const base = { layers: [{ mediaType: "application/vnd.oci.image.layer.v1.tar+gzip", bytes: Buffer.from("busybox") }], diffIds: ["sha256:" + "b".repeat(64)] };
  const archive = untar(imageArchive([{ ref: "nginx:1.27", binary: Buffer.from("ELF"), args: ['{"port":80}'] }], base));
  const get = (path: string) => archive.get(path)!;
  const index = JSON.parse(get("index.json").toString());
  assert.equal(index.manifests[0].annotations["io.containerd.image.name"], "docker.io/library/nginx:1.27");
  const blob = (digest: string) => get(`blobs/sha256/${digest.slice(7)}`);
  const manifest = JSON.parse(blob(index.manifests[0].digest).toString());
  const config = JSON.parse(blob(manifest.config.digest).toString());
  assert.deepEqual(config.config.Entrypoint, ["/app"]);
  assert.deepEqual(config.config.Cmd, ['{"port":80}']);
  assert.equal(config.architecture, "arm64");
  assert.equal(manifest.layers.length, 2);
  assert.equal(blob(manifest.layers[0].digest).toString(), "busybox");
  assert.equal(config.rootfs.diff_ids[0], base.diffIds[0]);
  const layer = untar(blob(manifest.layers[1].digest));
  assert.equal(layer.get("app")!.toString(), "ELF");
});

const b64 = (s: string) => Buffer.from(s).toString("base64");
const commandLine = (id: string, status: number, ...args: string[]) => ["1699999999", "1700000000", String(status), id, ...args.map(b64)].join("\t") + "\n";
const audit = (id: string, verb: string, ref: object, code = 200, extra = {}) =>
  JSON.stringify({
    stage: "ResponseComplete",
    verb,
    objectRef: ref,
    responseStatus: { code },
    impersonatedUser: { username: "detective", uid: id },
    requestReceivedTimestamp: "2023-11-14T22:13:20.250Z",
    ...extra,
  }) + "\n";

test("the command log decodes to kubectl's words", () => {
  const line = commandLine("c1", 0, "logs", "deploy/api", "--tail=5", "a\tb").trimEnd();
  assert.deepEqual(parseCommandLine(line), {
    start: 1699999999,
    at: 1700000000,
    exitCode: 0,
    id: "c1",
    words: ["kubectl", "logs", "deploy/api", "--tail=5", "a\tb"],
  });
  assert.equal(parseCommandLine("garbage"), null);
});

/** A machine whose guest logs are strings this test appends to, served as the proxy does. */
function fakeMachine() {
  const logs: Record<string, string> = { "commands.log": "", "audit.log": "", "reads.log": "" };
  const vm = {
    async fetch(url: string, init?: RequestInit) {
      const body = Buffer.from(logs[url.split("/").pop()!]);
      const range = (init?.headers as Record<string, string>).Range;
      const from = Number(/bytes=(\d+)-/.exec(range)![1]);
      if (from >= body.length) return new Response(null, { status: 416 });
      return new Response(body.subarray(from), { status: 206 });
    },
  };
  const machine = new CaseMachine(vm as never);
  return { machine, logs };
}

test("a command is handed out a poll later, with the writes that carry its id", async () => {
  const { machine, logs } = fakeMachine();
  // The command is logged; its delete reaches the audit log only after this poll.
  logs["commands.log"] += commandLine("c1", 0, "delete", "-f", "x.yaml");
  logs["audit.log"] += audit("c0", "patch", { resource: "deployments", name: "earlier" });
  assert.deepEqual(await machine.newCommands(), []);
  logs["audit.log"] += audit("c1", "delete", { resource: "deployments", name: "api" });
  logs["audit.log"] += audit("c1", "create", { resource: "configmaps" }, 201, { responseObject: { metadata: { name: "made" } } });
  logs["audit.log"] += audit("c1", "create", { resource: "pods", name: "x", subresource: "exec" });
  logs["audit.log"] += audit("c1", "delete", { resource: "services", name: "refused" }, 403);
  logs["audit.log"] += audit("c2", "delete", { resource: "deployments", name: "other" }); // a later command
  logs["commands.log"] += commandLine("c2", 0, "delete", "deploy", "other");
  const [c1] = await machine.newCommands();
  assert.equal(c1.id, "c1");
  assert.deepEqual(c1.touched, [
    ["deployments", "api"],
    ["configmaps", "made"],
  ]);
  logs["reads.log"] += "1700000001\tvi\t/root/case/note.txt\n1700000002\tcat\t/etc/hosts\n";
  const [c2, read, other] = await machine.newCommands({ flush: true });
  assert.deepEqual(read.words, ["vi", "case/note.txt"], "paths are relative to the player's home");
  assert.deepEqual(other.words, ["cat", "/etc/hosts"]);
  assert.deepEqual(c2.touched, [["deployments", "other"]]);
  assert.equal(auditWrite({ stage: "ResponseStarted", objectRef: { resource: "pods", name: "a" } }), null);
});

test("published files come back whole, from parts under the size limit", () => {
  const dir = mkdtempSync(join(tmpdir(), "kubenoire-publish-"));
  const big = new Uint8Array(PART_BYTES * 2 + 5).map((_, i) => i % 251);
  const entry = publishFile(dir, "k3s", big);
  assert.equal(entry.parts.length, 3);
  assert.match(entry.parts[0], /^k3s\.[0-9a-f]{16}\.0$/);
  assert.deepEqual(readPublished(dir, entry), big);
  assert.throws(() => publishFile(dir, "erofs", big, { split: false }), /over the/);
});

test("trimming k3s's images keeps only what the kept images reach", () => {
  const json = (o: unknown) => Buffer.from(JSON.stringify(o));
  const blobs: Record<string, Buffer> = {};
  const add = (bytes: Buffer) => {
    const digest = `sha256:${Buffer.from(bytes).toString("hex").padEnd(64, "0").slice(0, 64)}`;
    blobs[digest] = bytes;
    return digest;
  };
  const image = (name: string) => {
    const layer = add(Buffer.from(`layer of ${name}`));
    const config = add(json({ config: { Env: [] }, rootfs: { diff_ids: [] } }));
    const manifest = add(json({ config: { digest: config }, layers: [{ digest: layer }] }));
    const index = add(json({ manifests: [{ digest: manifest }, { digest: "sha256:" + "f".repeat(64) }] }));
    return { digest: index, annotations: { "io.containerd.image.name": `docker.io/rancher/${name}:1` } };
  };
  const layout = tar([
    { path: "index.json", bytes: json({ schemaVersion: 2, manifests: [image("pause"), image("traefik")] }) },
    ...Object.entries(blobs).map(([d, bytes]) => ({ path: `blobs/sha256/${d.slice(7)}`, bytes })),
  ]);
  const files = untarFiles(zstdDecompressSync(trimImages(zstdCompressSync(layout), ["docker.io/rancher/pause"])));
  const index = JSON.parse(Buffer.from(files.get("index.json")!).toString());
  assert.deepEqual(index.manifests.map((m: any) => m.annotations["io.containerd.image.name"]), ["docker.io/rancher/pause:1"]);
  assert.equal([...files.keys()].filter((p) => p.startsWith("blobs/")).length, 4);
  assert.throws(() => trimImages(zstdCompressSync(layout), ["docker.io/rancher/nope"]), /not in k3s's images/);
});

test("files nest into a tree", () => {
  assert.deepEqual(fileTree({ k3s: "x", "case/home/a.yaml": "y" }), { k3s: "x", case: { home: { "a.yaml": "y" } } });
});

test("aborting a boot stops its machine at once", async () => {
  let stopped = 0;
  let end = () => {};
  const ended = new Promise<void>((r) => (end = r));
  const empty = () => new ReadableStream<Uint8Array>({ start: (c) => void ended.then(() => c.close()) });
  const vm = {
    spawn: async () => ({ stdout: empty(), stderr: empty(), ended, exitCode: null }),
    stop: async () => {
      stopped++;
      end(); // the boot script dies with its machine
    },
  };
  const sdk = { createKernel: async () => vm, MemoryFs: class {} };
  const cancel = new AbortController();
  const boot = CaseMachine.start({ sdk, kernel: {}, files: {}, boot: { mode: "fresh" }, signal: cancel.signal });
  await new Promise((r) => setTimeout(r, 10));
  cancel.abort();
  await assert.rejects(boot, { name: "AbortError" });
  assert.ok(stopped >= 1);
});

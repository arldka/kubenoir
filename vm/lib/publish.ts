// How the machine's and cases' files are published in a registry (docs/registry.md):
// - named by content (`k3s.<sha256 prefix>.<n>`), so a URL never changes meaning and the tab can
//   cache it for good;
// - cut into parts of at most PART_BYTES, under static hosts' per-file limits (Cloudflare's is
//   25 MiB);
// - listed with their SHA-256 and size, which the tab checks after putting the parts together.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

import { tar, untar, type BaseImage } from "./oci.ts";

export const PART_BYTES = 20 * 1024 * 1024;

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/**
 * Write `bytes` as `name`'s parts into `dir`; returns its manifest entry
 * `{ sha256, size, parts: [file names] }`. `split: false` keeps one file (one the SDK reads by
 * HTTP range, such as the distro image), which must then fit in a part.
 */
/** A published file: its SHA-256, size and the names of its parts. */
export interface Entry {
  sha256: string;
  size: number;
  parts: string[];
}

export function publishFile(dir: string, name: string, bytes: Uint8Array, { split = true } = {}): Entry {
  mkdirSync(dir, { recursive: true });
  const digest = sha256(bytes);
  const stem = `${name.replace(/[^A-Za-z0-9._-]/g, "_")}.${digest.slice(0, 16)}`;
  if (!split || bytes.length <= PART_BYTES) {
    if (bytes.length > PART_BYTES) throw new Error(`${name}: ${bytes.length} bytes, over the ${PART_BYTES}-byte limit`);
    writeFileSync(join(dir, stem), bytes);
    return { sha256: digest, size: bytes.length, parts: [stem] };
  }
  const parts = [];
  for (let at = 0, i = 0; at < bytes.length; at += PART_BYTES, i++) {
    const part = `${stem}.${i}`;
    writeFileSync(join(dir, part), bytes.subarray(at, at + PART_BYTES));
    parts.push(part);
  }
  return { sha256: digest, size: bytes.length, parts };
}

/** A published file put back together from `dir` (and checked), for the Node tools. */
export function readPublished(dir: string, entry: Entry): Uint8Array {
  const bytes = Buffer.concat(entry.parts.map((p) => readFileSync(join(dir, p))));
  if (sha256(bytes) !== entry.sha256) throw new Error(`${entry.parts[0]}: wrong SHA-256`);
  return new Uint8Array(bytes);
}

/**
 * k3s's air-gap images, cut down to `keep` (image names without tag, e.g.
 * `docker.io/rancher/mirrored-pause`): an OCI layout keeping only the blobs those images
 * reach. The pinned tarball has every image k3s can deploy; a case's cluster only runs a few.
 */
export function trimImages(zstBytes: Uint8Array, keep: string[]): Buffer {
  const files = untar(zstdDecompressSync(zstBytes));
  const blob = (digest: string) => files.get(`blobs/sha256/${digest.replace(/^sha256:/, "")}`);
  const index = JSON.parse(Buffer.from(files.get("index.json")!).toString("utf8"));
  const kept: any[] = index.manifests.filter((m: any) => {
    const name = m.annotations?.["io.containerd.image.name"] ?? "";
    return keep.some((k) => name.startsWith(`${k}:`));
  });
  const missing = keep.filter((k) => !kept.some((m) => m.annotations["io.containerd.image.name"].startsWith(`${k}:`)));
  if (missing.length) throw new Error(`not in k3s's images: ${missing.join(", ")}`);

  const reached = new Set<string>();
  const walk = (digest: unknown) => {
    if (typeof digest !== "string") return; // an image config's `config` holds settings, not a digest
    const bytes = blob(digest);
    if (!bytes || reached.has(digest)) return; // other platforms' blobs are not in the tarball
    reached.add(digest);
    let doc;
    try {
      doc = JSON.parse(Buffer.from(bytes).toString("utf8"));
    } catch {
      return; // a layer
    }
    for (const m of doc.manifests ?? []) walk(m.digest);
    if (doc.config) walk(doc.config.digest);
    for (const l of doc.layers ?? []) walk(l.digest);
  };
  for (const m of kept) walk(m.digest);

  const out = [
    { path: "oci-layout", bytes: files.get("oci-layout") ?? Buffer.from('{"imageLayoutVersion":"1.0.0"}') },
    { path: "index.json", bytes: Buffer.from(JSON.stringify({ ...index, manifests: kept })) },
    ...[...reached].map((d) => ({ path: `blobs/sha256/${d.replace(/^sha256:/, "")}`, bytes: blob(d)! })),
  ];
  return zstdCompressSync(tar(out));
}

/**
 * One image's layers out of k3s's air-gap set (linux/arm64), to build on: `{ layers: [{
 * mediaType, bytes }], diffIds }`. The app images use busybox's, so a container has `sh`,
 * `true` and friends for exec probes and `kubectl exec`.
 */
export function baseImage(zstBytes: Uint8Array, name: string): BaseImage {
  const files = untar(zstdDecompressSync(zstBytes));
  const blob = (digest: string) => files.get(`blobs/sha256/${digest.replace(/^sha256:/, "")}`);
  const index = JSON.parse(Buffer.from(files.get("index.json")!).toString("utf8"));
  const entry = index.manifests.find((m: any) => m.annotations?.["io.containerd.image.name"]?.startsWith(`${name}:`));
  if (!entry) throw new Error(`not in k3s's images: ${name}`);
  const json = (digest: string) => JSON.parse(Buffer.from(blob(digest)!).toString("utf8"));
  let doc = json(entry.digest);
  if (doc.manifests) {
    const arm64 = doc.manifests.find((m: any) => m.platform?.architecture === "arm64" && m.platform?.os === "linux" && blob(m.digest));
    if (!arm64) throw new Error(`${name}: no linux/arm64 image in k3s's images`);
    doc = json(arm64.digest);
  }
  const config = json(doc.config.digest);
  return {
    layers: doc.layers.map((l: any) => ({ mediaType: l.mediaType, bytes: blob(l.digest)! })),
    diffIds: config.rootfs.diff_ids,
  };
}

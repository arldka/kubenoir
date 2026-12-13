// What every case's machine is made of, pinned: the guest distro (unkernel's Alpine, pinned by
// the unkernel version in package.json), k3s for arm64 and k3s's own images. Downloaded once
// into vm/.cache and checked against their SHA-256.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const VM_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
export const CACHE = join(VM_DIR, ".cache");

export const K3S_VERSION = "v1.36.7+k3s1";
const RELEASE = `https://github.com/k3s-io/k3s/releases/download/${encodeURIComponent(K3S_VERSION)}`;
export const PINNED: Record<string, { url: string; sha256: string }> = {
  k3s: {
    url: `${RELEASE}/k3s-arm64`,
    sha256: "07c1f431b6fb6a809092a530fe3050215592b6a853f1918b8273dcfc9406b21b",
  },
  "airgap.tar.zst": {
    url: `${RELEASE}/k3s-airgap-images-arm64.tar.zst`,
    sha256: "d81cb3c154ffde6655c19f376cb594efca0393b438fd58f5bd65041d38baab0c",
  },
};

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** The local path of a pinned asset, downloading (and checking) it first if needed. */
export async function asset(name: string, log: (line: string) => void = console.log): Promise<string> {
  const pin = PINNED[name];
  const path = join(CACHE, name);
  if (existsSync(path)) return path;
  mkdirSync(CACHE, { recursive: true });
  log(`downloading ${name} (${pin.url})`);
  const res = await fetch(pin.url);
  if (!res.ok) throw new Error(`${pin.url}: HTTP ${res.status}`);
  const bytes = new Uint8Array(await res.arrayBuffer());
  const got = sha256(bytes);
  if (got !== pin.sha256) throw new Error(`${name}: SHA-256 ${got}, expected ${pin.sha256}`);
  writeFileSync(`${path}.part`, bytes);
  renameSync(`${path}.part`, path);
  return path;
}

/** The guest distro image (unkernel's Alpine, checked by the SDK). */
export async function distro(): Promise<string> {
  process.env.UNKERNEL_CACHE_DIR ??= join(CACHE, "unkernel");
  const { fetchDistro } = await import("unkernel");
  return fetchDistro("alpine");
}

/** The kernel module shipped with the SDK. */
export function kernelPath(): string {
  return join(VM_DIR, "node_modules/unkernel/dist/unkernel.wasm");
}

export const read = (path: string): Uint8Array => new Uint8Array(readFileSync(path));

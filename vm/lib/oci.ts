// OCI image archives without Docker: a case's images, each a template app's Linux binary with
// the image's config as its argument, written as one OCI image-layout tarball that containerd
// imports (k3s loads it from `agent/images/` at start).
import { createHash } from "node:crypto";

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

export interface TarFile {
  path: string;
  bytes: Uint8Array;
  mode?: number;
}

/** A base image's layers to build on (publish.ts `baseImage`). */
export interface BaseImage {
  layers: { mediaType: string; bytes: Uint8Array }[];
  diffIds: string[];
}

/** A case image: a template app's binary, run as `/app <args...>`. */
export interface CaseImage {
  ref: string;
  binary: Uint8Array;
  args: string[];
}

/** A ustar archive of `files`, in order. */
export function tar(files: TarFile[]): Buffer {
  const blocks: Buffer[] = [];
  for (const { path, bytes, mode = 0o644 } of files) {
    if (Buffer.byteLength(path) > 100) throw new Error(`tar: path too long: ${path}`);
    const header = Buffer.alloc(512);
    header.write(path, 0, "utf8");
    header.write(mode.toString(8).padStart(7, "0") + "\0", 100);
    header.write("0000000\0", 108); // uid
    header.write("0000000\0", 116); // gid
    header.write(bytes.length.toString(8).padStart(11, "0") + "\0", 124);
    header.write("00000000000\0", 136); // mtime: 0, so the same input gives the same bytes
    header.write("        ", 148); // checksum placeholder
    header.write("0", 156); // regular file
    header.write("ustar\0" + "00", 257);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
    blocks.push(header, Buffer.from(bytes), Buffer.alloc((512 - (bytes.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}

/**
 * The regular files of a tar archive (ustar or GNU, as `docker save` and k3s write them):
 * path -> bytes. Directories and links are skipped.
 */
export function untar(buf: Uint8Array): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let longName: string | null = null;
  for (let at = 0; at + 512 <= buf.length; ) {
    const header = buf.subarray(at, at + 512);
    if (header.every((b) => b === 0)) break;
    const field = (from: number, len: number) => Buffer.from(header.subarray(from, from + len)).toString("utf8").replace(/\0.*$/s, "");
    const size = parseInt(field(124, 12).trim() || "0", 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = field(345, 155);
    const body = buf.subarray(at + 512, at + 512 + size);
    const name = longName ?? (prefix ? `${prefix}/${field(0, 100)}` : field(0, 100));
    longName = null;
    if (type === "L") longName = Buffer.from(body).toString("utf8").replace(/\0.*$/s, "");
    else if (type === "0" || type === "\0") files.set(name, body);
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

/**
 * The name containerd stores an image under: Docker Hub's defaults made explicit
 * (`nginx:1.27` → `docker.io/library/nginx:1.27`), a tag added when there is none.
 */
export function normalizeRef(ref: string): string {
  let [name, tag] = splitRef(ref);
  const first = name.split("/")[0];
  const hasRegistry = name.includes("/") && (first.includes(".") || first.includes(":") || first === "localhost");
  if (!hasRegistry) name = `docker.io/${name.includes("/") ? name : `library/${name}`}`;
  return `${name}${tag}`;
}

function splitRef(ref: string): [string, string] {
  const at = ref.indexOf("@");
  if (at >= 0) return [ref.slice(0, at), ref.slice(at)];
  const slash = ref.lastIndexOf("/");
  const colon = ref.lastIndexOf(":");
  return colon > slash ? [ref.slice(0, colon), ref.slice(colon)] : [ref, ":latest"];
}

/**
 * Why a case image's ref cannot work on the guest's cluster, or null: a digest would not be the
 * digest of the image built here. (Tags, `:latest` and untagged refs are served by the case's
 * registry like any other.)
 */
export function refProblem(ref: string): string | null {
  if (ref.includes("@")) return "a digest cannot match the image built for the case; use a tag";
  return null;
}

/**
 * One OCI archive with every image: `images` is a list of { ref, binary (Uint8Array), args }.
 * Each image is `base`'s layers (see publish.ts `baseImage`), if any, then one layer holding
 * `/app`, run as `/app <args...>`.
 */
export function imageArchive(images: CaseImage[], base: BaseImage = { layers: [], diffIds: [] }): Buffer {
  const blobs = new Map<string, Uint8Array>();
  const blob = (bytes: Uint8Array) => {
    const digest = sha256(bytes);
    blobs.set(digest, bytes);
    return { digest: `sha256:${digest}`, size: bytes.length };
  };
  const manifests = images.map(({ ref, binary, args }) => {
    const layerTar = tar([{ path: "app", bytes: binary, mode: 0o755 }]);
    const layer = blob(layerTar);
    const baseLayers = base.layers.map((l) => ({ mediaType: l.mediaType, ...blob(l.bytes) }));
    const config = blob(
      Buffer.from(
        JSON.stringify({
          architecture: "arm64",
          os: "linux",
          config: {
            Entrypoint: ["/app"],
            Cmd: args,
            Env: ["PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"],
            WorkingDir: "/",
          },
          rootfs: { type: "layers", diff_ids: [...base.diffIds, layer.digest] },
        }),
      ),
    );
    const manifest = blob(
      Buffer.from(
        JSON.stringify({
          schemaVersion: 2,
          mediaType: "application/vnd.oci.image.manifest.v1+json",
          config: { mediaType: "application/vnd.oci.image.config.v1+json", ...config },
          layers: [...baseLayers, { mediaType: "application/vnd.oci.image.layer.v1.tar", ...layer }],
        }),
      ),
    );
    const name = normalizeRef(ref);
    return {
      mediaType: "application/vnd.oci.image.manifest.v1+json",
      ...manifest,
      annotations: { "io.containerd.image.name": name, "org.opencontainers.image.ref.name": splitRef(name)[1].slice(1) },
    };
  });
  const files = [
    { path: "oci-layout", bytes: Buffer.from(JSON.stringify({ imageLayoutVersion: "1.0.0" })) },
    { path: "index.json", bytes: Buffer.from(JSON.stringify({ schemaVersion: 2, manifests })) },
    ...[...blobs].map(([digest, bytes]) => ({ path: `blobs/sha256/${digest}`, bytes })),
  ];
  return tar(files);
}

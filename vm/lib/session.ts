// A case's machine: unkernel booting Alpine, k3s in it, the player's shell and the judge's
// view of it. Shared by the browser (frontend/src/lib/case.ts) and the Node tools (vm/build.ts,
// vm/check.ts): the caller passes the SDK's `createKernel` and `MemoryFs` (unkernel/web or
// unkernel/node) and the files, so nothing here touches the network or the disk.

import type { Judge, K8sObject, PlayerCommand, Status } from "./judge.ts";

const decoder = new TextDecoder();

/** What a case machine needs of the SDK (unkernel/web or unkernel/node). */
export interface Sdk {
  createKernel(opts: Record<string, unknown>): Promise<unknown>;
  MemoryFs: new (tree?: any) => unknown;
}

export interface ExecResult<T = string> {
  stdout: T;
  stderr: T;
  exitCode: number | null;
}

/** A program on a pty (unkernel's Pty, the parts the terminal uses). */
export interface Pty {
  readonly output: ReadableStream<Uint8Array>;
  readonly ended: Promise<unknown>;
  write(data: Uint8Array | string): Promise<void>;
  resize(cols: number, rows: number): void;
  close(): Promise<void>;
}

/** The kernel instance, as used here. */
interface Vm {
  exec(file: string, args: string[], opts?: Record<string, unknown>): Promise<ExecResult<any>>;
  spawn(file: string, args: string[], opts?: Record<string, unknown>): Promise<any>;
  fetch(url: string, init?: RequestInit): Promise<Response>;
  stop?(): unknown;
}

export type Boot = { mode: "fresh" } | { mode: "restore"; takenAt: number };

/** A command from the guest's log, before and after the judge loop hands it out. */
export interface LoggedCommand extends PlayerCommand {
  /** When it started and ended, guest epoch seconds. */
  start: number;
  at: number;
  /** The uid the call acted with, which its audit events carry. */
  id: string;
  touched?: [string, string][];
}

type Tree = { [name: string]: Tree | Uint8Array | string };

/** Nest a flat `{ "case/images.tar": bytes }` map into the tree MemoryFs takes. */
export function fileTree(files: Record<string, Uint8Array | string>): Tree {
  const tree: Tree = {};
  for (const [path, bytes] of Object.entries(files)) {
    const parts = path.split("/");
    let dir = tree;
    for (const part of parts.slice(0, -1)) dir = (dir[part] ??= {}) as Tree;
    dir[parts[parts.length - 1]] = bytes;
  }
  return tree;
}

/**
 * Decode one line of the guest's read log (vm/guest/readlog): `<epoch>\t<command>\t<path>`. The
 * path is given relative to the player's home (`/root/case/x.txt` → `case/x.txt`), as rules name
 * the case's files.
 */
export function parseReadLine(line: string): LoggedCommand | null {
  const [at, tool, path] = line.split("\t");
  if (!/^\d+$/.test(at ?? "") || !tool || !path) return null;
  const relative = path.startsWith("/root/") ? path.slice("/root/".length) : path;
  return { start: Number(at), at: Number(at), exitCode: 0, id: "", words: [tool, relative] };
}

/**
 * Decode one line of the guest's command log (vm/guest/kubectl):
 * `<start epoch>\t<end epoch>\t<status>\t<id>\t<base64 arg>...`.
 */
export function parseCommandLine(line: string): LoggedCommand | null {
  const [start, at, status, id, ...args] = line.split("\t");
  if (![start, at, status].every((f) => /^\d+$/.test(f ?? "")) || !id) return null;
  const words = args.map((a) => decoder.decode(Uint8Array.from(atob(a), (c) => c.charCodeAt(0))));
  return { start: Number(start), at: Number(at), exitCode: Number(status), id, words: ["kubectl", ...words] };
}

interface AuditEvent {
  stage?: string;
  objectRef?: { resource?: string; name?: string; subresource?: string };
  responseStatus?: { code?: number };
  responseObject?: { metadata?: { name?: string } };
  impersonatedUser?: { uid?: string };
}

/**
 * The objects a write in the audit log touched: `[resource, name]`, or null for what is not a
 * successful write of a whole object (failures, subresources such as `pods/exec`).
 */
export function auditWrite(event: AuditEvent): [string, string] | null {
  const ref = event.objectRef;
  if (!ref?.resource || event.stage !== "ResponseComplete" || (event.responseStatus?.code ?? 500) >= 400) return null;
  if (ref.subresource && ref.subresource !== "status" && ref.subresource !== "scale") return null;
  const name = ref.name || event.responseObject?.metadata?.name;
  return name ? [ref.resource, name] : null;
}

/** The command an audit event belongs to: the uid the guest's kubectl gave the call. */
export const commandOf = (event: AuditEvent): string | null => event.impersonatedUser?.uid ?? null;

/** Where the judge reaches the guest: `kubectl proxy` on its loopback (see vm/guest/boot.sh). */
const PROXY = "http://localhost:8001";

export class CaseMachine {
  readonly vm: Vm;
  /** Bytes of each guest log already read. */
  private offsets: Record<string, number> = { "commands.log": 0, "audit.log": 0, "reads.log": 0 };
  /** Polls so far (see newCommands). */
  private poll = 0;
  /** Command id -> the poll it was first seen at and its writes, from the audit log. */
  private writes = new Map<string, { poll: number; writes: [string, string][] }>();
  /** Commands logged but not handed out yet, each with the poll it was read at. */
  private pending: { command: LoggedCommand; poll: number }[] = [];
  /** kind -> where to list it, from API discovery. */
  private kinds: Record<string, { path: string; apiVersion: string }> | null = null;

  constructor(vm: Vm) {
    this.vm = vm;
  }

  /**
   * Boot the machine and bring the cluster up.
   * - `sdk`: `{ createKernel, MemoryFs }` from unkernel/web or unkernel/node;
   * - `kernel`: further createKernel options (distro, kernel, cpus, memoryMiB, worker...);
   * - `files`: what the guest sees under /kw (see vm/guest/boot.sh), flat paths to bytes;
   * - `boot`: `{ mode: "fresh" }` or `{ mode: "restore", takenAt }` (epoch seconds);
   * - `onProgress(line)`: each stage boot.sh reports;
   * - `signal`: aborting it stops the machine being booted at once (the boot then rejects).
   */
  static async start(opts: {
    sdk: Sdk;
    kernel: Record<string, unknown>;
    files: Record<string, Uint8Array | string>;
    boot: Boot;
    onProgress?: (line: string) => void;
    /** Machines to try: now and then the control plane stalls at boot, and a new machine is fine. */
    attempts?: number;
    signal?: AbortSignal;
  }): Promise<CaseMachine> {
    const attempts = opts.attempts ?? 2;
    for (let attempt = 1; ; attempt++) {
      try {
        return await CaseMachine.boot(opts);
      } catch (e) {
        if (opts.signal?.aborted || attempt >= attempts || !String((e as Error).message).includes("stalled")) throw e;
        opts.onProgress?.("kubenoire: the machine stalled; starting a new one");
      }
    }
  }

  private static async boot(opts: {
    sdk: Sdk;
    kernel: Record<string, unknown>;
    files: Record<string, Uint8Array | string>;
    boot: Boot;
    onProgress?: (line: string) => void;
    signal?: AbortSignal;
  }): Promise<CaseMachine> {
    const { sdk, kernel, files, boot, onProgress = () => {}, signal } = opts;
    signal?.throwIfAborted();
    const vm = (await sdk.createKernel({ ...kernel, mounts: { "/kw": new sdk.MemoryFs(fileTree(files)) } })) as Vm;
    const machine = new CaseMachine(vm);
    // Stopping the machine ends the boot script (and so the boot) early.
    const abort = () => void machine.stop();
    signal?.addEventListener("abort", abort, { once: true });
    try {
      signal?.throwIfAborted();
      onProgress("kubenoire: machine up");
      const args = boot.mode === "restore" ? ["/kw/boot.sh", "restore", String(boot.takenAt)] : ["/kw/boot.sh", "fresh"];
      const proc = await vm.spawn("sh", args, { pty: false, user: "root" });
      let output = "";
      const pump = async (stream: ReadableStream<Uint8Array>) => {
        let pending = "";
        for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) {
          pending += decoder.decode(chunk, { stream: true });
          const lines = pending.split("\n");
          pending = lines.pop() ?? "";
          for (const line of lines) {
            output += line + "\n";
            if (line.startsWith("kubenoire: ")) onProgress(line);
          }
        }
        output += pending;
      };
      await Promise.all([pump(proc.stdout), pump(proc.stderr)]);
      const end = await proc.ended;
      signal?.throwIfAborted();
      if (proc.exitCode !== 0) throw new Error(`the cluster did not come up (${JSON.stringify(end)}):\n${output.slice(-3000)}`);
      if (boot.mode === "restore") {
        // The guest clock was set to the snapshot's time before the restore.
        const late = await machine.settle(boot.takenAt, { onProgress, signal });
        // The case is playable without them; their pods will show why.
        onProgress(late.length ? `kubenoire: case ready (not back yet: ${late.join(", ")})` : "kubenoire: case ready");
      }
      signal?.throwIfAborted();
    } catch (e) {
      await machine.stop();
      throw e;
    } finally {
      signal?.removeEventListener("abort", abort);
    }
    return machine;
  }

  /**
   * After a restore, wait until every pod outside kube-system runs in this machine. The
   * snapshot's containers are gone with the machine that took it, so the kubelet starts each
   * one again (counting a restart): until it has, `kubectl logs` has nothing to show.
   * `since` is the guest time the cluster was saved at. Resolves with the pods still not back
   * when it gave up after `timeoutMs` (empty: all back).
   */
  async settle(
    since: number,
    opts: { timeoutMs?: number; onProgress?: (line: string) => void; signal?: AbortSignal } = {},
  ): Promise<string[]> {
    const { timeoutMs = 90_000, onProgress = () => {}, signal } = opts;
    const after = (t: unknown) => typeof t === "string" && Date.parse(t) / 1000 >= since;
    const end = Date.now() + timeoutMs;
    let waiting: any[] = [];
    while (Date.now() < end) {
      signal?.throwIfAborted();
      waiting = (await this.objects(["Pod"])).filter((pod: any) => {
        if (pod.metadata.namespace === "kube-system" || pod.status?.phase === "Succeeded") return false;
        const statuses: any[] = pod.status?.containerStatuses ?? [];
        return (
          statuses.length === 0 ||
          !statuses.every(
            (c) =>
              after(c.state?.running?.startedAt) ||
              after(c.state?.terminated?.finishedAt) ||
              after(c.lastState?.terminated?.finishedAt) ||
              (c.state?.waiting && !c.lastState?.terminated && pod.status?.phase === "Pending"),
          )
        );
      });
      if (waiting.length === 0) return [];
      onProgress(`kubenoire: waiting for ${waiting.map((p) => p.metadata.name).join(", ")}`);
      await new Promise((r) => setTimeout(r, 2000));
    }
    return waiting.map((p) => p.metadata.name);
  }

  /** Run a shell command in the guest as root. */
  sh(command: string, opts: Record<string, unknown> = {}): Promise<ExecResult<any>> {
    return this.vm.exec("sh", ["-c", command], { user: "root", ...opts });
  }

  /** The guest's clock, epoch seconds. */
  async now(): Promise<number> {
    const r = await this.sh("date -u +%s");
    return Number(String(r.stdout).trim());
  }

  /**
   * GET a path of the guest's proxy as JSON. The proxy is started in the background and comes
   * back a second after it is killed, so a refused connection is tried again for a few seconds.
   */
  async api(path: string): Promise<any> {
    let res: Response;
    for (let tries = 1; ; tries++) {
      try {
        res = await this.vm.fetch(`${PROXY}${path}`);
        break;
      } catch (e) {
        if (tries >= 10 || !String((e as Error).message).includes("ECONNREFUSED")) throw e;
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (!res.ok) throw new Error(`GET ${path}: HTTP ${res.status}`);
    return res.json();
  }

  /** kind -> where to list it, from the API's discovery (once). */
  async discover(): Promise<Record<string, { path: string; apiVersion: string }>> {
    if (this.kinds) return this.kinds;
    const kinds: Record<string, { path: string; apiVersion: string }> = {};
    const add = (base: string, groupVersion: string, resources: any[]) => {
      for (const r of resources) {
        if (r.name.includes("/") || !r.verbs?.includes("list") || kinds[r.kind]) continue;
        kinds[r.kind] = { path: `${base}/${r.name}`, apiVersion: groupVersion };
      }
    };
    add("/api/v1", "v1", (await this.api("/api/v1")).resources);
    for (const group of (await this.api("/apis")).groups) {
      const gv = group.preferredVersion.groupVersion;
      add(`/apis/${gv}`, gv, (await this.api(`/apis/${gv}`)).resources);
    }
    return (this.kinds = kinds);
  }

  /** Every object of `kinds` in every namespace, with its kind and apiVersion set. */
  async objects(kinds: string[]): Promise<K8sObject[]> {
    const known = await this.discover();
    const items: K8sObject[] = [];
    for (const kind of kinds) {
      const where = known[kind];
      if (!where) continue;
      for (const item of (await this.api(where.path)).items) items.push({ apiVersion: where.apiVersion, kind, ...item });
    }
    return items;
  }

  /** The whole lines a guest log (in /var/log/kubenoire) gained since the last call. */
  async newLines(name: string): Promise<string[]> {
    const from = this.offsets[name] ?? 0;
    const res = await this.vm.fetch(`${PROXY}/kubenoire/${name}`, { headers: { Range: `bytes=${from}-` } });
    if (res.status === 416) return []; // nothing new
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    let bytes = new Uint8Array(await res.arrayBuffer());
    // A server that ignores the range sends the whole file.
    if (res.status === 200) bytes = bytes.subarray(from);
    const end = bytes.lastIndexOf(10) + 1; // only whole lines
    this.offsets[name] = from + end;
    return decoder.decode(bytes.subarray(0, end)).split("\n").filter(Boolean);
  }

  /**
   * Commands the player ran (see vm/guest/kubectl), each with the objects it wrote or deleted
   * (`touched`: `[resource, name]`): the audit log's writes that carry the command's id. Files
   * the player read (vm/guest/readlog) come as `cat <path>` commands.
   *
   * The apiserver writes an audit event once it has answered, so a command can be in its log
   * before all of its writes are in the audit log: a command is handed out one call after it was
   * read, by when the audit log has caught up (calls are seconds apart; `flush` hands out
   * everything at once).
   */
  async newCommands({ flush = false } = {}): Promise<LoggedCommand[]> {
    this.poll++;
    for (const line of await this.newLines("audit.log")) {
      let event: AuditEvent;
      try {
        event = JSON.parse(line);
      } catch {
        continue; // a torn line; the apiserver writes whole ones
      }
      const id = commandOf(event);
      const write = auditWrite(event);
      if (!id || !write) continue;
      if (!this.writes.has(id)) this.writes.set(id, { poll: this.poll, writes: [] });
      this.writes.get(id)!.writes.push(write);
    }
    for (const line of await this.newLines("commands.log")) {
      const command = parseCommandLine(line);
      if (command) this.pending.push({ command, poll: this.poll });
    }
    for (const line of await this.newLines("reads.log")) {
      const read = parseReadLine(line);
      if (read) this.pending.push({ command: read, poll: this.poll });
    }
    const ready = this.pending.filter((p) => flush || p.poll < this.poll);
    this.pending = this.pending.filter((p) => !ready.includes(p));
    const commands = ready.map(({ command }) => {
      command.touched = this.writes.get(command.id)?.writes ?? [];
      this.writes.delete(command.id);
      return command;
    });
    // Writes no logged command claimed (a kubectl run without the wrapper's log) are dropped.
    for (const [id, w] of this.writes) if (w.poll < this.poll - 20) this.writes.delete(id);
    return commands;
  }

  /** The player's terminal: a login shell on a pty. */
  shell({ cols = 80, rows = 24 } = {}): Promise<Pty> {
    return this.vm.spawn("sh", ["-l"], { user: "root", cols, rows, env: { HOME: "/root" }, cwd: "/root" });
  }

  async stop(): Promise<void> {
    try {
      await this.vm.stop?.();
    } catch {
      // already gone
    }
  }
}

/**
 * Judge the case while it is played: every `intervalMs`, feed the judge the commands the player
 * ran and the cluster's objects, then report the status. Returns a stop function.
 */
export function judgeLoop(opts: {
  machine: CaseMachine;
  judge: Judge;
  intervalMs?: number;
  /** Guest clock minus this host's, seconds. */
  clockOffset?: number;
  onStatus?: (status: Status) => void;
  onError?: (error: unknown) => void;
  onCommand?: (command: LoggedCommand) => void;
}): () => void {
  const { machine, judge, intervalMs = 3000, clockOffset = 0, onStatus, onError, onCommand } = opts;
  const kinds = judge.kinds();
  let stopped = false;
  const now = () => Math.floor(Date.now() / 1000) + clockOffset;
  (async () => {
    while (!stopped) {
      try {
        const commands = await machine.newCommands();
        if (stopped) return; // a newer case owns the stores now
        for (const c of commands) {
          judge.record(c, c.at);
          onCommand?.(c);
        }
        const objects = await machine.objects(kinds);
        if (stopped) return;
        const t = now();
        judge.observe(objects, t);
        onStatus?.(judge.status(t));
      } catch (e) {
        if (stopped) return;
        onError?.(e);
        // The cluster cannot be seen (the player may have stopped the proxy or k3s): time still
        // runs out.
        const t = now();
        judge.tick(t);
        onStatus?.(judge.status(t));
      }
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  })();
  return () => {
    stopped = true;
  };
}

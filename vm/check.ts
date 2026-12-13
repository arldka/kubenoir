// Play a case on its real cluster, the way the browser does, and check the judge closes it:
// restore the case's cluster (frontend/static/registry/scenarios/<id>, from build.ts), run a solution
// through the guest's shell (and so through the logging kubectl and file readers), wait as its
// `advance` steps say, and judge (lib/judge.ts) until the case is closed. Every solution is
// played on a fresh cluster: solution.json, then each `alternates/*.json` (other fixes that
// must be accepted too).
//
//   node check.ts                 every case that has a `vm` block
//   SCENARIO=path node check.ts   one case
//
// A solution that already closed its case is not played again while nothing it depends on
// changed: the case's cluster, its scenario, the solution, the machine and the judge code (a hash
// of them is recorded in vm/.state/checked.json). FORCE=1 plays everything.
//
// Needs the cases built (make vm).
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createKernel, MemoryFs } from "unkernel";

import { publishedFiles, REGISTRY, scenarios } from "./build.ts";
import { distro, VM_DIR } from "./lib/assets.ts";
import { Judge, type Status } from "./lib/judge.ts";
import { CaseMachine, judgeLoop } from "./lib/session.ts";

const t0 = Date.now();
const log = (...a: unknown[]) => console.log(`${((Date.now() - t0) / 1000).toFixed(0).padStart(4)}s`, ...a);
/** How long the judge may take to close the case after the last step. */
const CLOSE_WITHIN_MS = 240_000;

/** What passed, by `<case>/<solution>`: the hash of what it was played against (see `checkHash`). */
const CHECKED = join(VM_DIR, ".state/checked.json");
const checked: Record<string, string> = existsSync(CHECKED) ? JSON.parse(readFileSync(CHECKED, "utf8")) : {};

/** Everything a solution's verdict depends on, as one hash. */
function checkHash(path: string, solution: string, id: string): string {
  const hash = createHash("sha256");
  const files = [
    join(REGISTRY, "scenarios", id, "case.json"), // the cluster (its inputs hash)
    join(REGISTRY, "machine", "manifest.json"), // the machine, guest scripts included
    path,
    solution,
    ...["check.ts", "lib/judge.ts", "lib/rules.ts", "lib/matcher.ts", "lib/kinds.ts", "lib/session.ts"].map((f) => join(VM_DIR, f)),
  ];
  for (const f of files) hash.update(f).update("\0").update(readFileSync(f)).update("\0");
  return hash.digest("hex");
}

type Step = { kind: "eval"; command: string } | { kind: "advance"; seconds: number } | { kind: string };

/** The solutions to play for a case: its own, then its alternates. */
function solutions(path: string): string[] {
  const dir = dirname(path);
  const alternates = join(dir, "alternates");
  return [
    join(dir, "solution.json"),
    ...(existsSync(alternates) ? readdirSync(alternates).filter((f) => f.endsWith(".json")).sort().map((f) => join(alternates, f)) : []),
  ];
}

async function check(path: string, solution: string): Promise<void> {
  const scenarioJson = readFileSync(path, "utf8");
  const scenario = JSON.parse(scenarioJson);
  const steps: Step[] = JSON.parse(readFileSync(solution, "utf8"));
  log(`${scenario.id}: playing ${solution.slice(dirname(path).length + 1)}`);
  const { meta, files } = publishedFiles(scenario.id);
  const machine = await CaseMachine.start({
    sdk: { createKernel, MemoryFs },
    kernel: { cpus: 4, memoryMiB: 3072, distro: await distro() },
    files,
    boot: { mode: "restore", takenAt: meta.takenAt },
    onProgress: (line) => log(`${scenario.id}: ${line}`),
  });
  const judge = Judge.forScenario(scenario);
  try {
    const offset = (await machine.now()) - Math.floor(Date.now() / 1000);
    const start = Math.floor(Date.now() / 1000) + offset;
    judge.start(start);
    let status: Status | null = null;
    let failure: unknown = null;
    const stop = judgeLoop({
      machine,
      judge,
      clockOffset: offset,
      onStatus: (s) => (status = s),
      onError: (e) => (failure = e),
      onCommand: (c) => log(`judge saw: ${c.words.join(" ").slice(0, 80)} (exit ${c.exitCode}, touched ${JSON.stringify(c.touched)})`),
    });
    try {
      for (const step of steps) {
        if ("command" in step) {
          const r = await machine.sh(`. /etc/profile.d/zz-kubenoire.sh; ${step.command}`);
          log(`$ ${step.command}\n${(r.stdout + r.stderr).trimEnd().split("\n").slice(0, 6).join("\n")}`);
        } else if ("seconds" in step) {
          log(`waiting ${step.seconds}s`);
          await new Promise((r) => setTimeout(r, step.seconds * 1000));
        }
      }
      const deadline = Date.now() + CLOSE_WITHIN_MS;
      while (!(status as Status | null)?.solved && Date.now() < deadline) await new Promise((r) => setTimeout(r, 2000));
    } finally {
      stop();
    }
    const final = status as Status | null;
    if (failure) log(`${scenario.id}: judge feed error: ${(failure as Error).message ?? failure}`);
    log(`${scenario.id}: ${JSON.stringify({ outcome: final?.outcome, findings: final?.findings, report: final?.report })}`);
    if (final?.outcome !== "closed") {
      const pods = await machine.sh("kubectl get pods -A");
      throw new Error(`${scenario.id}: expected the case closed, got ${final?.outcome ?? "still open"}\n${pods.stdout}`);
    }
    log(`${scenario.id}: closed (${solution.slice(dirname(path).length + 1)})`);
  } finally {
    await machine.stop();
  }
}

let failed = 0;
for (const path of scenarios()) {
  const id = JSON.parse(readFileSync(path, "utf8")).id as string;
  for (const solution of solutions(path)) {
    const key = `${id}/${solution.slice(dirname(path).length + 1)}`;
    try {
      const hash = checkHash(path, solution, id);
      if (!process.env.FORCE && checked[key] === hash) {
        log(`${key}: already closed against the same cluster and rules`);
        continue;
      }
      await check(path, solution);
      checked[key] = hash;
      mkdirSync(dirname(CHECKED), { recursive: true });
      writeFileSync(CHECKED, JSON.stringify(checked, null, 2) + "\n");
    } catch (e) {
      failed++;
      console.error((e as Error).stack ?? e);
    }
  }
}
process.exit(failed ? 1 : 0);

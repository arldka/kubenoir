// Did the player solve the case? The scenario's rules (rules.ts), judged from what the cluster
// shows and what the player ran: fed by session.ts's judge loop in the browser and by check.ts.
// Times are the cluster's clock, epoch seconds.

import { isNamespaced, kindForArg } from "./kinds.ts";
import { isFileCommand, matches, parseCommand, touchedMatches, type Touched } from "./matcher.ts";
import { lookup, parsePath, readRules, type Cond, type Count, type Rule, type Rules, type When } from "./rules.ts";

/** Every case gets the same time: fifteen minutes from the player's start. */
export const TIME_LIMIT_SECONDS = 15 * 60;

/** A Kubernetes object as the API lists it. */
export type K8sObject = {
  kind?: string;
  metadata?: { name?: string; namespace?: string; labels?: Record<string, string> };
} & Record<string, unknown>;

/** A command the player ran: its words (`kubectl` first), exit status and what it wrote or deleted. */
export interface PlayerCommand {
  words: string[];
  exitCode: number;
  /** `[resource, name]` from the audit log (`["deployments", "api"]`). */
  touched?: [string, string][];
}

export type Outcome = "closed" | "closedWithCost" | "timeUp";

/** How the case stands (the frontend's CaseStatus). */
export interface Status {
  solved: boolean;
  outcome: Outcome | null;
  solvedAtSeconds: number | null;
  elapsedSeconds: number;
  timeLimitSeconds: number;
  secondsLeft: number;
  commands: number;
  findings: { total: number; found: { id: string; clue: string; atSeconds: number }[] };
  /** Only once the case is closed, so hidden rule labels do not leak while playing. */
  report: {
    assertions: { label: string; ok: boolean }[];
    constraints: { label: string; ok: boolean; brokenAtSeconds: number | null }[];
    /** Clues the player never uncovered, revealed now that nothing can be spoiled. */
    missedFindings: string[];
  } | null;
}

// ---- conditions on the cluster ------------------------------------------------------------------

const isNumber = (v: unknown): v is number => typeof v === "number";

/** JSON equality, where `1` and `1.0` are the same number. */
function same(a: unknown, b: unknown): boolean {
  if (isNumber(a) && isNumber(b)) return a === b;
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, x]) => [k, sortKeys(x)]));
  }
  return v;
}

export function condHolds(cond: Cond, object: unknown): boolean {
  let segments;
  try {
    segments = parsePath(cond.path);
  } catch {
    return false;
  }
  const raw = lookup(object, segments);
  const found = raw === null ? undefined : raw;
  if (cond.exists !== undefined && (found !== undefined) !== cond.exists) return false;
  if (cond.equals !== undefined && !(found !== undefined && same(found, cond.equals))) return false;
  if (cond.notEquals !== undefined && found !== undefined && same(found, cond.notEquals)) return false;
  if (cond.atLeast !== undefined && !(isNumber(found) && found >= cond.atLeast)) return false;
  if (cond.atMost !== undefined && !(isNumber(found) && found <= cond.atMost)) return false;
  if (cond.contains !== undefined) {
    const needle = cond.contains;
    const ok =
      typeof found === "string"
        ? typeof needle === "string" && found.includes(needle)
        : Array.isArray(found) && found.some((item) => same(item, needle));
    if (!ok) return false;
  }
  return true;
}

function countOk(count: Count | undefined, n: number, defaultMin: number): boolean {
  if (!count) return n >= defaultMin;
  if (count.exactly !== undefined) return n === count.exactly;
  return n >= (count.min ?? 0) && (count.max === undefined || n <= count.max);
}

/** Does a state rule hold for these objects? (`forbid` rules are about commands, not state.) */
export function holds(rule: Rule, objects: K8sObject[], defaultMin: number): boolean {
  const sel = rule.select;
  if (!sel) return true;
  // Cluster-scoped kinds (Node, Namespace) have no namespace.
  const namespace = isNamespaced(sel.kind) ? (sel.namespace ?? "default") : undefined;
  const selected = objects.filter(
    (o) =>
      o.kind === sel.kind &&
      (namespace === undefined || o.metadata?.namespace === namespace) &&
      (sel.name === undefined || o.metadata?.name === sel.name) &&
      Object.entries(sel.labels ?? {}).every(([k, v]) => o.metadata?.labels?.[k] === v),
  );
  return countOk(rule.count, selected.length, defaultMin) && selected.every((o) => (rule.each ?? []).every((c) => condHolds(c, o)));
}

function whenMatches(when: When, command: ReturnType<typeof parseCommand> & object, touched: Touched[]): boolean {
  if (when.command) return matches(when.command, command, touched);
  return (when.anyOf ?? []).some((w) => whenMatches(w, command, touched));
}

// ---- the judge ------------------------------------------------------------------------------------

export class Judge {
  readonly rules: Rules;
  /** When the player started; null until `start`. */
  private startedAt: number | null = null;
  /** Since when every assertion has held without interruption. */
  private holdingSince: number | null = null;
  /** Constraint index -> when it was first broken. */
  private broken = new Map<number, number>();
  /** Findings in discovery order: [index into rules.findings, time]. */
  private found: [number, number][] = [];
  private commands = 0;
  private solved: [Outcome, number] | null = null;
  /** Which assertions held when the time ran out. */
  private heldAtLimit: boolean[] = [];
  /** Which assertions held at the last observation (for `tick` when the cluster cannot be seen). */
  private lastHeld: boolean[] = [];

  constructor(rules: Rules) {
    this.rules = rules;
  }

  /** The judge of a scenario (its parsed JSON). Throws, naming the rule, if the rules are wrong. */
  static forScenario(scenario: unknown): Judge {
    return new Judge(readRules(scenario));
  }

  /** The kinds the rules select: list these for `observe`. */
  kinds(): string[] {
    const s = this.rules.success;
    const rules = s ? [...s.assert, ...s.constraints] : [];
    return [...new Set(rules.flatMap((r) => (r.select ? [r.select.kind] : [])))].sort();
  }

  private get constraints(): Rule[] {
    return this.rules.success?.constraints ?? [];
  }

  /** Begin judging at `now`: the player has the terminal. */
  start(now: number): void {
    this.startedAt = now;
  }

  /** Look at the cluster at `now`: every object of the kinds `kinds()` names. */
  observe(objects: K8sObject[], now: number): void {
    const started = this.startedAt;
    if (started === null || this.solved) return;
    const success = this.rules.success;
    if (success) {
      this.constraints.forEach((rule, i) => {
        if (rule.select && !this.broken.has(i) && !holds(rule, objects, 0)) this.broken.set(i, now);
      });
      this.lastHeld = success.assert.map((rule) => holds(rule, objects, 1));
      if (this.lastHeld.every(Boolean)) {
        this.holdingSince ??= now;
        if (now - this.holdingSince >= success.stableSeconds) {
          this.solved = [this.broken.size === 0 ? "closed" : "closedWithCost", this.holdingSince + success.stableSeconds];
        }
      } else {
        this.holdingSince = null;
      }
    }
    // Solved in time wins; otherwise the clock runs out.
    if (!this.solved && now - started >= TIME_LIMIT_SECONDS) {
      this.heldAtLimit = (success?.assert ?? []).map((rule) => holds(rule, objects, 1));
      this.solved = ["timeUp", started + TIME_LIMIT_SECONDS];
    }
  }

  /**
   * Let time pass without a look at the cluster (when it cannot be seen: the player stopped what
   * the judge reads through). The case still runs out of time; the report then says which
   * assertions held when the cluster was last seen.
   */
  tick(now: number): void {
    const started = this.startedAt;
    if (started === null || this.solved || now - started < TIME_LIMIT_SECONDS) return;
    this.heldAtLimit = this.lastHeld;
    this.solved = ["timeUp", started + TIME_LIMIT_SECONDS];
  }

  /**
   * Note a command the player ran, at `now`. It counts toward the total; a failed one unlocks
   * nothing. Commands that act on files are judged by what they touched, others by their words.
   */
  record(ran: PlayerCommand, now: number): void {
    if (this.startedAt === null || this.solved) return;
    this.commands++;
    const command = parseCommand(ran.words);
    if (!command) return;
    const touched: Touched[] = (ran.touched ?? []).flatMap(([resource, name]) => {
      const kind = kindForArg(resource);
      return kind ? [[kind.kind, name] as Touched] : [];
    });
    // A file command that failed for some documents still did what it did to the others.
    if (isFileCommand(command) ? touched.length === 0 : ran.exitCode !== 0) {
      // ...but a failed command that still wrote something (kubectl gives up after a first
      // write) is held to its writes: a forbidden delete is a delete.
      if (touched.length === 0) return;
      this.breakForbidden((m) => m.verb === command.verb && touchedMatches(m, touched), now);
      return;
    }
    this.rules.findings.forEach((finding, i) => {
      if (!this.found.some(([f]) => f === i) && whenMatches(finding.when, command, touched)) this.found.push([i, now]);
    });
    this.breakForbidden((m) => matches(m, command, touched), now);
  }

  private breakForbidden(test: (m: NonNullable<Rule["forbid"]>) => boolean, now: number): void {
    this.constraints.forEach((rule, i) => {
      if (rule.forbid && !this.broken.has(i) && test(rule.forbid)) this.broken.set(i, now);
    });
  }

  status(now: number): Status {
    const started = this.startedAt ?? now;
    const solved = this.solved;
    const end = solved ? solved[1] : now;
    const assertions = this.rules.success?.assert ?? [];
    return {
      solved: solved !== null,
      outcome: solved ? solved[0] : null,
      solvedAtSeconds: solved ? solved[1] - started : null,
      elapsedSeconds: end - started,
      timeLimitSeconds: TIME_LIMIT_SECONDS,
      secondsLeft: Math.max(0, TIME_LIMIT_SECONDS - (end - started)),
      commands: this.commands,
      findings: {
        total: this.rules.findings.length,
        found: this.found.map(([i, at]) => ({ id: this.rules.findings[i].id, clue: this.rules.findings[i].clue, atSeconds: at - started })),
      },
      report: solved
        ? {
            assertions: assertions.map((r, i) => ({
              label: r.label,
              // Solved cases held all of them; a case that timed out says which did.
              ok: solved[0] !== "timeUp" || (this.heldAtLimit[i] ?? false),
            })),
            constraints: this.constraints.map((r, i) => ({
              label: r.label,
              ok: !this.broken.has(i),
              brokenAtSeconds: this.broken.has(i) ? this.broken.get(i)! - started : null,
            })),
            missedFindings: this.rules.findings.filter((_, i) => !this.found.some(([f]) => f === i)).map((f) => f.clue),
          }
        : null,
    };
  }
}

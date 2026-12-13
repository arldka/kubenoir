// A scenario's rules, as open data (docs/scenario-format.md):
// - `success.assert`: facts about the cluster that must all hold, continuously, for
//   `stableSeconds` (so a fix that flaps does not count);
// - `success.constraints`: things that must never be broken on the way (checked at every
//   observation, sticky once broken), and commands that must never be run (`forbid`);
// - `findings`: hidden clues unlocked by what the player investigates.
// Read and checked here; judged by judge.ts.

import { KINDS, kindForArg } from "./kinds.ts";

/** Which objects a rule is about. */
export interface Select {
  kind: string;
  namespace?: string;
  name?: string;
  /** Every listed label must match. */
  labels?: Record<string, string>;
}

/** How many selected objects there may be. */
export interface Count {
  min?: number;
  max?: number;
  exactly?: number;
}

/** A condition on one value inside each selected object. All given operators must hold. */
export interface Cond {
  path: string;
  equals?: unknown;
  notEquals?: unknown;
  exists?: boolean;
  atLeast?: number;
  atMost?: number;
  contains?: unknown;
}

/** Matches a command the player ran (see matcher.ts). */
export interface CommandMatcher {
  verb: string;
  /** Resource as kubectl names it (`pods`, `deploy`, ...). */
  resource?: string;
  /** Object name (a file path for `cat`, a dotted path for `explain`); a trailing `*` makes it a prefix. */
  name?: string;
  /** For `set-env`: whether `--list` was given. */
  list?: boolean;
}

export interface Rule {
  label: string;
  select?: Select;
  count?: Count;
  each?: Cond[];
  /** Constraints only: a command that must never be run. */
  forbid?: CommandMatcher;
}

export interface Success {
  stableSeconds: number;
  assert: Rule[];
  constraints: Rule[];
}

export interface When {
  command?: CommandMatcher;
  anyOf?: When[];
}

export interface Finding {
  id: string;
  clue: string;
  when: When;
}

export interface Rules {
  success: Success | null;
  findings: Finding[];
}

/** The verbs a matcher may name. */
export const VERBS = [
  "get",
  "describe",
  "logs",
  "exec",
  "set-env",
  "set-image",
  "rollout-restart",
  "rollout-status",
  "rollout-history",
  "rollout-undo",
  "delete",
  "apply",
  "create",
  "replace",
  "patch",
  "run",
  "scale",
  "label",
  "expose",
  "explain",
  "cat",
];

const DEFAULT_STABLE_SECONDS = 15;

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** Refuse fields the format does not have (a typo would otherwise be silently ignored). */
function only(value: unknown, at: string, fields: string[]): Obj {
  if (!isObj(value)) throw new Error(`${at}: must be an object`);
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) throw new Error(`${at}: unknown field \`${key}\` (expected ${fields.join(", ")})`);
  }
  return value;
}

/**
 * Read a scenario's rules (its parsed JSON; other fields are ignored) and check them for the
 * mistakes an author could make, with errors that name the rule.
 */
export function readRules(scenario: unknown): Rules {
  if (!isObj(scenario)) throw new Error("the scenario must be an object");
  let success: Success | null = null;
  const raw = scenario.success;
  if (raw !== undefined && raw !== null) {
    const s = only(raw, "success", ["stableSeconds", "assert", "constraints"]);
    const stableSeconds = s.stableSeconds ?? DEFAULT_STABLE_SECONDS;
    if (typeof stableSeconds !== "number" || stableSeconds < 0) throw new Error("success.stableSeconds cannot be negative");
    if (!Array.isArray(s.assert) || s.assert.length === 0) throw new Error("success.assert must list at least one assertion");
    const assert = s.assert.map((r, i) => {
      const rule = readRule(r, `success.assert[${i}]`);
      const at = `success.assert[${i}] (${JSON.stringify(rule.label)})`;
      if (rule.forbid) throw new Error(`${at}: \`forbid\` is only allowed in constraints`);
      if (!rule.select) throw new Error(`${at}: needs a \`select\``);
      return rule;
    });
    if (s.constraints !== undefined && !Array.isArray(s.constraints)) throw new Error("success.constraints must be a list of rules");
    const constraints = ((s.constraints as unknown[] | undefined) ?? []).map((r, i) => {
      const rule = readRule(r, `success.constraints[${i}]`);
      if (!rule.select === !rule.forbid) {
        throw new Error(`success.constraints[${i}] (${JSON.stringify(rule.label)}): needs exactly one of \`select\` or \`forbid\``);
      }
      return rule;
    });
    success = { stableSeconds, assert, constraints };
  }

  if (scenario.findings !== undefined && !Array.isArray(scenario.findings)) throw new Error("findings must be a list");
  const seen = new Set<string>();
  const findings = ((scenario.findings as unknown[] | undefined) ?? []).map((f, i) => {
    const raw = only(f, `findings[${i}]`, ["id", "clue", "when"]);
    const at = `findings[${i}] (${JSON.stringify(raw.id)})`;
    if (typeof raw.id !== "string" || raw.id === "" || seen.has(raw.id)) throw new Error(`${at}: ids must be non-empty and unique`);
    seen.add(raw.id);
    if (typeof raw.clue !== "string" || raw.clue.trim() === "") throw new Error(`${at}: needs a \`clue\``);
    return { id: raw.id, clue: raw.clue, when: readWhen(raw.when, at) };
  });
  return { success, findings };
}

function readRule(value: unknown, where: string): Rule {
  const r = only(value, where, ["label", "select", "count", "each", "forbid"]);
  const label = r.label;
  if (typeof label !== "string" || label.trim() === "") throw new Error(`${where}: needs a \`label\``);
  const at = `${where} (${JSON.stringify(label)})`;
  const rule: Rule = { label };
  if (r.select !== undefined) {
    const s = only(r.select, `${at}: select`, ["kind", "namespace", "name", "labels"]);
    if (typeof s.kind !== "string" || !KINDS.some((k) => k.kind === s.kind)) {
      throw new Error(`${at}: unknown kind ${JSON.stringify(s.kind)} (expected ${KINDS.map((k) => k.kind).join(", ")})`);
    }
    rule.select = s as unknown as Select;
  }
  if (r.count !== undefined) rule.count = only(r.count, `${at}: count`, ["min", "max", "exactly"]) as Count;
  if (r.each !== undefined && !Array.isArray(r.each)) throw new Error(`${at}: \`each\` must be a list of conditions`);
  rule.each = ((r.each as unknown[] | undefined) ?? []).map((c) => {
    const cond = only(c, `${at}: each`, ["path", "equals", "notEquals", "exists", "atLeast", "atMost", "contains"]);
    if (typeof cond.path !== "string") throw new Error(`${at}: a condition needs a \`path\``);
    try {
      parsePath(cond.path);
    } catch (e) {
      throw new Error(`${at}: path ${JSON.stringify(cond.path)}: ${(e as Error).message}`);
    }
    if (!["equals", "notEquals", "exists", "atLeast", "atMost", "contains"].some((op) => op in cond)) {
      throw new Error(
        `${at}: condition on ${JSON.stringify(cond.path)} needs one of equals, notEquals, exists, atLeast, atMost, contains`,
      );
    }
    return cond as unknown as Cond;
  });
  if (r.forbid !== undefined) rule.forbid = readMatcher(r.forbid, at);
  return rule;
}

function readMatcher(value: unknown, at: string): CommandMatcher {
  const m = only(value, at, ["verb", "resource", "name", "list"]);
  if (typeof m.verb !== "string" || !VERBS.includes(m.verb)) {
    throw new Error(`${at}: unknown verb ${JSON.stringify(m.verb)} (expected ${VERBS.join(", ")})`);
  }
  if (m.resource !== undefined && (typeof m.resource !== "string" || !kindForArg(m.resource))) {
    throw new Error(`${at}: unknown resource ${JSON.stringify(m.resource)}`);
  }
  return m as unknown as CommandMatcher;
}

function readWhen(value: unknown, at: string): When {
  const w = only(value, `${at}: when`, ["command", "anyOf"]);
  if (w.command !== undefined && w.anyOf === undefined) return { command: readMatcher(w.command, at) };
  if (w.command === undefined && Array.isArray(w.anyOf) && w.anyOf.length > 0) {
    return { anyOf: w.anyOf.map((a) => readWhen(a, at)) };
  }
  throw new Error(`${at}: \`when\` needs exactly one of \`command\` or a non-empty \`anyOf\``);
}

// ---- paths ------------------------------------------------------------------------------------

export type Segment =
  | { field: string }
  | { index: number }
  /** `[key=value]`: the array element whose `key` is `value`. */
  | { key: string; value: string };

/** `status.conditions[type=Ready].status`, `spec.containers[0].image`, `metadata.labels["a.b/c"]`. */
export function parsePath(path: string): Segment[] {
  const segments: Segment[] = [];
  let i = 0;
  while (i < path.length) {
    if (path[i] === ".") {
      i++;
    } else if (path[i] === "[") {
      const close = path.indexOf("]", i);
      if (close < 0) throw new Error("unclosed `[`");
      segments.push(bracket(path.slice(i + 1, close)));
      i = close + 1;
    } else {
      const start = i;
      while (i < path.length && path[i] !== "." && path[i] !== "[") i++;
      segments.push({ field: path.slice(start, i) });
    }
  }
  if (segments.length === 0) throw new Error("is empty");
  return segments;
}

function bracket(inner: string): Segment {
  if (inner.length >= 2 && inner.startsWith('"') && inner.endsWith('"')) return { field: inner.slice(1, -1) };
  if (/^\d+$/.test(inner)) return { index: Number(inner) };
  const eq = inner.indexOf("=");
  if (eq > 0) return { key: inner.slice(0, eq), value: inner.slice(eq + 1) };
  throw new Error(`cannot read \`[${inner}]\` (use an index, key=value, or a quoted name)`);
}

export function lookup(value: unknown, segments: Segment[]): unknown {
  let current: unknown = value;
  for (const s of segments) {
    if ("field" in s) {
      if (!isObj(current) || !(s.field in current)) return undefined;
      current = current[s.field];
    } else if ("index" in s) {
      if (!Array.isArray(current) || s.index >= current.length) return undefined;
      current = current[s.index];
    } else {
      if (!Array.isArray(current)) return undefined;
      current = current.find((e) => {
        if (!isObj(e) || !(s.key in e)) return false;
        const v = e[s.key];
        return (typeof v === "string" ? v : JSON.stringify(v)) === s.value;
      });
      if (current === undefined) return undefined;
    }
  }
  return current;
}

// The judge: rules, paths, conditions, command matching and the case's lifecycle.
import assert from "node:assert/strict";
import { test } from "node:test";

import { condHolds, holds, Judge, type K8sObject } from "./judge.ts";
import { matches, parseCommand, type Touched } from "./matcher.ts";
import { lookup, parsePath, readRules, type CommandMatcher, type Rule } from "./rules.ts";

test("paths", () => {
  assert.deepEqual(parsePath("status.conditions[type=Ready].status"), [
    { field: "status" },
    { field: "conditions" },
    { key: "type", value: "Ready" },
    { field: "status" },
  ]);
  assert.deepEqual(parsePath("spec.containers[0].image")[2], { index: 0 });
  assert.deepEqual(parsePath('metadata.labels["a.b/c"]')[2], { field: "a.b/c" });
  assert.deepEqual(parsePath("[0]"), [{ index: 0 }]);
  for (const bad of ["", "a[", "a[x]"]) assert.throws(() => parsePath(bad));

  const m = {
    status: { phase: "Running", conditions: [{ type: "Initialized", status: "True" }, { type: "Ready", status: "False" }], containerStatuses: [{ restartCount: 7 }] },
    metadata: { labels: { "a.b/c": "x" } },
  };
  const get = (p: string) => lookup(m, parsePath(p));
  assert.equal(get("status.phase"), "Running");
  assert.equal(get("status.conditions[type=Ready].status"), "False");
  assert.equal(get("status.containerStatuses[0].restartCount"), 7);
  assert.equal(get('metadata.labels["a.b/c"]'), "x");
  assert.equal(get("status.conditions[type=Nope].status"), undefined);
  assert.equal(get("status.containerStatuses[1]"), undefined);
  assert.equal(get("status.phase.deeper"), undefined);
});

test("conditions", () => {
  const m = { n: 2, s: "hello world", list: ["a", 1], nothing: null };
  const ok = (c: object) => condHolds({ path: "n", ...c } as never, m);
  assert.ok(ok({ equals: 2 }) && ok({ equals: 2.0 }) && !ok({ equals: 3 }));
  assert.ok(ok({ notEquals: 3 }) && ok({ path: "missing", notEquals: 3 }) && !ok({ path: "missing", equals: 3 }));
  assert.ok(ok({ atLeast: 2, atMost: 2 }) && !ok({ atLeast: 3 }) && !ok({ path: "s", atLeast: 1 }));
  assert.ok(ok({ path: "s", contains: "lo wo" }) && ok({ path: "list", contains: 1 }) && !ok({ path: "list", contains: "z" }));
  assert.ok(ok({ exists: true }) && ok({ path: "missing", exists: false }) && !ok({ exists: false }));
  assert.ok(ok({ path: "nothing", exists: false }), "null counts as absent");
  assert.ok(ok({ equals: 2, atLeast: 1 }) && !ok({ equals: 2, atLeast: 5 }));
});

const pods: K8sObject[] = [
  ["a", "web", "True"],
  ["b", "web", "False"],
  ["c", "db", "True"],
].map(([name, app, ready]) => ({
  kind: "Pod",
  metadata: { name, namespace: "default", labels: { app } },
  status: { conditions: [{ type: "Ready", status: ready }] },
}));
const rule = (r: object) => ({ label: "x", ...r }) as Rule;

test("rules select by kind, namespace, name and labels, and count", () => {
  const ready = [{ path: "status.conditions[type=Ready].status", equals: "True" }];
  assert.ok(!holds(rule({ select: { kind: "Pod", labels: { app: "web" } }, each: ready }), pods, 1), "pod b is not ready");
  assert.ok(holds(rule({ select: { kind: "Pod", labels: { app: "db" } }, each: ready }), pods, 1));
  assert.ok(holds(rule({ select: { kind: "Pod", name: "a" }, count: { exactly: 1 } }), pods, 1));
  const missing = rule({ select: { kind: "Pod", name: "zzz" } });
  assert.ok(!holds(missing, pods, 1), "assertions need at least one object by default");
  assert.ok(holds(missing, pods, 0), "constraints hold without objects");
  assert.ok(holds(rule({ select: { kind: "Pod", namespace: "ghost" }, count: { exactly: 0 } }), pods, 1));
  assert.ok(holds(rule({ select: { kind: "Pod" }, count: { min: 1, max: 3 } }), pods, 1));
  assert.ok(!holds(rule({ select: { kind: "Pod" }, count: { max: 2 } }), pods, 1));
  // Cluster-scoped kinds have no namespace.
  const ns: K8sObject[] = [{ kind: "Namespace", metadata: { name: "homicide" } }];
  assert.ok(holds(rule({ select: { kind: "Namespace", name: "homicide" } }), ns, 1));
});

const m = (matcher: CommandMatcher, line: string, touched: Touched[] = []) => matches(matcher, parseCommand(line.split(" "))!, touched);

test("commands are matched by verb, kind and name", () => {
  assert.ok(m({ verb: "logs", name: "payments-api*" }, "kubectl logs payments-api-abc-123"));
  assert.ok(m({ verb: "logs", name: "payments-api*" }, "kubectl logs deploy/payments-api"));
  assert.ok(!m({ verb: "logs", name: "payments-api*" }, "kubectl logs web-1"));
  assert.ok(m({ verb: "logs", resource: "deploy" }, "kubectl logs deploy/web"));
  assert.ok(!m({ verb: "logs", resource: "deploy" }, "kubectl logs web-1"));
  assert.ok(m({ verb: "logs", name: "informant" }, "kubectl logs informant -n homicide --tail 20"));
  // For `logs`, -p (--previous) and -f (--follow) take no value: the pod is still named.
  assert.ok(m({ verb: "logs", name: "api*" }, "kubectl logs -p api-7d9f"));
  assert.ok(m({ verb: "logs", name: "api*" }, "kubectl -n default logs -f api-7d9f -c app"));
  assert.ok(m({ verb: "get", resource: "events" }, "kubectl get ev -n default"));
  assert.ok(m({ verb: "get", resource: "events" }, "kubectl -n default get pods,events"));
  assert.ok(!m({ verb: "get", resource: "events" }, "kubectl get pods"));
  assert.ok(m({ verb: "get" }, "kubectl get pods"));
  assert.ok(m({ verb: "describe", name: "payments-api*" }, "kubectl describe pod payments-api-1"));
  assert.ok(!m({ verb: "describe", name: "payments-api*" }, "kubectl describe pods"));
  assert.ok(m({ verb: "set-env", name: "payments-api", list: true }, "kubectl set env deploy/payments-api --list"));
  assert.ok(!m({ verb: "set-env", list: true }, "kubectl set env deploy/payments-api A=B"));
  assert.ok(m({ verb: "set-env", list: false }, "kubectl set env deploy/payments-api A=B"));
  assert.ok(m({ verb: "rollout-restart", name: "web" }, "kubectl rollout restart deploy/web"));
  assert.ok(m({ verb: "delete", resource: "pods" }, "kubectl delete pod x"));
  assert.ok(m({ verb: "delete", resource: "deployments", name: "payments-api" }, "kubectl delete deployment payments-api --cascade=foreground"));
  assert.ok(!m({ verb: "delete" }, "kubectl get pods"));
  assert.ok(m({ verb: "exec", name: "web*" }, "kubectl exec web-1 -c app -- cat /etc/hosts"));
  assert.ok(m({ verb: "create", resource: "secret", name: "creds" }, "kubectl create secret generic creds --from-literal=a=b"));
  assert.ok(m({ verb: "explain", name: "pod.spec*" }, "kubectl explain pod.spec.containers"));
  assert.ok(!m({ verb: "explain", resource: "pods" }, "kubectl explain pods"));
  // File reads (vm/guest/readlog) are `cat`, whichever tool opened the file.
  assert.ok(m({ verb: "cat", name: "case/sticky-note.txt" }, "cat case/sticky-note.txt"));
  assert.ok(m({ verb: "cat", name: "case/*" }, "vi case/registry-note.txt"));
  assert.ok(!m({ verb: "cat", name: "case/sticky-note.txt" }, "head case/other.txt"));
  assert.equal(parseCommand(["ls", "-l"]), null);
});

test("file commands are matched by the objects they touched", () => {
  const web: Touched[] = [["Deployment", "web"]];
  assert.ok(m({ verb: "apply", resource: "deploy", name: "web" }, "kubectl apply -f a.yaml", web));
  assert.ok(m({ verb: "apply", name: "w*" }, "kubectl apply -f a.yaml", web));
  assert.ok(!m({ verb: "apply", resource: "pods" }, "kubectl apply -f a.yaml", web));
  assert.ok(!m({ verb: "apply" }, "kubectl apply -f a.yaml"));
  assert.ok(!m({ verb: "create" }, "kubectl apply -f a.yaml", web));
  assert.ok(m({ verb: "create", resource: "deployments.apps" }, "kubectl create -f a.yaml", web));
  assert.ok(m({ verb: "delete", resource: "deployment", name: "web" }, "kubectl delete -f a.yaml", web));
  assert.ok(m({ verb: "replace", name: "web" }, "kubectl replace --force -f a.yaml", web));
});

const ok = { label: "a", select: { kind: "Pod" }, each: [{ path: "status.phase", equals: "Running" }] };

test("rules are read and checked, with errors that name the mistake", () => {
  const r = readRules({
    success: { stableSeconds: 5, assert: [ok], constraints: [ok, { label: "c", forbid: { verb: "delete" } }] },
    findings: [{ id: "f", clue: "c", when: { anyOf: [{ command: { verb: "logs" } }] } }],
  });
  assert.equal(r.success!.stableSeconds, 5);
  assert.equal(readRules({ success: { assert: [ok] } }).success!.stableSeconds, 15);
  assert.deepEqual(readRules({}), { success: null, findings: [] });

  const err = (scenario: object, message: RegExp) => assert.throws(() => readRules(scenario), message);
  const success = (assert: unknown[], constraints: unknown[] = []) => ({ success: { assert, constraints } });
  err(success([]), /at least one assertion/);
  err(success([{ label: "a", select: { kind: "Pods" } }]), /unknown kind "Pods" \(expected ConfigMap, CronJob/);
  err(success([{ label: "a" }]), /needs a `select`/);
  err(success([{ label: "a", forbid: { verb: "get" } }]), /only allowed in constraints/);
  err(success([ok], [{ label: "c" }]), /exactly one of/);
  err(success([ok], [{ label: "c", forbid: { verb: "nuke" } }]), /unknown verb/);
  err(success([{ label: "a", select: { kind: "Pod" }, each: [{ path: "x" }] }]), /needs one of/);
  err(success([{ label: "a", select: { kind: "Pod" }, each: [{ path: "a[", equals: 1 }] }]), /unclosed/);
  err(success([{ label: " ", select: { kind: "Pod" } }]), /needs a `label`/);
  err({ success: { assert: [ok], stableSeconds: -1 } }, /negative/);
  err({ success: { assert: [{ label: "a", select: { kind: "Pod" }, evry: [] }] } }, /unknown field `evry`/);
  const finding = (id: string, when: object) => ({ findings: [{ id, clue: "c", when }] });
  err(finding("", { command: { verb: "get" } }), /non-empty and unique/);
  err(finding("f", {}), /exactly one of/);
  err(finding("f", { anyOf: [] }), /exactly one of/);
  err(finding("f", { command: { verb: "get", resource: "widgets" } }), /unknown resource/);
  err({ findings: [{ id: "f", clue: "c", when: { command: { verb: "get" } } }, { id: "f", clue: "d", when: { command: { verb: "get" } } }] }, /unique/);
  err({ findings: [{ id: "f", clue: " ", when: { command: { verb: "get" } } }] }, /needs a `clue`/);
  err({ success: { assert: [ok], constraints: { label: "c" } } }, /constraints must be a list/);
  err({ findings: { id: "f" } }, /findings must be a list/);
  err(success([{ label: "a", select: { kind: "Pod" }, each: { path: "x" } }]), /`each` must be a list/);
});

const SCENARIO = {
  success: {
    stableSeconds: 10,
    assert: [{ label: "the api is available", select: { kind: "Deployment", name: "api" }, each: [{ path: "status.availableReplicas", equals: 1 }] }],
    constraints: [{ label: "the api was not deleted", forbid: { verb: "delete", resource: "deployments", name: "api" } }],
  },
  findings: [{ id: "logs", clue: "It says why.", when: { command: { verb: "logs", name: "api*" } } }],
};
const api = (available: number): K8sObject[] => [
  { kind: "Deployment", metadata: { name: "api", namespace: "default" }, status: { availableReplicas: available } },
  { kind: "Node", metadata: { name: "kubenoire" } },
];
const ran = (line: string, exitCode = 0, touched: [string, string][] = []) => ({ words: line.split(" "), exitCode, touched });

test("a fix that holds for the whole window closes the case", () => {
  const judge = Judge.forScenario(SCENARIO);
  judge.start(1000);
  judge.observe(api(0), 1000);
  judge.record(ran("kubectl logs deploy/api"), 1005);
  judge.observe(api(1), 1010);
  judge.observe(api(0), 1015); // flaps: the window starts again
  judge.observe(api(1), 1016);
  judge.observe(api(1), 1025);
  assert.equal(judge.status(1025).solved, false);
  judge.observe(api(1), 1026);
  const s = judge.status(1026);
  assert.equal(s.outcome, "closed");
  assert.equal(s.solvedAtSeconds, 26);
  assert.deepEqual(s.findings.found, [{ id: "logs", clue: "It says why.", atSeconds: 5 }]);
  judge.observe(api(0), 1030);
  assert.equal(judge.status(1030).outcome, "closed", "solving is final");
});

test("a forbidden command costs; failed commands count but unlock nothing", () => {
  const judge = Judge.forScenario(SCENARIO);
  judge.record(ran("kubectl logs api"), 0); // before the start: nothing counts
  judge.start(0);
  judge.record(ran("kubectl logs api-1", 1), 1);
  judge.record(ran("kubectl delete deployment api"), 2);
  judge.observe(api(1), 3);
  judge.observe(api(1), 13);
  const s = judge.status(13);
  assert.equal(s.outcome, "closedWithCost");
  assert.equal(s.commands, 2);
  assert.equal(s.findings.found.length, 0);
  assert.deepEqual(s.report!.constraints, [{ label: "the api was not deleted", ok: false, brokenAtSeconds: 2 }]);
  assert.deepEqual(s.report!.missedFindings, ["It says why."]);
});

test("a file command is judged by what it touched, even when it partly failed", () => {
  const judge = Judge.forScenario(SCENARIO);
  judge.start(0);
  judge.record(ran("kubectl delete -f other.yaml", 0, [["configmaps", "api"]]), 1);
  judge.record(ran("kubectl delete -f app.yaml", 1, [["deployments", "api"]]), 2);
  judge.observe(api(1), 3);
  judge.observe(api(1), 13);
  assert.equal(judge.status(13).report!.constraints[0].brokenAtSeconds, 2);
});

test("time runs out even when the cluster can no longer be seen", () => {
  const judge = Judge.forScenario(SCENARIO);
  judge.start(0);
  judge.observe(api(1), 5); // last seen: the assertion held (not long enough to close)
  judge.tick(600);
  assert.equal(judge.status(600).solved, false);
  judge.tick(900);
  const s = judge.status(900);
  assert.equal(s.outcome, "timeUp");
  assert.deepEqual(s.report!.assertions, [{ label: "the api is available", ok: true }]);
});

test("time runs out after fifteen minutes, reporting what held", () => {
  const judge = Judge.forScenario(SCENARIO);
  judge.start(0);
  judge.observe(api(0), 899);
  assert.equal(judge.status(899).secondsLeft, 1);
  judge.observe(api(0), 900);
  const s = judge.status(950);
  assert.equal(s.outcome, "timeUp");
  assert.equal(s.elapsedSeconds, 900);
  assert.deepEqual(s.report!.assertions, [{ label: "the api is available", ok: false }]);
});

test("the judge names the kinds its rules select", () => {
  const success = { ...SCENARIO.success, constraints: [{ label: "the service stays", select: { kind: "Service", name: "api" } }] };
  assert.deepEqual(Judge.forScenario({ ...SCENARIO, success }).kinds(), ["Deployment", "Service"]);
});

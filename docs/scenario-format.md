# Scenario format

A scenario is a folder, `scenarios/<id>/`, with `scenario.json` and the files it points to. The
JSON holds the **story and the rules** (title, briefing, hints, success, findings, which program
each image runs). Every **Kubernetes object** is ordinary YAML in the files listed in `manifests`,
applied to a real cluster with `kubectl apply`. `make vm` builds the case's cluster from them;
the browser plays it. `success` and `findings` are validated strictly, so a typo there is an error
that names the rule, not a silently ignored field.

```
scenarios/sealed-envelope/
  scenario.json
  manifests/postgres.yaml     what to kubectl apply (multi-document YAML)
  manifests/payments.yaml
  case/sticky-note.txt        a file in the player's home (cat, vi, kubectl apply -f)
  solution.json               one way to solve it (make vm-check plays it)
  alternates/*.json           other fixes that must close the case too
```

## Player-facing

| field | meaning |
|---|---|
| `schemaVersion` | must be `3` |
| `id`, `title` | identity and case-file title; `id` must match the folder name |
| `briefing` | the story shown in the case file (a scenario without one is a test fixture, not listed) |
| `objective` | the one visible goal, in the briefing's own words (no extra clues) |
| `hints` | optional list, revealed one at a time on request |
| `chapter` | optional whole number from 1: the case's place in the campaign |

**The campaign.** The game leads the player through the cases in `chapter` order (cases without one
come last, by id). A new player starts on the first; a case opens when the one before it is solved
(running out of time does not count). Progress is kept in the browser.

There is no time setting: **every case gets the same 15 minutes** from the moment the player gets
the terminal, and a case still open then closes as `timeUp` (the report names what did not hold).

## The cluster

```json
"images": {
  "registry.example.com/payments-api:2.4.1": {
    "app": "db-client",
    "config": { "name": "payments-api", "version": "2.4.1", "databaseUrlEnv": "DATABASE_URL" }
  },
  "registry.example.com/badge-scanner:1.0": { "app": "nginx", "auth": { "username": "scanner", "password": "s3cr3t" } },
  "registry.example.com/evidence:2.4.l": { "app": "nginx", "exists": false }
},
"manifests": ["manifests/postgres.yaml", "manifests/payments.yaml"],
"backstory": { "settleSeconds": 60 },
"files": ["case/sticky-note.txt"]
```

- **The cluster** is k3s (one node, `kubenoire`) with CoreDNS, kube-proxy, NetworkPolicy (when a
  manifest has one) and a real kubelet and containerd. `manifests` are applied in order; a
  Namespace and what goes in it may share a file.
- **The backstory**: after the manifests are applied, the cluster runs for `settleSeconds`
  (default 60) before it is saved. Crash loops, restarts, failed pulls and their events happen
  then, for real. The player gets the cluster as it was saved, restored.
- **Images**: each image the manifests use is a template app (`app`, see [apps.md](apps.md))
  configured by `config` (passed to it as JSON). The case's own registry serves them, so a pod
  pulls them as from a real one: a tag that is not listed, or one with `"exists": false`, is
  `not found`; an image with `auth` answers 401 until the pod's pull secret gives that login.
  Name images by tag, not by digest. Every image also has busybox (`sh`, `wget`, `true`), for
  exec probes and `kubectl exec`.
- **Files**: copied into the player's home (`/root`), at the same relative path.
- **Restoring restarts containers.** The saved cluster's containers are gone with the machine that
  saved it, so each running container starts once more when the case opens (its `restartCount`
  goes up by one). Write constraints on restart counts as `atMost` the count after one restart.

## Success

```json
"success": {
  "stableSeconds": 15,
  "assert": [
    { "label": "payments-api is available again",
      "select": { "kind": "Deployment", "name": "payments-api" },
      "each": [ { "path": "status.availableReplicas", "equals": 1 } ] }
  ],
  "constraints": [
    { "label": "no web pod was disturbed",
      "select": { "kind": "Pod", "labels": { "app": "web" } },
      "count": { "min": 2 },
      "each": [ { "path": "status.containerStatuses[0].restartCount", "atMost": 1 } ] },
    { "label": "payments-api was not deleted",
      "forbid": { "verb": "delete", "resource": "deployments", "name": "payments-api" } }
  ]
}
```

- **Assertions** must all hold *continuously* for `stableSeconds` (default 15), so a fix that
  flaps does not count. The case then closes.
- **Constraints** are checked at every observation from the moment the player starts and are
  sticky: once broken they stay broken. The case still closes, but as `closedWithCost`, and the
  report names what was broken and when. A constraint is either a state rule (`select`) or a
  `forbid`den command.
- **`select`**: `kind` (a built-in kind: `Pod`, `Deployment`, `Service`, `Endpoints`, `Secret`,
  `Namespace`, `Job`, ...; see `vm/lib/kinds.ts`), optional `namespace` (default `default`;
  ignored for cluster-scoped kinds), `name`, and `labels` (all must match).
- **`count`**: `min`, `max` or `exactly`. Assertions default to "at least one"; constraints to no
  requirement.
- **`each`**: conditions every selected object must satisfy, read from the object as the API
  returns it. `path` is dotted, with `[0]` for an index, `[key=value]` to pick an array element, and
  `["a.b/c"]` for keys containing dots, for example `status.conditions[type=Ready].status`.
  Operators (all given ones must hold): `equals`, `notEquals`, `exists`, `atLeast`, `atMost`,
  `contains`.

## Findings

Hidden clues, unlocked by investigating. The player sees only how many there are (`1 / 3`) until
each is found; the report reveals the ones they missed.

```json
"findings": [
  { "id": "logs",
    "clue": "The app's last words: 'required environment variable DATABASE_URL is not set'.",
    "when": { "command": { "verb": "logs", "name": "payments-api*" } } },
  { "id": "note", "clue": "...", "when": { "command": { "verb": "cat", "name": "case/sticky-note.txt" } } }
]
```

`when.command` matches a command the player ran: `verb` (`get`, `describe`, `logs`, `exec`,
`set-env`, `set-image`, `rollout-restart|status|history|undo`, `delete`, `apply`, `create`,
`replace`, `patch`, `run`, `scale`, `label`, `expose`, `explain`, `cat`), optional `resource` (any
kubectl name for a kind), `name` (a trailing `*` makes it a prefix) and, for `set-env`, `list`.
`anyOf` takes several.

- `kubectl` commands are read from their words. A failed one unlocks nothing.
- Commands that act on files (`apply`, `create -f`, `delete -f`, `replace`, `patch`) match by the
  objects they actually wrote or deleted (the apiserver's audit log), whatever the file is called.
- `cat` matches any file the player opened in their shell (`cat`, `head`, `tail`, `less`, `more`,
  `vi`), by its path relative to the home folder (`case/sticky-note.txt`).

## The verdict

The status has `solved`, `outcome` (`closed`, `closedWithCost` or `timeUp`), `timeLimitSeconds`
and `secondsLeft`, the findings, and a `report` once the case has closed. A case solved in time is
final. Loading or restarting a case restores its cluster afresh: nothing carries over between
attempts.

## Checking a scenario

`solution.json` and each `alternates/*.json` list steps: `{"kind": "eval", "command": "..."}` runs
a line in the player's shell (through the same logging `kubectl`), `{"kind": "advance",
"seconds": n}` waits. `make vm-check VM_SCENARIO=scenarios/<id>/scenario.json` restores the case for
each and requires the judge to close it as `closed`. Build the case first with `make vm
VM_SCENARIO=…`; a case is rebuilt only when its images, manifests, files or backstory change, and
a solution is replayed only when it, the scenario, the cluster or the judge changed (`FORCE=1`
does everything again).

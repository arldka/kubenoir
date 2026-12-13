# Template apps

What a container does is decided by a real program: a template app in `apps/`, written in plain
Rust (`std::env::var`, `println!`, `std::thread::sleep`, `std::process::exit`) and built as a
static Linux binary for `aarch64-unknown-linux-musl` (`make apps`, linked with the toolchain's own
`rust-lld`). Every case image is one of them, packed with a busybox layer into an OCI image that
the case's registry serves (see [vm.md](vm.md)).

A scenario picks an app per image (`"app": "db-client"`) and configures it with `config` (see
[scenario-format.md](scenario-format.md#the-cluster)). Apps are built from this repository with
the cases, so there are no versions to pin.

## How a run works

The app runs as the container's process, on the real cluster:

- **Arguments.** `argv[0]` is `/app`, `argv[1]` the image's `config`, as JSON (`kit::config`).
- **Environment, volumes, probes, restarts** are Kubernetes', unchanged: the kubelet resolves
  `env`, `envFrom` and `valueFrom` (a missing key keeps the container from starting), mounts the
  pod's volumes, runs its probes and restarts it as its `restartPolicy` says.
- **Output.** Lines on stdout and stderr are the container's log (`kubectl logs`).
- **Ending.** Returning from `main` exits with 0, `std::process::exit(n)` with `n`.
- **Networking is real.** `kit::serve(port, handler)` listens on a TCP port and answers each
  request; `kit::ask(host, port, method, path)` connects to `host:port` through the cluster's DNS
  and Services. Both speak a minimal HTTP/1.1, so `wget`, probes and other apps get real answers.
  A failed `ask` says why, as a client would: the name does not resolve, the connection is
  refused, or nobody answered in time.
- **Behavior lives in the code.** The answer to a request, a log line, an exit code: all come
  from the app's code and its environment, never from a table in the scenario.

## Templates

### `db-client`

A service that reads a PostgreSQL URL from its environment, connects, then serves.

| config | meaning |
|---|---|
| `name`, `version` | shown in the start-up line |
| `databaseUrlEnv` | variable holding the URL (default `DATABASE_URL`) |
| `portEnv` | variable holding the listen port (default `PORT`) |
| `database` | optional, the earlier model: the one server that exists (`host`, `port`, `user`, `name`, optional `password`). Without it the server is whatever the cluster has at the URL's address (see below) |

It logs `starting` and `loading configuration`, then one second later does one of the following:

| the URL | it logs | then |
|---|---|---|
| unset or empty | `ERROR required environment variable … is not set` | exits 1 |
| not `postgres://[user[:password]@]host[:port][/database]` | `ERROR invalid …` | exits 1 |
| another host or port (or no port) | `connecting to …`, `ERROR could not connect to …: connection refused` | exits 1 |
| right server, but another user, database or password | `connecting to …`, `ERROR the database server rejected the connection: unknown role or database` | exits 1 |
| exactly right | `connecting to …`, `connected to …`, `listening on :<port>` | serves |

Every failure ends with `FATAL cannot start without a database connection, exiting`. Missing parts
never fall back to defaults, so exactly one URL works.

Without `database`, the connection goes through the cluster: the URL's host is resolved from the
pod's namespace (short name, `svc.ns`, FQDN), through the Service and its ready endpoints, to the
program that listens on the port (a `postgres` pod). The client then tries to log in, so the
failures are the real ones: `could not translate host name … Name or service not known`,
`Connection refused` (no ready endpoint, or nothing listening), `timeout expired` (a port the
Service does not expose) or the server's own `FATAL:` line. The cluster is read when the container
starts: a database that comes up later is found by the next run, not the current one.

### `postgres`

A PostgreSQL server in the manner of the official image. `POSTGRES_PASSWORD` is required (without
it the container prints the image's error and exits 1); `POSTGRES_USER` defaults to `postgres` and
`POSTGRES_DB` to the user. It logs `ready to accept connections`, listens on `port` (config,
default 5432) and lets a client in only when role, database and password all match, answering
`FATAL:  role/database "x" does not exist` or `password authentication failed` otherwise.

### `echo-env`

Reports the environment it was started with: logs `<name> <version> starting`, then `NAME=value` for
each name in the config's `vars` (or `WARN NAME is not set`), then `reporting for duty`, and serves.
Config: `name`, `version`, `vars`.

### `nginx`

A healthy nginx. It prints its start-up lines and serves forever. It takes no config.

### `http-responder`

A small web service. It logs `<name> <version> starting (pid 1)`, then `listening on :<port>`, and
serves: `/` answers its banner, `/healthz` answers `ok`, anything else 404. The port is the
environment variable named by `portEnv` (default `defaultPort`, 8080); a value that is not a number
makes it exit 1. `WARMUP_SECS` (environment) makes it load for that long before it listens, which
is what a probe that fires too early trips over. For `exec` probes it understands the command
`true`. Config: `name`, `version`, `portEnv`, `defaultPort`.

### `watcher`

A service configured by files. At start it reads each file in `WATCH_FILES` (comma-separated
absolute paths) and logs `loaded <path>: <content>`; a file it cannot read is logged with the
reason, and fatal with `EXIT_ON_ERROR=1`. With `"reload": true` in the image config it re-reads
them every `WATCH_INTERVAL` seconds (default 30) and logs `reloaded <path>: ...` when one changed;
without it, it keeps what it read at start for good. Config: `name`, `version`, `reload`.

### `scribe`

A service that keeps a log file: it appends `entry N` to `SCRIBE_FILE` every `SCRIBE_INTERVAL`
seconds (default 10) and logs what it wrote or why it could not. `SCRIBE_COUNT=N` makes it stop
after N entries and exit cleanly. Config: `name`, `version`, `exitOnError` (give up when a write
fails).

### `script`

Fixed output that ignores the environment. Use it for batch jobs, sidecars and filler.

```json
{ "logs": [ { "at": 0, "line": "migrating" }, { "at": 4, "line": "done" } ], "exit": { "at": 5, "code": 0 } }
```

Lines are printed at their `at` second (equal times keep their order). Without `exit` the process
keeps running.

## Adding a template

1. Add a crate under `apps/` (copy `nginx`), list it in `apps/Cargo.toml` `members`, and use `kit`
   for config, log lines, `serve` and `ask`.
2. Add unit tests in the crate, use it from a case, and check the case with `make vm-check`.
3. Document it here.

Keep config descriptive. If a template starts growing `when`/`then` keys, the behavior belongs in
its code instead.

# Firelite in Blood

A standalone implementation of Firelite's local backend in [Anomaly Blood](https://github.com/anomalyco/blood), alongside the Rust implementation. No Rust binary, library, Firebase CLI or JVM is used by the Blood backend. The two versions share the browser console HTML and Node Functions worker source. As in Rust, the emulators are for **local test data only**. ID tokens are unsigned, Auth is not a security boundary and Storage does not enforce security rules.

## Build and run

Use Blood v0.0.19 (`5e13f0cd`) with its first-party `http` and `bsqlite` packages. Run from the repository root:

```sh
mkdir -p target/release
(cd bloodport && blood pkg fetch && blood check && blood test -k bloodport && \
  blood build --release -o ../target/release/firelite-blood)

target/release/firelite-blood daemon --project demo-firelite --port 9099
# Browser management console: http://127.0.0.1:9099/__/ui
```

Keep the executable in `target/release` or set `FIRELITE_BLOOD_DIR` to the absolute `bloodport` directory so it can locate the HTML and Node sources when invoked from another checkout. Only `functions` and `emulators` need Node and an installed Functions project. Use a supported Node version with `module.registerHooks` for `--selective-load`.

```sh
target/release/firelite-blood functions --project demo-firelite --watch ./functions --port 5001
target/release/firelite-blood emulators --project demo-firelite --watch ./functions \
  --auth-port 9099 --storage-port 9199 --pubsub-port 8085 --tasks-port 9899 \
  --functions-port 5001 --filter api --filter jobs --no-reload
```

`--filter` may be repeated. `--selective-load` requires a filter and an ESM entrypoint. `--no-reload` disables file watching. Without it the controller starts a replacement worker before removing the old one. The `emulators` command supplies local emulator addresses to the Node process.

### Auth persistence

`daemon` and `emulators` accept `--persist .firelite/state.sqlite`. Use `reset --project demo-firelite --persist .firelite/state.sqlite` to delete a project's saved users. SQLite uses the Rust `auth_projects` schema. Stop the previous writer before changing implementations and back up any data you care about. Only accounts are durable, not tokens, codes, objects, subscriptions or tasks.

### Scope

- `net.blood` uses a single readiness queue for HTTP/1.1 and HTTP/2 prior knowledge (h2c). `pubsub_grpc.blood` handles unary protobuf RPCs directly in Blood. This is the Firelite subset, not the complete Google Cloud gRPC APIs.
- Auth supports project namespaces, password, anonymous, custom token, federated and phone sign-in, MFA, email links, provider widgets, Admin SDK account management and claims. `persistence.blood` reads and writes SQLite via Blood's `bsqlite`.
- Storage supports GCS and Firebase HTTP APIs, binary uploads, resumable sessions, checksums and object finalization. Pub/Sub supports REST, unary gRPC and publish triggers. Cloud Tasks supports local queue operations and HTTP dispatch.
- `functions.cjs` manages the checkout-specific Node worker, HTTP forwarding, callable functions and event routing. Gen 1 and Gen 2 handlers run in the checkout's Node environment. The daemon alone does not start Node.
- Local-only restrictions: IPv4 loopback, 16 MiB request cap, bounded connections, and no outbound task dispatch to arbitrary internet hosts. Use `--dispatch-local` for standalone daemon task dispatch. `emulators` enables it automatically. Never expose the listeners publicly.

### Differences from Rust

- The Blood daemon restricts task destinations to explicit `http://127.0.0.1:PORT/path` URLs or the configured local Functions worker. It accepts GET, POST, PUT and DELETE. Task delivery uses a fixed 30-second timeout rather than Rust's per-task `dispatchDeadline`. The caller waits for delivery, but the network loop remains available to the handler.
- Blood handles multipart uploads as bytes. The separate external application client probe includes a non-UTF-8 fixture that fails SDK checksum validation on Rust 0.9.0. This test is not part of `ciLocalIntegration`.
- Blood loads the console and worker from the source tree instead of embedding them in the binary. Functions mode uses an additional Node controller process; daemon mode does not.

## Verify and compare

From the repository root on Linux, with Cargo, Python 3, Node and the locked harness dependencies:

```sh
cargo build --release
cargo test --release
npm ci --ignore-scripts --prefix harness
# After fetching dependencies, run the probes with no external network.
unshare -Urn bash -ec 'ip link set lo up; python3 bloodport/compare.py'
```

`compare.py` discovers and runs the same externally runnable Rust HTTP contract tests against fresh instances of each executable, including the configured-project cases. Three tests that instantiate private Rust state directly are not counted as external coverage. Instead the runner separately tests SQLite restart/reset, cross-implementation restarts and multi-port trigger/task delivery. It also runs the Firebase Auth, Admin, Storage, GCS, Pub/Sub and Functions probes, including selective loading, hot reload and recovery after an intentional worker exit. A deliberate task rejection checks that the caller receives HTTP 502; expect a delivery failure log. `--rounds 0` skips timing. `--app /path/to/checkout` adds a small binary upload probe using the application's Storage client. That probe is separate from the full integration suite.

The microbenchmark alternates the order of release builds for nine rounds. Readiness is spawn through the first successful `/__/health`. Warm RSS comes from `/proc` after 50 cycles. Each sample times 1,000 sequential 4 KiB upload, download, byte-check and delete cycles over one connection, including Python client time. All daemon measurements exclude Functions workers. These are local workload measurements, not general language comparisons.

### External application integration suite

Use a dedicated application worktree with its workspace dependencies installed, `functions/local.env.sh` configured for local development and a local PostgreSQL 18 toolchain on PATH. The Linux runner requires user, PID and network namespaces, `ip`, Node, pnpm and the `en_US.UTF-8` locale. The runner expects the application scripts described below. Set `FIRELITE_APP_DB` to the local database and owner name (default `demo`, also used as the disposable test password); the runner sets `<UPPERCASE_DB>_ENVIRONMENT=local`. Run sequentially, not concurrently in one checkout:

```sh
bloodport/app-integration.sh /path/to/app-worktree target/release/firelite
bloodport/app-integration.sh /path/to/app-worktree target/release/firelite-blood
```

Vitest caches durations and failures in `functions/node_modules/.vite/vitest`. The runner moves this directory to `prior-vitest` in each run directory before starting Vitest. Without this step the previous run can change file order: the E2E user fixture and the embed onboarding fixture share a phone number and fail in reverse order on both implementations.

Each invocation creates a temporary home and a new PostgreSQL cluster in a loopback-only namespace, applies migrations and permissions, builds Functions, starts the supplied binary via `scripts/firelite.sh integration`, seeds data and runs `pnpm --filter functions ciLocalIntegration` without test filters or bail. Logs and the stopped database remain in the printed directory; remove it after inspection. The suite includes database and emulator tests. It does not run `ciIntegration`, which contacts live third parties, or browser E2E tests.

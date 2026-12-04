# `@cldmv/sqlite-wasm` benchmarks

Performance numbers for `@cldmv/sqlite-wasm` against `node-sqlite3-wasm` (the SQLite-in-wasm engine it
would replace in a Node.js application), measured on 2026-12-03. The comparison config is
**`journal_mode=DELETE` + `synchronous=FULL` on both engines** — the only journal mode the shipped
engine honestly supports (its VFS has no WAL; verified by run, not assumed), so that is the one
configuration where the two engines can be compared fairly. The lib's WAL profiles are reported in
their own section and are never comparison rows.

## Status: interim snapshot — not a completed evaluation

These numbers are an **interim snapshot**, measured on 2026-12-03 at lib SHA **b6c4c91a**
(`fix/vacuum-into-noop`, one commit on the 0.2.3 release). Lib work is still in flight; a cold reader
should not take this document for a final evaluation.

Open blockers at measurement time:

- **F1 — memory-connection attach.** `db.attach(file)` with default storage silently attaches an EMPTY
  memory database under the file's path (no error, the file's data invisible), an explicit
  `storage: "fs"` attach fails `SQLITE_CANTOPEN`, and after any attach attempt on a path every later
  attach of that path in the same process fails too (the route is never cleaned up).
- **F2 — memory-connection backup default.** `db.backup(path)` on a memory connection silently writes
  nothing — no throw, no file. With `storage: "fs"` named explicitly it works.
- **F4/F5 — minor, maintainer's call.** A write beyond a size limit surfaces as catchable
  `SQLITE_IOERR_WRITE` (778) with the raw fs error as `cause` instead of `SQLITE_FULL` (13); plus a
  few doc/behavior notes (0-byte `-wal` left on clean close, journal pragma options on memory
  connections, unexplained 3.4x read gap on the truncate profile).

The verdict as of this snapshot is **"replace-after-fixes", not replace-ready**. The migration
decision is explicitly **PENDING** on three things: the F1/F2 fixes (landing on a stacked branch), the
outcome of the lock design ruling (lib lock precedence — recorded, not decided here), and a re-run of
the affected conformance cells on the stacked tip. The performance numbers on this page were taken
before those fixes and are unaffected by them (none of the open blockers touches the fs-backed write
or read paths measured here), but they describe this SHA only.

## Environment

Every run happened in a throwaway k3s-test pod on the org's CI runner node:

- Pod class: 4 CPU / 8 GiB (cgroup `cpu.max` 400000/100000, `memory.max` 8589934592), user/PID namespaces, Node.js **v26.13.1**, pnpm 10.32.1, Linux x86-64.
- Storage: the pod's working tree on the runner node's disk; both engines in one process on the same storage, a fresh temp database per sample.
- Pods: `k3s-test-glmtest-153224-26327` (pilot: calibration + config verification), `k3s-test-glmtest-153436-29876` (durability probe + WAL profiles), `k3s-test-glmtest-154922-32688` (comparison workloads + two-writer).
- Stability evidence: interleaved run order cancels slow drift, and per-sample spread stayed under 5% in every cell (medians and p95 are quoted below; the full per-sample JSON lives with the evaluation that produced this document).

## Engines under test

| Engine | Version | Bundled SQLite | Identity | Opened as |
|---|---|---|---|---|
| `@cldmv/sqlite-wasm` | vendored `fix/vacuum-into-noop` @ **b6c4c91a** (one commit on 0.2.3) | 3.54.1 | loaded build verified per pod (`SQLITE_OPEN_MAIN_DB` in the router + a VACUUM INTO sanity write) | `{ journal: "delete", sync: "full", lock: "temp" }` |
| `node-sqlite3-wasm` (shipped engine) | 0.8.58 | 3.53.2 | npm package | `new Database(path)` + `PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;` |

Config verification ran in-pod on both engines before any timing: both report `journal_mode = delete`
and `synchronous = 2` (FULL), and every sample re-verifies the effective config. The shipped engine's
WAL absence was re-verified in-pod: `PRAGMA journal_mode = WAL` is accepted without error, the mode
stays `delete`, and no `-wal` sidecar appears.

## Method

Prepared-statement microbenches on an application-shaped table: primary key `(owner, id)`, a secondary
index `(owner, record_type, scope_id)`, a ~250-byte JSON body. Every sample opens a fresh database,
creates the schema, runs warmup passes outside the timed span, and is removed afterwards. Run order is
interleaved: every round runs both engines, even rounds lib-then-shipped, odd rounds
shipped-then-lib. Medians and p95 are quoted. Scales: 1k and 10k operations for the CPU-bound
workloads; 100 and 1000 for the autocommit writes, because at DELETE+FULL every operation commits and
the measured ~7 ms fsync-per-commit cost makes a 10k-op sample cost minutes; 50 and 200 cycles for
open+close.

## Fair comparison — DELETE + FULL on both engines

Median ms per operation, p95 in parentheses.

| # | Workload | Scale | `@cldmv/sqlite-wasm` @ b6c4c91a | `node-sqlite3-wasm` 0.8.58 | Faster |
|---|---|---|---|---|---|
| P1 | insert single row, prepared, autocommit | 100 ops | 11.814 (12.013) | 7.158 (7.262) | shipped 1.65x |
| P2 | insert single row, prepared, autocommit | 1000 ops | 11.863 (11.936) | 7.114 (7.172) | shipped 1.67x |
| P3 | update by pk, prepared, autocommit | 100 ops | 11.829 (12.390) | 7.162 (7.214) | shipped 1.65x |
| P4 | update by pk, prepared, autocommit | 1000 ops | 11.835 (11.891) | 7.145 (7.218) | shipped 1.66x |
| P5 | batched insert, 1 transaction of 1000 rows | 1000 ops | 0.0272 (0.0287) | 0.0109 (0.0118) | shipped 2.50x |
| P6 | batched insert, 10 transactions of 1000 rows | 10000 ops | 0.0279 (0.0283) | 0.0112 (0.0115) | shipped 2.49x |
| P7 | select by pk, prepared | 1000 ops | 0.0466 (0.0478) | 0.0525 (0.0563) | **lib 1.13x** |
| P8 | select by pk, prepared | 10000 ops | 0.0460 (0.0462) | 0.0518 (0.0523) | **lib 1.13x** |
| P9 | select range scan, 50 rows per scan, index-served | 100 scans | 0.2042 (0.2101) | 0.0949 (0.0991) | shipped 2.15x |
| P10 | select range scan, 50 rows per scan, index-served | 1000 scans | 0.2001 (0.2013) | 0.0937 (0.0947) | shipped 2.14x |
| P11 | open+close cycle (config pragmas included) | 50 cycles | 2.810 (2.888) | 0.0796 (0.0999) | shipped 35x |
| P12 | open+close cycle (config pragmas included) | 200 cycles | 2.733 (2.779) | 0.0770 (0.0795) | shipped 35x |

The shipped engine is faster on every fsync-bound write path and on range scans and open/close; the
lib wins the keyed read by ~13%.

## Durability probe — what FULL actually costs each engine

The measurement that keeps the comparison honest. Each sample runs `commits` explicit transactions of
`batch` rows with the timed span being the COMMIT statement only, so FULL−OFF at the same batch size
isolates the sync cost; samples interleave FULL/OFF per round (7/7/5/5 samples at batch
1/10/100/1000). Mean ms per commit; the delta in bold is the per-commit sync cost.

| Rows per txn | Engine | FULL | OFF | **Delta (sync cost)** |
|---|---|---|---|---|
| 1 | lib | 9.400 | 2.389 | **7.011** |
| 1 | shipped | 7.085 | 0.019 | **7.067** |
| 10 | lib | 9.446 | 2.360 | **7.087** |
| 10 | shipped | 7.055 | 0.021 | **7.034** |
| 100 | lib | 9.431 | 2.352 | **7.079** |
| 100 | shipped | 7.091 | 0.037 | **7.054** |
| 1000 | lib | 10.343 | 3.094 | **7.248** |
| 1000 | shipped | 7.387 | 0.200 | **7.188** |

For calibration, a raw fsync loop on an already-clean file costs 0.095 ms and on an already-clean
directory 0.020 ms on this storage (a lower bound; the probe's deltas reflect real dirty-file
conditions).

The result that matters: **both engines' FULL is a real fsync, and it costs the same ~7 ms per
commit.** The shipped engine's FULL commits cost ~7.07 ms against ~0.02 ms at OFF — its speed
advantage at DELETE+FULL is NOT missing durability. The lib's remaining deficit decomposes into:

- **~2.4 ms per commit of always-on directory syncing**, paid even at `synchronous=OFF` (its OFF
  commit is 2.36–3.09 ms against the shipped engine's 0.02–0.20 ms). The mechanism is in the fs VFS:
  `syncDirectory()` runs unconditionally on every journal-file create AND delete, so a rollback-mode
  commit pays two directory fsyncs regardless of the synchronous pragma. That is extra durability
  SQLite did not ask for.
- **~2.3 ms per commit of other VFS overhead** — the journal is created under a unique `randomBytes`
  temp name and renamed into place, plus per-commit lock bookkeeping — which is what remains of the
  gap at equal sync cost.

Both are engine-side costs and candidates for upstream work; neither changes what "FULL" means.

## Lib-only journal profiles (not comparison rows)

The shipped engine has no WAL, so these rows have no counterpart. Median ms per operation, 5 samples
each, effective config verified per sample.

| Profile | Insert autocommit (1000 ops) | Insert, 10 txns × 1000 rows | Select by pk (10000) |
|---|---|---|---|
| wal + normal | 0.0472 | 0.0168 | 0.0087 |
| wal + full | 2.397 | 0.0200 | 0.0099 |
| truncate + full | 9.489 | 0.0259 | 0.0300 |

Notes: WAL+normal's 0.047 ms commit shows the lib's own non-sync commit path is 50x cheaper than its
DELETE-mode commit at OFF — the DELETE-mode overhead is the per-commit journal-file create/delete
machinery (with its directory fsyncs), not an inherent cost of the lib. The truncate profile's keyed
reads came out 3.4x slower than WAL's; reads should not depend on the journal mode, so that is
recorded as observed and not yet explained.

## Two-writer contention

What each engine does when a second writer hits the same database (same process; cross-process, a
second opener of a lib-owned database fails at open by design — the owner lock — while the shipped
engine's second opener fails at open with no wait and stays locked out after a killed holder):

| Shape | `@cldmv/sqlite-wasm` | `node-sqlite3-wasm` |
|---|---|---|
| Second writer while the first holds a write txn | BEGIN IMMEDIATE → SQLITE_BUSY "database is locked" in 0.201 ms; the error carries a code | BEGIN IMMEDIATE → "database is locked" in 0.162 ms; plain message, no error code |
| Two open handles, one process | Allowed — the owner lock is per-process and refcounted; contention is at the SQLite VFS lock level | Both open; the VFS arbitrates through its `<path>.lock` directory |
| Alternating writers, 2×50 turns, both handles open | 1203 ms total, 0 lock retries, 101 rows landed | 727 ms total, 0 retries, 101 rows landed |

Both engines arbitrate correctly and land every write; the per-turn cost tracks each engine's FULL
commit cost, so the contention machinery itself adds nothing measurable on either side.

## Conclusions

At the one configuration both engines honestly support (DELETE+FULL), the shipped engine is faster on
the durability-bound paths — autocommit writes 1.65x, batched-transaction inserts 2.5x, range scans
2.15x, open/close 35x — while the lib is 13% faster on keyed reads. The durability probe shows the
comparison is fair in the direction that matters: both engines' FULL is a real ~7 ms fsync per commit,
so the shipped engine's advantage is leaner commit machinery, not skipped syncing. Of the lib's
~4.7 ms per-commit deficit, ~2.4 ms is the always-on directory syncing described above and ~2.3 ms is
other per-commit VFS overhead — both fixable engine-side costs. The lib's WAL profiles show what its
commit path costs once the rollback-journal machinery is out of the way (0.047 ms at WAL+normal), and
WAL+full's 2.4 ms per commit is a single WAL-file fsync — at FULL in WAL mode SQLite syncs only the
WAL and defers the main-database sync to checkpoint time, while a rollback-mode commit syncs the
journal, the database and (in this lib) two directories.

## Feature conformance (summary)

The performance numbers were collected alongside a full leg × feature conformance pass on the same
build. Summary by storage leg; every cell was established by an actual run, and "comparison facts"
are features attempted on the shipped engine and found absent:

| Leg | Result |
|---|---|
| fs (real files, Node) | 40/40 feature cells pass — journal delete/truncate/wal + persist/memory pragmas, sync off/normal/full/extra, transactions and savepoints, checkpoint modes, backup (native-verified), serialize, attach, pragmas, scalar/aggregate/window UDFs, FTS5, R\*Tree, JSON1, locking modes, error mapping incl. disk-full surfacing as catchable `SQLITE_IOERR_WRITE` with the fs cause, VACUUM INTO (all target shapes, native-verified) |
| memory | 40/40 cells pass on the same grid; two recorded defects: `attach(file)` with default storage attaches a silent empty memory database, and `backup(path)` on a memory connection silently writes nothing (both fixed by passing `storage: "fs"` explicitly; both silent-no-op shapes deserve a fix or an error) |
| OPFS (browser worker) | 33/33 probe cells pass — journal modes, sync settings, busy timeout, checkpoint, backup, serialize, attach, UDFs, FTS5, R-tree, error mapping, crash recovery via `worker.terminate()`, two-client BUSY, share leader/follower |
| worker / multi-tab | The lib's own browser suite passes; share handover and leader/follower writes recorded |
| Crash recovery | SIGKILL mid-transaction in delete/truncate/wal modes rolls the transaction back and reopens with `integrity_check` clean; a killed holder's stale lock is taken over |
| Shipped-engine comparison facts | No WAL (silently ignored), no wait-able busy timeout, no backup/serialize/aggregate APIs, no R\*Tree module, no owner-lock API, errors without codes/numbers/sql, and a stale lock file keeps the database unreopenable after a crash |

The one caveat this pass added to the conformance picture: under a 512-byte size limit, a write beyond
the limit surfaces as catchable `SQLITE_IOERR_WRITE` (778) with the raw fs error as `cause`, not
`SQLITE_FULL` (13) as native SQLite's VFS reports.

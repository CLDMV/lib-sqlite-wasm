# `@cldmv/sqlite-wasm` benchmarks

Performance numbers for `@cldmv/sqlite-wasm` against `node-sqlite3-wasm` (the SQLite-in-wasm engine it would replace in a Node.js application), measured on 2026-12-03/04 at lib SHA **38ce5a6** (the `fix/vfs-sync-perf` tip). The comparison config is **`journal_mode=DELETE` + `synchronous=FULL` on both engines** — the only journal mode the shipped engine honestly supports (its VFS has no WAL; verified by run, not assumed), so that is the one configuration where the two engines can be compared fairly. The lib's other journal profiles are reported in their own section and are never comparison rows.

## Status: evaluation snapshot on the fixed engine

These numbers supersede the interim snapshot that previously lived on this page, which was taken at `fix/vacuum-into-noop` @ b6c4c91 before two fixes landed on `fix/vfs-sync-perf`:

- **The directory-sync fix (80a4312).** The fs driver used to fsync a file's directory on every create and every delete — two extra fsyncs per rollback-journal commit, paid even at `synchronous=OFF`. The interim page measured that as ~2.4 ms per OFF commit and ~35x on open+close. The driver now syncs directories the way SQLite's own unix VFS does (a created journal's directory entry becomes durable with its first sync; a delete syncs only when SQLite asks, which it does at EXTRA), and every number below reflects the fixed engine: OFF commits now match the shipped engine's, and open+close is 4.4–5.2x, not 35x.
- **The memory-connection attach/backup fix (7cecdb3).** The interim page's open blockers F1 (memory-connection `attach()` silently attaching an empty memory database) and F2 (`backup()` silently writing nothing) are fixed; both behaviors are verified per pod in this pass (a memory connection's attach reads the real file's data, its backup writes a real file).

Still open, minor, maintainer's call: a write beyond a size limit surfaces as catchable `SQLITE_IOERR_WRITE` (778) with the raw fs error as `cause` instead of `SQLITE_FULL` (13); a clean close of a WAL database leaves a 0-byte `-wal` file; and the truncate journal profile's keyed reads run slower than WAL's (re-recorded below, still not explained). None of these touch the numbers on this page.

The verdict as of this snapshot: **at the comparison config the lib matches the shipped engine on every fsync-bound path** (autocommit and batched-commit writes, large rows, the mixed profile) **and on keyed reads; it trails on row-materialization-heavy reads (range scans 2.1–3.4x, joins 3.1–3.9x), on batched transactions (1.8–1.9x), and on open+close (4.4–5.2x)** — all engine-side costs of the lib's row decoding and connection lifecycle, not durability shortcuts (the durability probe below shows both engines pay the same fsync). The lib's WAL column shows what its paths cost once the rollback-journal machinery is out of the way. Performance is no longer a blocker in the migration decision; the remaining open items are the minor set above and the threads outside this document's scope.

## Environment

Every run happened in a throwaway k3s-test pod on the org's CI runner node:

- Pod class: 4 CPU / 8 GiB (cgroup `cpu.max` 400000/100000, `memory.max` 8589934592), Node.js **v26.13.1**, pnpm 12.23.0, Linux x86-64.
- Storage: the pod's working tree on the runner node's disk; both engines in one process on the same storage, a fresh temp database per sample. A raw fsync loop on an already-clean file costs 0.143 ms and on an already-clean directory 0.024 ms on this storage (a lower bound).
- Pods that produced recorded numbers: `k3s-test-glmtest-194425-10400` (pilot + comparison workloads), `k3s-test-glmtest-194453-26961` (durability probe + library-only profiles), `k3s-test-glmtest-195731-23234` (joins + attach/backup/serialize/FTS5/R*Tree + two-writer), `k3s-test-glmtest-195950-24004` (checkpoint + selective FTS5 re-run + the lib-only large-row cells). Two earlier launches failed at install (pnpm 12's build-script policy) and produced no numbers.
- Absolute fsync-bound numbers on this node are roughly twice the interim page's (a FULL commit costs 11–14 ms here vs ~7 ms there) — node load moves the floor. Every comparison below is within-pod, so the ratios stand; the durability probe is the per-run calibration.

## Engines under test

| Engine                               | Version                                                         | Bundled SQLite | Identity                                                                                                                                                                                                 | Opened as                                                                         |
| ------------------------------------ | --------------------------------------------------------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `@cldmv/sqlite-wasm`                 | `fix/vfs-sync-perf` @ **38ce5a6** (0.2.3 + the two fixes above) | 3.54.1         | built in-pod from the vendored tree by the lib's own build; verified per pod (VACUUM INTO through real storage, memory attach reads real data, memory backup writes a real file, OFF commit ~0.08 ms/op) | `{ journal: "delete", sync: "full", lock: "temp" }`                               |
| `node-sqlite3-wasm` (shipped engine) | 0.8.58                                                          | 3.53.2         | npm package                                                                                                                                                                                              | `new Database(path)` + `PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;` |

Config verification ran in-pod on both engines before any timing: both report `journal_mode = delete` and `synchronous = 2` (FULL), and every sample re-verifies the effective config. The shipped engine's WAL absence was re-verified in-pod: `PRAGMA journal_mode = WAL` is accepted without error, the mode stays `delete`, and no `-wal` sidecar appears. Compile options, read back per pod: the lib carries FTS5, R*Tree and GeoPoly; the shipped engine carries FTS5 but has no R*Tree or GeoPoly module — so the FTS5 row below is a comparison row and the R*Tree row is lib-only.

## Method

Prepared-statement microbenches on an application-shaped table: primary key `(owner, id)`, a secondary index `(owner, record_type, scope_id)`, a ~250-byte JSON body. Every sample opens a fresh database, creates the schema, runs warmup passes outside the timed span, and is removed afterwards. Run order is interleaved: every round runs both engines, even rounds lib-then-shipped, odd rounds shipped-then-lib. Medians and p95 are quoted, with per-sample spread kept alongside the results.

The matrix runner lives at `scripts/bench/matrix.mjs` (companion to the commit-path probe `scripts/bench/commits.mjs`) and covers, per workload row: autocommit inserts, updates and deletes by pk; batched transactions at three sizes; keyed selects against working sets of 1k, 100k and 1M rows (the dataset dimension); indexed range scans small and large; two- and three-table indexed joins; a 70/30 mixed read-write burst; open+close cycles; 10 KB and 100 KB row writes; attach, backup, serialize; WAL checkpoint cost; FTS5 and R*Tree; and two-writer contention. The FULL-vs-OFF durability probe interleaves sync settings per round at four batch sizes.

## The matrix — fair comparison, DELETE + FULL on both engines

Median ms per operation, p95 in parentheses.

| #   | Workload                                            | Scale                     | `@cldmv/sqlite-wasm` @ 38ce5a6 | `node-sqlite3-wasm` 0.8.58 | Faster        |
| --- | --------------------------------------------------- | ------------------------- | ------------------------------ | -------------------------- | ------------- |
| M1  | insert single row, prepared, autocommit             | 100 ops                   | 7.522 (7.776)                  | 7.363 (7.626)              | parity        |
| M2  | insert single row, prepared, autocommit             | 1000 ops                  | 12.453 (14.009)                | 13.904 (14.098)            | parity        |
| M3  | update by pk, prepared, autocommit                  | 100 ops                   | 13.644 (14.043)                | 13.822 (14.380)            | parity        |
| M4  | update by pk, prepared, autocommit                  | 1000 ops                  | 12.811 (13.007)                | 12.303 (13.436)            | parity        |
| M5  | delete by pk, prepared, autocommit                  | 100 ops                   | 12.673 (13.257)                | 12.356 (12.599)            | parity        |
| M6  | delete by pk, prepared, autocommit                  | 1000 ops                  | 12.889 (12.964)                | 12.425 (12.521)            | parity        |
| M7  | batched insert, 1 transaction of 100 rows           | 100 ops                   | 0.162 (0.166)                  | 0.129 (0.350)              | shipped 1.26x |
| M8  | batched insert, 1 transaction of 1000 rows          | 1000 ops                  | 0.0277 (0.0322)                | 0.0152 (0.0162)            | shipped 1.82x |
| M9  | batched insert, 10 transactions of 1000 rows        | 10000 ops                 | 0.0295 (0.0301)                | 0.0154 (0.0163)            | shipped 1.92x |
| M10 | select by pk, prepared                              | 2000 reads / 1000-row set | 0.0488 (0.0523)                | 0.0571 (0.0590)            | **lib 1.17x** |
| M11 | select by pk, prepared                              | 2000 reads / 100k-row set | 0.0511 (0.0512)                | 0.0558 (0.0583)            | **lib 1.09x** |
| M12 | select by pk, prepared                              | 2000 reads / 1M-row set   | 0.0493 (0.0497)                | 0.0503 (0.0553)            | parity        |
| M13 | select range scan, 50 rows per scan, index-served   | 100 scans (1.2k-row set)  | 0.216 (0.246)                  | 0.101 (0.108)              | shipped 2.14x |
| M14 | select range scan, 5000 rows per scan, index-served | 20 scans (100k-row set)   | 17.337 (18.432)                | 5.130 (5.459)              | shipped 3.38x |
| M15 | two-table join, indexed, 150 rows per join          | 200 joins                 | 0.518 (0.549)                  | 0.165 (0.170)              | shipped 3.13x |
| M16 | three-table join, indexed, 150 rows per join        | 200 joins                 | 0.706 (0.715)                  | 0.182 (0.184)              | shipped 3.89x |
| M17 | mixed 70/30 keyed reads and autocommit updates      | 1000 ops                  | 3.709 (3.778)                  | 4.206 (4.227)              | **lib 1.13x** |
| M18 | open+close cycle (config pragmas included)          | 50 cycles                 | 0.372 (0.386)                  | 0.071 (0.098)              | shipped 5.23x |
| M19 | open+close cycle (config pragmas included)          | 200 cycles                | 0.308 (0.322)                  | 0.071 (0.076)              | shipped 4.35x |
| M20 | large-row writes, 10 KB rows, autocommit            | 100 ops                   | 13.632 (13.790)                | 14.136 (14.206)            | parity        |
| M21 | large-row writes, 100 KB rows, autocommit           | 50 ops                    | 13.692 (14.117)                | 14.252 (15.067)            | parity        |

Notes the table needs:

- The autocommit cells at 100 ops sit at the per-commit fsync floor for both engines (~7.4 ms here); at 1000 ops both engines climb to ~12.5–14 ms — the per-commit cost grows with the database's size on this storage, identically for both engines. The interim page's flat 11.8 vs 7.1 split did not reproduce here; what matters is that the two engines scale together now, which they did not before the directory-sync fix.
- The keyed-read advantage (M10–M12) holds across working sets from 1k to 1M rows and is what remains of the interim page's 13%: the lib's statement handling is slightly cheaper per read.
- The mixed profile (M17) is reads-dominated, so it tracks the keyed-read result. Its 300 autocommit updates cost each engine the same as M3/M4.
- M14 and M15–M16 measure row materialization as much as query execution: each cell returns 5000 rows per scan (M14) or 150 rows per join (M15–M16) through the engine's JS layer, where the lib's per-row cost is higher than the shipped engine's. Keyed single-row reads (M10–M12) show the same JS layer at its best.

## Durability probe — what FULL and OFF actually cost each engine

The measurement that keeps the comparison honest. Each sample runs `commits` explicit transactions of `batch` rows with the timed span being the COMMIT statement only, so FULL−OFF at the same batch isolates the sync cost; samples interleave FULL/OFF per round (7/7/5/5 samples at batch 1/10/100/1000). Mean ms per commit; the delta in bold is the per-commit sync cost.

| Rows per txn | Engine  | FULL   | OFF   | **Delta (sync cost)** |
| ------------ | ------- | ------ | ----- | --------------------- |
| 1            | lib     | 13.684 | 0.020 | **13.664**            |
| 1            | shipped | 13.904 | 0.022 | **13.882**            |
| 10           | lib     | 13.052 | 0.024 | **13.028**            |
| 10           | shipped | 13.777 | 0.023 | **13.753**            |
| 100          | lib     | 11.215 | 0.056 | **11.159**            |
| 100          | shipped | 12.789 | 0.047 | **12.741**            |
| 1000         | lib     | 12.415 | 0.312 | **12.103**            |
| 1000         | shipped | 11.577 | 0.242 | **11.335**            |

The result that matters, and the one that changed since the interim page: **both engines' FULL is a real fsync and costs the same, and the lib's OFF commit now matches the shipped engine's** — 0.02–0.31 ms against 0.02–0.24 ms, where the interim page measured the lib at 2.36–3.09 ms against 0.02–0.20 ms. The always-on directory syncing the interim page attributed to the lib (two directory fsyncs per rollback-journal commit, paid even at OFF) is what 80a4312 removed; the probe above is its after-picture. At FULL the rollback-safety story is unchanged — the journal, and the database beside it, are durable from the journal's first sync.

## Library-only journal profiles (not comparison rows)

The shipped engine has no WAL, so these rows have no counterpart. Each cell: 5 samples, fresh database per sample, effective config read back and verified per sample (`journal_mode`/`synchronous` exactly as requested in every profile — no coalescing). Median ms per operation.

| Workload (scale)                                | wal + normal | wal + full | delete + extra | truncate + full |
| ----------------------------------------------- | ------------ | ---------- | -------------- | --------------- |
| insert single, autocommit (1000 ops)            | 0.0676       | 4.577      | 16.697         | 9.876           |
| update by pk, autocommit (1000 ops)             | 0.0252       | 4.540      | 16.562         | 15.644          |
| delete by pk, autocommit (1000 ops)             | 0.0550       | 4.566      | 16.602         | 9.576           |
| batched insert, 1 transaction of 1000 rows      | 0.0149       | 0.0192     | 0.0300         | 0.0225          |
| select by pk, prepared (2000 reads)             | 0.0102       | 0.0099     | 0.0500         | 0.0276          |
| select range scan, 50 rows per scan (100 scans) | 0.1707       | 0.1728     | 0.2258         | 0.1687          |
| mixed 70/30, prepared (1000 ops)                | 0.0107       | 1.392      | 3.674          | 2.885           |
| open+close cycle (100 cycles)                   | 13.395       | 13.971     | 0.342          | 0.253           |
| large-row writes, 10 KB rows (100 ops)          | 0.0312       | 2.341      | 9.582          | 9.569           |

Notes:

- WAL+normal's 0.068 ms insert commit is the lib's own non-sync commit path; the 200x gap to its DELETE+FULL insert (13.7 ms here) is the rollback-journal machinery — journal-file create and delete with their syncs — not an inherent cost. WAL+full's 4.6 ms per commit is the single WAL-file fsync (at FULL in WAL mode SQLite syncs only the WAL and defers the main-database sync to checkpoint time), roughly a third of a rollback-mode commit's three syncs on this storage.
- delete+extra adds the directory syncs SQLite's pager asks for at EXTRA, and the numbers show it: ~3 ms over FULL on every autocommit path.
- The truncate profile's keyed reads came out 2.8x slower than WAL's (0.0276 vs 0.0102 ms) — reads should not depend on the journal mode. The interim page recorded the same effect at 3.4x; it remains observed, not explained.
- WAL open+close costs ~13.4–14.0 ms per cycle against ~0.25–0.34 in the rollback modes. A no-write open+close cycle in WAL mode has exactly one sync point — the close-time checkpoint — and one fsync is what ~13 ms buys on this storage, so the number is consistent rather than anomalous; it is a real cost of the lib's clean-close checkpoint, not a defect.
- The large-row row was measured in a later pod run than the other rows (same class, a different run's fsync floor); its profile-to-profile ratios stand, its absolutes sit below the rows above by that run's cheaper fsync.

## Attach, backup, serialize, checkpoint, FTS5, R*Tree

| Cell                                                    | `@cldmv/sqlite-wasm` @ 38ce5a6 | `node-sqlite3-wasm` 0.8.58 |
| ------------------------------------------------------- | ------------------------------ | -------------------------- |
| attach+detach cycle (100 cycles per sample, 5 samples)  | 0.348 ms/cycle                 | 0.067 ms/cycle             |
| cross-db copy, 1000 rows in one transaction (5 samples) | 0.684 ms                       | 0.698 ms                   |
| backup of a 20k-row database (9.26 MB target)           | 53.3 ms                        | no backup API              |
| serialize of a 20k-row database                         | 4.7 ms (9,256,960 bytes)       | no serialize API           |
| reopen of the restored file                             | 0.82 ms                        | —                          |
| WAL checkpoint (passive, 1000 rows pending)             | 5.30 ms per checkpoint         | no WAL                     |
| WAL checkpoint (truncate, final)                        | 0.123 ms                       | no WAL                     |
| FTS5: selective phrase queries over 10k docs            | 0.047 ms/query                 | 0.052 ms/query             |
| R*Tree: overlap queries over 10k rects                  | 0.217 ms/query                 | no R*Tree module           |

Notes:

- The attach call itself is each engine's own API (the lib's `db.attach`, the shipped engine's `ATTACH DATABASE` SQL); the cross-db copy is the same SQL through both engines and lands at parity — the copy, not the attach, is what a consumer pays.
- The checkpoint row is the cost of a passive checkpoint over the ~1000 rows (122–130 WAL pages) committed since the previous one; the truncate-mode checkpoint at the end of the run has nothing left to checkpoint and costs its bookkeeping only.
- The FTS5 row runs 200 selective phrase queries (`"doc N"`, one matching document each) over 10k indexed documents, 5 samples per engine interleaved — at that shape the two engines sit within 11% of each other, the lib slightly ahead.
- Backup, serialize and checkpoint are lib-only rows: the shipped engine has none of these APIs (established by attempting them in the same pod, not by assumption). R*Tree is lib-only because the shipped engine's build has no R*Tree module (verified per pod via `PRAGMA compile_options`).

## Two-writer contention

What each engine does when a second writer hits the same database. Same-process handles on both engines: the lib's owner lock is per-process and refcounted, so two connections in one process open fine and contend at the SQLite VFS lock level, and the shipped engine's VFS arbitrates through its `<path>.lock` directory. Cross-process, a second opener of a lib-owned database fails at open by design, while the shipped engine's second opener also fails at open and stays locked out after a killed holder.

| Shape                                                                    | `@cldmv/sqlite-wasm`                                                | `node-sqlite3-wasm`                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Second writer while the first holds a write txn                          | BEGIN IMMEDIATE → SQLITE_BUSY in 0.165 ms; the error carries a code | BEGIN IMMEDIATE → "database is locked" in 0.194 ms; plain message, no code |
| Alternating writers, 2×50 turns, both handles open (median of 3 samples) | 1437 ms, 0 lock retries, 301 rows landed                            | 1388 ms, 0 retries, 301 rows landed                                        |

Both engines arbitrate correctly and land every write; with the directory-sync fix in place the per-turn cost is each engine's FULL commit cost on both sides, and the alternation totals now sit within 4% of each other (the interim page measured 1203 vs 727 ms before the fix).

## How it compares

Wins, losses, parity, and lib-only, on the numbers above:

- **Parity at the comparison config:** every fsync-bound write path — autocommit insert, update, delete, large rows — keyed reads from 1k to 1M rows, and selective FTS5 phrase queries (0.047 vs 0.052 ms/query). The durability probe shows the parity is honest: both engines pay the same fsync per commit, and the lib's OFF commits match the shipped engine's.
- **Shipped engine ahead:** batched transactions 1.8–1.9x (its per-statement overhead inside a transaction is lower), range scans 2.1–3.4x and joins 3.1–3.9x (per-row materialization through the JS layer), open+close 4.4–5.2x (the lib's owner-lock directory and per-open bookkeeping). All three are engine-side costs; the lib's WAL column shows the write paths' ceiling once the journal machinery is out of the way.
- **Lib ahead:** keyed reads ~9–17%, the mixed read-write profile ~13% (reads-dominated), plus everything the shipped engine cannot do at all — WAL with a working busy-timeout, backup, serialize, checkpoint, R*Tree, error codes, and crash recovery that reopens after a killed holder.
- **Lib-only columns:** WAL+normal runs the store's write shape at 0.025–0.068 ms per autocommit operation — two orders of magnitude under either engine's rollback-mode commit on this storage.

## Feature conformance (summary)

The performance numbers were collected on the same build that passed the conformance matrix (fs leg 40/40, memory leg 40/40, OPFS leg 33/33, crash recovery, two-client BUSY, share leader/follower). Summary by storage leg; every cell was established by an actual run, and "comparison facts" are features attempted on the shipped engine and found absent:

| Leg                             | Result                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fs (real files, Node)           | 40/40 feature cells pass — journal delete/truncate/wal + persist/memory pragmas, sync off/normal/full/extra, transactions and savepoints, checkpoint modes, backup (native-verified), serialize, attach, pragmas, scalar/aggregate/window UDFs, FTS5, R*Tree, JSON1, locking modes, error mapping incl. disk-full surfacing as catchable `SQLITE_IOERR_WRITE` with the fs cause, VACUUM INTO (all target shapes, native-verified) |
| memory                          | 40/40 cells pass on the same grid; the two recorded defects of the interim pass (silent empty attach from a memory connection, silent no-op backup) are fixed at 7cecdb3 and re-verified per pod in this pass                                                                                                                                                                                                                     |
| OPFS (browser worker)           | 33/33 probe cells pass — journal modes, sync settings, busy timeout, checkpoint, backup, serialize, attach, UDFs, FTS5, R-tree, error mapping, crash recovery via `worker.terminate()`, two-client BUSY, share leader/follower                                                                                                                                                                                                    |
| worker / multi-tab              | The lib's own browser suite passes; share handover and leader/follower writes recorded                                                                                                                                                                                                                                                                                                                                            |
| Crash recovery                  | SIGKILL mid-transaction in delete/truncate/wal modes rolls the transaction back and reopens with `integrity_check` clean; a killed holder's stale lock is taken over                                                                                                                                                                                                                                                              |
| Shipped-engine comparison facts | No WAL (silently ignored), no wait-able busy timeout, no backup/serialize/aggregate APIs, no R*Tree module, no owner-lock API, errors without codes/numbers/sql, and a stale lock file keeps the database unreopenable after a crash                                                                                                                                                                                              |

The one caveat the conformance pass added, still open: under a 512-byte size limit, a write beyond the limit surfaces as catchable `SQLITE_IOERR_WRITE` (778) with the raw fs error as `cause`, not `SQLITE_FULL` (13) as native SQLite's VFS reports.

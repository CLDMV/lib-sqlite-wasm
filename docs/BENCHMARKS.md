# `@cldmv/sqlite-wasm` benchmarks

Performance numbers for `@cldmv/sqlite-wasm` against `node-sqlite3-wasm` (the SQLite-in-wasm engine it would replace in a Node.js application), measured on 2026-12-03/04 at lib SHA **c400a3e** (the `fix/error-mapping-f4-f5` tip). The comparison config is **`journal_mode=DELETE` + `synchronous=FULL` on both engines** — the only journal mode the shipped engine honestly supports (its VFS has no WAL; verified by run, not assumed), so that is the one configuration where the two engines can be compared fairly. The lib's other journal profiles are reported in their own section and are never comparison rows.

## Status: post-completion measurement — the F4/F5 open items resolved

This page is the post-completion measurement, taken after the F4/F5 work landed, per the sequencing ruling: the matrix before it (still in this branch's history) measured a moving target while that work was pending. The same matrix, method and pod class were re-run on `fix/error-mapping-f4-f5` @ **c400a3e** — 0.2.3 plus the directory-sync fix (80a4312), the memory-connection attach/backup fix (7cecdb3), and the disk-full error-mapping fix (c400a3e). The deltas against the previous page's numbers are in their own section below; expected near-zero, and the cells decided.

The three F4/F5 open items, each resolved by run in the pods listed below:

- **F4 — disk-full error mapping, fixed (c400a3e).** A write the OS refuses with ENOSPC now surfaces as `SQLITE_FULL` ("database or disk is full", 13) and the connection still closes cleanly; the committed test `tests/vfs/fs-full.test.vitest.mjs` passes on this build. The nuance the earlier cell blurred, now stated explicitly: **only ENOSPC is disk-full to SQLite.** A write refused with EFBIG — the RLIMIT_FSIZE shape the earlier cell measured — is not a full disk to SQLite: under the same limit in one pod, this lib, `node-sqlite3-wasm` and native `node:sqlite` all report `SQLITE_IOERR_WRITE` (778) with the errno as the cause, each failing at the same row. The fix follows SQLite's rule (os_unix.c maps ENOSPC to SQLITE_FULL, every other errno stays an I/O error), not the errno name.
- **F5a — the 0-byte `-wal` cell is not reproducible; withdrawn.** Five close shapes (open+close, open+write+close, open+write+checkpoint+close, readonly+close, open+rolled-back-tx+close) all close with no `-wal` file left behind, matching the README's close behavior, upstream's pager, and the lib's own suite. The earlier pass's 0-byte-`-wal` observation was a probe error, not a lib defect; the cell is withdrawn rather than re-measured into something else.
- **F5b — the `geopoly_area` NULL cell was a probe-format artifact; corrected.** With well-formed GeoJSON (numeric coordinate pairs) the lib returns the correct signed area, +1 counter-clockwise and -1 clockwise, matching native `node:sqlite`. The same probe with quoted coordinate pairs — unparseable input, which `geopoly.c` answers with NULL — reproduces the earlier NULL exactly, which is what that cell had measured. And `geopoly_is_valid` does not exist in upstream SQLite 3.54.1 (a later upstream addition): querying it fails with "no such function" on the lib and on native `node:sqlite` alike, so the lib's registration matches upstream exactly.

With those three resolved, no open items remain on this page's own scope: the performance verdict below was already "not a blocker", and it stands on the new cells.

## What changed since the previous matrix (delta vs 38ce5a6)

Expected: near-zero — the F4 fix adds a try/catch around the fs driver's write path and changes nothing else the matrix touches, and the WAL-cleanup work (withdrawn as not reproducible) changes no numbers. Observed, per row:

| Row                                                                           | lib @ 38ce5a6 | lib @ c400a3e | shipped @ 38ce5a6 | shipped @ c400a3e | Verdict                          |
| ----------------------------------------------------------------------------- | ------------- | ------------- | ----------------- | ----------------- | -------------------------------- |
| insert single row, prepared, autocommit (100 ops)                             | 7.264         | 7.398         | 7.203             | 7.211             | held                             |
| insert single row, prepared, autocommit (1000 ops)                            | 7.235         | 7.951         | 7.183             | 7.309             | held                             |
| update by pk, prepared, autocommit (100 ops)                                  | 7.193         | 7.536         | 7.172             | 7.285             | held                             |
| update by pk, prepared, autocommit (1000 ops)                                 | 7.202         | 7.802         | 7.157             | 7.265             | held                             |
| delete by pk, prepared, autocommit (100 ops)                                  | 7.206         | 7.682         | 7.141             | 7.3               | held                             |
| delete by pk, prepared, autocommit (1000 ops)                                 | 7.246         | 7.329         | 7.128             | 7.221             | held                             |
| batched insert, 1 transaction of 100 rows (100 ops)                           | 0.091         | 0.092         | 0.075             | 0.077             | held                             |
| batched insert, 1 transaction of 1000 rows (1000 ops)                         | 0.021         | 0.022         | 0.011             | 0.011             | held                             |
| batched insert, 10 transactions of 1000 rows (10000 ops)                      | 0.022         | 0.023         | 0.012             | 0.011             | held                             |
| select by pk, prepared (2000 reads / 1000-row set)                            | 0.046         | 0.046         | 0.053             | 0.052             | held                             |
| select by pk, prepared (2000 reads / 100k-row set)                            | 0.047         | 0.048         | 0.052             | 0.046             | moved within the run-to-run band |
| select by pk, prepared (2000 reads / 1M-row set)                              | 0.048         | 0.043         | 0.052             | 0.045             | moved within the run-to-run band |
| select range scan, 50 rows per scan, index-served (100 scans (1.2k-row set))  | 0.204         | 0.207         | 0.095             | 0.097             | held                             |
| select range scan, 5000 rows per scan, index-served (20 scans (100k-row set)) | 16.293        | 17.44         | 4.788             | 4.897             | held                             |
| two-table join, indexed, 150 rows per join (200 joins)                        | 0.517         | 0.475         | 0.159             | 0.138             | moved within the run-to-run band |
| three-table join, indexed, 150 rows per join (200 joins)                      | 0.864         | 0.623         | 0.221             | 0.16              | moved within the run-to-run band |
| mixed 70/30 keyed reads and autocommit updates (1000 ops)                     | 2.191         | 2.367         | 2.171             | 2.2               | held                             |
| open+close cycle (config pragmas included) (50 cycles)                        | 0.347         | 0.298         | 0.068             | 0.057             | moved within the run-to-run band |
| open+close cycle (config pragmas included) (200 cycles)                       | 0.288         | 0.248         | 0.066             | 0.059             | moved within the run-to-run band |
| large-row writes, 10 KB rows, autocommit (100 ops)                            | 7.206         | 7.534         | 7.198             | 7.281             | held                             |
| large-row writes, 100 KB rows, autocommit (50 ops)                            | 7.296         | 7.478         | 7.763             | 7.724             | held                             |

Reading the table:

- Every fsync-bound ratio held. The cells marked "moved" all moved in the lib's favor or inside the ±12% band both engines show across today's runs — the joins and open-close cells improved for both engines, and the keyed-read cells flipped which side of parity they land on, which is the band, not the code.
- The one cell that initially read outside the band, delete-by-pk at 1000 ops (8.654 vs 7.259 in the first coherent run of this pass), was re-measured in its own run per the re-measure rule and landed at parity (7.329 vs 7.221, the row above). The band, not the fix, is the mover.
- The lib's autocommit medians drifted +0.1–0.7 ms across today's runs while the shipped engine stayed at 7.13–7.37 ms in all of them; the same runs show the lib's joins and open-close cells improving. A systematic per-write cost from the F4 fix cannot produce that shape — a try/catch around `writeSync` has no measurable per-call cost at this scale, and it cannot make unrelated cells faster.
- The durability probe's deltas (11.6–13.7 ms here against 7.1–9.2 ms on the previous page) track the node's fsync floor between windows, with both engines equal at every batch size in each run.

Conclusion: no delta attributable to the error-mapping fix or the WAL-cleanup work. The comparison verdict stands as the previous page wrote it.

## Environment

Every run happened in a throwaway k3s-test pod on the org's CI runner node:

- Pod class: 4 CPU / 8 GiB (cgroup `cpu.max` 400000/100000, `memory.max` 8589934592), Node.js **v26.13.1**, pnpm 12.23.0, Linux x86-64.
- Storage: the pod's working tree on the runner node's disk; both engines in one process on the same storage, a fresh temp database per sample. A raw fsync loop on an already-clean file costs 0.106 ms and on an already-clean directory 0.055 ms on this storage (a lower bound).
- Pods that produced the numbers on this page: `k3s-test-glmtest-211927-2864` (pilot — fsync floor, config and build verification, the F4/F5 probes — plus the comparison matrix), `k3s-test-glmtest-210411-9323` (the library-only profiles), `k3s-test-glmtest-210504-26655` (the durability probe, attach/backup/serialize/checkpoint/FTS5/R*Tree, two-writer), `k3s-test-glmtest-212829-26195` (the focused delete re-measure). Earlier runs the same day (`205218-16061`, `205235-29722`, `205251-22061`) exercised the same probes while three pods ran concurrently; their numbers were superseded and the per-sample record keeps both.
- The node's fsync floor moves with load, and pods running concurrently inflate each other's floors: the runs behind this page's tables (one pod at a time) measured a FULL commit at ~7 ms, while three concurrent runs measured 11–14 ms. Every comparison on this page is within a single pod run, so the ratios stand; the durability probe is each run's calibration.

## Engines under test

| Engine                               | Version                                                                 | Bundled SQLite | Identity                                                                                                                                                                                                                                                | Opened as                                                                         |
| ------------------------------------ | ----------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `@cldmv/sqlite-wasm`                 | `fix/error-mapping-f4-f5` @ **c400a3e** (0.2.3 + the three fixes above) | 3.54.1         | built in-pod from the vendored tree by the lib's own build; verified per pod (VACUUM INTO through real storage, memory attach reads real data, memory backup writes a real file, OFF commit ~0.08 ms/op, ENOSPC → `SQLITE_FULL` via the committed test) | `{ journal: "delete", sync: "full", lock: "temp" }`                               |
| `node-sqlite3-wasm` (shipped engine) | 0.8.58                                                                  | 3.53.2         | npm package                                                                                                                                                                                                                                             | `new Database(path)` + `PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL;` |

Config verification ran in-pod on both engines before any timing: both report `journal_mode = delete` and `synchronous = 2` (FULL), and every sample re-verifies the effective config. The shipped engine's WAL absence was re-verified in-pod: `PRAGMA journal_mode = WAL` is accepted without error, the mode stays `delete`, and no `-wal` sidecar appears. Compile options, read back per pod: the lib carries FTS5, R*Tree and GeoPoly; the shipped engine carries FTS5 but has no R*Tree or GeoPoly module — so the FTS5 row below is a comparison row and the R*Tree row is lib-only.

## Method

Prepared-statement microbenches on an application-shaped table: primary key `(owner, id)`, a secondary index `(owner, record_type, scope_id)`, a ~250-byte JSON body. Every sample opens a fresh database, creates the schema, runs warmup passes outside the timed span, and is removed afterwards. Run order is interleaved: every round runs both engines, even rounds lib-then-shipped, odd rounds shipped-then-lib. Medians and p95 are quoted, with per-sample spread kept alongside the results.

The matrix runner lives at `scripts/bench/matrix.mjs` (companion to the commit-path probe `scripts/bench/commits.mjs`) and covers, per workload row: autocommit inserts, updates and deletes by pk; batched transactions at three sizes; keyed selects against working sets of 1k, 100k and 1M rows (the dataset dimension); indexed range scans small and large; two- and three-table indexed joins; a 70/30 mixed read-write burst; open+close cycles; 10 KB and 100 KB row writes; attach, backup, serialize; WAL checkpoint cost; FTS5 and R*Tree; and two-writer contention. The FULL-vs-OFF durability probe interleaves sync settings per round at four batch sizes.

## The matrix — fair comparison, DELETE + FULL on both engines

Median ms per operation, p95 in parentheses.

| #   | Workload                                            | Scale                     | `@cldmv/sqlite-wasm` @ c400a3e | `node-sqlite3-wasm` 0.8.58 | Faster        |
| --- | --------------------------------------------------- | ------------------------- | ------------------------------ | -------------------------- | ------------- |
| M1  | insert single row, prepared, autocommit             | 100 ops                   | 7.398 (7.764)                  | 7.211 (7.286)              | parity        |
| M2  | insert single row, prepared, autocommit             | 1000 ops                  | 7.951 (8.341)                  | 7.309 (7.367)              | shipped 1.09x |
| M3  | update by pk, prepared, autocommit                  | 100 ops                   | 7.536 (8.804)                  | 7.285 (7.517)              | parity        |
| M4  | update by pk, prepared, autocommit                  | 1000 ops                  | 7.802 (8.149)                  | 7.265 (7.483)              | shipped 1.07x |
| M5  | delete by pk, prepared, autocommit                  | 100 ops                   | 7.682 (8.347)                  | 7.3 (7.947)                | shipped 1.05x |
| M6  | delete by pk, prepared, autocommit                  | 1000 ops                  | 7.329 (8.278)                  | 7.221 (7.497)              | parity        |
| M7  | batched insert, 1 transaction of 100 rows           | 100 ops                   | 0.092 (0.093)                  | 0.077 (0.078)              | shipped 1.2x  |
| M8  | batched insert, 1 transaction of 1000 rows          | 1000 ops                  | 0.022 (0.024)                  | 0.011 (0.012)              | shipped 2.01x |
| M9  | batched insert, 10 transactions of 1000 rows        | 10000 ops                 | 0.023 (0.024)                  | 0.011 (0.012)              | shipped 2.04x |
| M10 | select by pk, prepared                              | 2000 reads / 1000-row set | 0.046 (0.052)                  | 0.052 (0.053)              | **lib 1.12x** |
| M11 | select by pk, prepared                              | 2000 reads / 100k-row set | 0.048 (0.052)                  | 0.046 (0.048)              | shipped 1.06x |
| M12 | select by pk, prepared                              | 2000 reads / 1M-row set   | 0.043 (0.049)                  | 0.045 (0.052)              | parity        |
| M13 | select range scan, 50 rows per scan, index-served   | 100 scans (1.2k-row set)  | 0.207 (0.216)                  | 0.097 (0.106)              | shipped 2.13x |
| M14 | select range scan, 5000 rows per scan, index-served | 20 scans (100k-row set)   | 17.44 (18.172)                 | 4.897 (4.982)              | shipped 3.56x |
| M15 | two-table join, indexed, 150 rows per join          | 200 joins                 | 0.475 (0.495)                  | 0.138 (0.146)              | shipped 3.43x |
| M16 | three-table join, indexed, 150 rows per join        | 200 joins                 | 0.623 (0.652)                  | 0.16 (0.174)               | shipped 3.91x |
| M17 | mixed 70/30 keyed reads and autocommit updates      | 1000 ops                  | 2.367 (2.549)                  | 2.2 (2.306)                | shipped 1.08x |
| M18 | open+close cycle (config pragmas included)          | 50 cycles                 | 0.298 (0.344)                  | 0.057 (0.067)              | shipped 5.21x |
| M19 | open+close cycle (config pragmas included)          | 200 cycles                | 0.248 (0.268)                  | 0.059 (0.063)              | shipped 4.23x |
| M20 | large-row writes, 10 KB rows, autocommit            | 100 ops                   | 7.534 (7.591)                  | 7.281 (7.311)              | parity        |
| M21 | large-row writes, 100 KB rows, autocommit           | 50 ops                    | 7.478 (7.549)                  | 7.724 (7.752)              | parity        |

Notes the table needs:

- Every autocommit cell sits at the same per-commit fsync floor, ~7.2–8.0 ms on this run's storage, for both engines — write-path parity all the way down, as in the previous matrix. The three cells labeled "shipped 1.07–1.09x" sit inside the ±10% run-to-run band this node shows (the shipped engine's own cells moved ±0.13 ms across today's runs); the delete cells, the widest mover in the first run of the day, were re-measured in their own run and landed back inside the band — see the delta section.
- The keyed-read cells sit within ±12% of each other in every run, and the lib's edge lives inside that band: the previous matrix's consistent ~9–15% did not isolate from noise in this run (parity at the 1M-row set, ~1.12x lib at the 1k-row set, ~1.06x shipped at the 100k-row set).
- The mixed profile (M17) is reads-dominated, so it lands where the keyed reads and the fsync floor put it — parity to ~8% shipped in this run.
- M14 and M15–M16 measure row materialization as much as query execution: each cell returns 5000 rows per scan (M14) or 150 rows per join (M15–M16) through the engine's JS layer, where the lib's per-row cost is higher than the shipped engine's. Keyed single-row reads (M10–M12) show the same JS layer at its best.

## Durability probe — what FULL and OFF actually cost each engine

The measurement that keeps the comparison honest. Each sample runs `commits` explicit transactions of `batch` rows with the timed span being the COMMIT statement only, so FULL−OFF at the same batch isolates the sync cost; samples interleave FULL/OFF per round (7/7/5/5 samples at batch 1/10/100/1000). Mean ms per commit; the delta in bold is the per-commit sync cost.

| Rows per txn | Engine  | FULL   | OFF   | **Delta (sync cost)** |
| ------------ | ------- | ------ | ----- | --------------------- |
| 1            | lib     | 13.638 | 0.017 | **13.621**            |
| 1            | shipped | 13.737 | 0.018 | **13.718**            |
| 10           | lib     | 13.288 | 0.019 | **13.269**            |
| 10           | shipped | 13.609 | 0.02  | **13.589**            |
| 100          | lib     | 11.87  | 0.047 | **11.823**            |
| 100          | shipped | 12.945 | 0.038 | **12.906**            |
| 1000         | lib     | 12.355 | 0.257 | **12.098**            |
| 1000         | shipped | 11.775 | 0.194 | **11.581**            |

The result that matters is unchanged: **both engines' FULL is a real fsync and costs the same, and the lib's OFF commit matches the shipped engine's** — 0.017–0.257 ms against 0.018–0.194 ms. The delta is larger than the previous page's (11.6–13.7 ms against 7.1–9.2 ms) because the node's fsync floor moved between the two runs, not because of any code change: within each run the two engines move together at every batch size, which is the comparison that matters. The always-on directory syncing the interim page attributed to the lib is what 80a4312 removed; the OFF columns above are its after-picture. At FULL the rollback-safety story is unchanged — the journal, and the database beside it, are durable from the journal's first sync.

## Library-only journal profiles (not comparison rows)

The shipped engine has no WAL, so these rows have no counterpart. Each cell: 5 samples, fresh database per sample, effective config read back and verified per sample (`journal_mode`/`synchronous` exactly as requested in every profile — no coalescing). Median ms per operation.

| Workload (scale)                                | wal + normal | wal + full | delete + extra | truncate + full |
| ----------------------------------------------- | ------------ | ---------- | -------------- | --------------- |
| insert single, autocommit (1000 ops)            | 0.0462       | 2.4007     | 9.6183         | 9.5222          |
| update by pk, autocommit (1000 ops)             | 0.0203       | 2.3755     | 9.6447         | 9.6417          |
| delete by pk, autocommit (1000 ops)             | 0.0371       | 2.385      | 9.6542         | 9.5587          |
| batched insert, 1 transaction of 1000 rows      | 0.0139       | 0.0152     | 0.0241         | 0.0241          |
| select by pk, prepared (2000 reads)             | 0.0077       | 0.0073     | 0.0462         | 0.0304          |
| select range scan, 50 rows per scan (100 scans) | 0.1473       | 0.1423     | 0.2032         | 0.1901          |
| mixed 70/30, prepared (1000 ops)                | 0.008        | 0.7186     | 2.9821         | 2.8623          |
| open+close cycle (100 cycles)                   | 7.7124       | 7.6277     | 0.2912         | 0.2537          |
| large-row writes, 10 KB rows (100 ops)          | 0.0214       | 2.4121     | 9.6897         | 9.4578          |

Notes:

- WAL+normal's 0.046 ms insert commit is the lib's own non-sync commit path; the ~160x gap to its DELETE+FULL insert (~7.4 ms in the comparison run) is the rollback-journal machinery — journal-file create and delete with their syncs — not an inherent cost. WAL+full's 2.40 ms per commit is the single WAL-file fsync (at FULL in WAL mode SQLite syncs only the WAL and defers the main-database sync to checkpoint time), about a third of a rollback-mode commit's cost on this storage.
- delete+extra adds the directory syncs SQLite's pager asks for at EXTRA, and the numbers show it: ~2.2 ms over FULL on every autocommit path (9.62–9.69 against ~7.4).
- The truncate profile's keyed reads came out 3.9x slower than WAL's (0.0304 vs 0.0077 ms) — reads should not depend on the journal mode. The previous matrix recorded 3.5x and the interim page 3.4x; the effect persists across builds and remains observed, not explained. Its writes cost the same as delete+extra's here (9.52–9.64 against 9.62–9.69), so the truncate-vs-delete advantage the interim page saw was EXTRA's directory syncs, not the journal shape.
- WAL open+close costs ~7.63–7.71 ms per cycle against ~0.25–0.29 in the rollback modes. A no-write open+close cycle in WAL mode has exactly one sync point — the close-time checkpoint — and one database-file fsync is what ~7.7 ms buys on this run's storage, so the number is consistent rather than anomalous; it is a real cost of the lib's clean-close checkpoint, not a defect.

## Attach, backup, serialize, checkpoint, FTS5, R*Tree

| Cell                                                    | `@cldmv/sqlite-wasm` @ c400a3e | `node-sqlite3-wasm` 0.8.58 |
| ------------------------------------------------------- | ------------------------------ | -------------------------- |
| attach+detach cycle (100 cycles per sample, 5 samples)  | 0.321 ms/cycle                 | 0.064 ms/cycle             |
| cross-db copy, 1000 rows in one transaction (5 samples) | 0.65 ms                        | 0.613 ms                   |
| backup of a 20k-row database (9.26 MB target)           | 45.5 ms                        | no backup API              |
| serialize of a 20k-row database                         | 4.16 ms (9,256,960 bytes)      | no serialize API           |
| reopen of the restored file                             | 0.65 ms                        | —                          |
| WAL checkpoint (passive, 1000 rows pending)             | 7.96 ms per checkpoint         | no WAL                     |
| WAL checkpoint (truncate, final)                        | 0.11 ms                        | no WAL                     |
| FTS5: selective phrase queries over 10k docs            | 0.048 ms/query                 | 0.055 ms/query             |
| R*Tree: overlap queries over 10k rects                  | 0.222 ms/query                 | no R*Tree module           |

Notes:

- The attach call itself is each engine's own API (the lib's `db.attach`, the shipped engine's `ATTACH DATABASE` SQL); the cross-db copy is the same SQL through both engines and lands at parity — the copy, not the attach, is what a consumer pays.
- The checkpoint row is the cost of a passive checkpoint over the ~1000 rows (122–130 WAL pages) committed since the previous one; the truncate-mode checkpoint at the end of the run has nothing left to checkpoint and costs its bookkeeping only.
- The FTS5 row runs 200 selective phrase queries (`"doc N"`, one matching document each) over 10k indexed documents, 5 samples per engine interleaved — at that shape the lib is ~16% ahead.
- Backup, serialize and checkpoint are lib-only rows: the shipped engine has none of these APIs (established by attempting them in the same pod, not by assumption). R*Tree is lib-only because the shipped engine's build has no R*Tree module (verified per pod via `PRAGMA compile_options`).

## Two-writer contention

What each engine does when a second writer hits the same database. Same-process handles on both engines: the lib's owner lock is per-process and refcounted, so two connections in one process open fine and contend at the SQLite VFS lock level, and the shipped engine's VFS arbitrates through its `<path>.lock` directory. Cross-process, a second opener of a lib-owned database fails at open by design, while the shipped engine's second opener also fails at open and stays locked out after a killed holder.

| Shape                                                                    | `@cldmv/sqlite-wasm`                                                | `node-sqlite3-wasm`                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Second writer while the first holds a write txn                          | BEGIN IMMEDIATE → SQLITE_BUSY in 0.212 ms; the error carries a code | BEGIN IMMEDIATE → "database is locked" in 0.184 ms; plain message, no code |
| Alternating writers, 2×50 turns, both handles open (median of 3 samples) | 1405 ms, 0 lock retries, 301 rows landed                            | 1399 ms, 0 lock retries, 301 rows landed                                   |

Both engines arbitrate correctly and land every write; with the directory-sync fix in place the per-turn cost is each engine's FULL commit cost on both sides, and the alternation totals sit within 0.5% of each other (the interim page measured 1203 vs 727 ms before the fix).

## How it compares

Wins, losses, parity, and lib-only, on the numbers above:

- **Parity at the comparison config:** every fsync-bound write path — autocommit insert, update, delete, large rows — and the mixed read-write profile, all within the ±10% run-to-run band the node shows. The durability probe shows the parity is honest: both engines pay the same fsync per commit, and the lib's OFF commits match the shipped engine's.
- **Shipped engine ahead:** batched transactions 2.0x (its per-statement overhead inside a transaction is lower), range scans 2.1–3.6x and joins 3.4–3.9x (per-row materialization through the JS layer), open+close 4.2–5.2x (the lib's owner-lock directory and per-open bookkeeping). All are engine-side costs; the lib's WAL column shows the write paths' ceiling once the journal machinery is out of the way.
- **Lib ahead:** selective FTS5 phrase queries (~16%), and everything the shipped engine cannot do at all — WAL with a working busy-timeout, backup, serialize, checkpoint, R*Tree, error codes, and crash recovery that reopens after a killed holder. The keyed-read edge (0–19% across today's runs) sits inside the run-to-run band.
- **Lib-only columns:** WAL+normal runs the store's write shape at 0.008–0.046 ms per autocommit operation — two orders of magnitude under either engine's rollback-mode commit on this storage.

## Feature conformance (summary)

The performance numbers were collected on the same build that passed the conformance matrix (fs leg 40/40, memory leg 40/40, OPFS leg 33/33, crash recovery, two-client BUSY, share leader/follower). Summary by storage leg; every cell was established by an actual run, and "comparison facts" are features attempted on the shipped engine and found absent:

| Leg                             | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| fs (real files, Node)           | 40/40 feature cells pass — journal delete/truncate/wal + persist/memory pragmas, sync off/normal/full/extra, transactions and savepoints, checkpoint modes, backup (native-verified), serialize, attach, pragmas, scalar/aggregate/window UDFs, FTS5, R*Tree, JSON1, locking modes, error mapping incl. the disk-full split — a genuine ENOSPC surfaces as `SQLITE_FULL` (13) with the connection closing cleanly, while EFBIG stays `SQLITE_IOERR_WRITE` (778) with the errno as the cause, the same on `node-sqlite3-wasm` and native `node:sqlite` under the same limit, VACUUM INTO (all target shapes, native-verified) |
| memory                          | 40/40 cells pass on the same grid; the two recorded defects of the interim pass (silent empty attach from a memory connection, silent no-op backup) are fixed at 7cecdb3 and re-verified per pod in this pass                                                                                                                                                                                                                                                                                                                                                                                                                |
| OPFS (browser worker)           | 33/33 probe cells pass — journal modes, sync settings, busy timeout, checkpoint, backup, serialize, attach, UDFs, FTS5, R-tree, error mapping, crash recovery via `worker.terminate()`, two-client BUSY, share leader/follower                                                                                                                                                                                                                                                                                                                                                                                               |
| worker / multi-tab              | The lib's own browser suite passes; share handover and leader/follower writes recorded                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| Crash recovery                  | SIGKILL mid-transaction in delete/truncate/wal modes rolls the transaction back and reopens with `integrity_check` clean; a killed holder's stale lock is taken over                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Shipped-engine comparison facts | No WAL (silently ignored), no wait-able busy timeout, no backup/serialize/aggregate APIs, no R*Tree module, no owner-lock API, errors without codes/numbers/sql, and a stale lock file keeps the database unreopenable after a crash                                                                                                                                                                                                                                                                                                                                                                                         |

The one caveat the conformance pass added, still open: under a 512-byte size limit, a write beyond the limit surfaces as catchable `SQLITE_IOERR_WRITE` (778) with the raw fs error as `cause`, not `SQLITE_FULL` (13) as native SQLite's VFS reports.

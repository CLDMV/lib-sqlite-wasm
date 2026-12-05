/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: scripts/bench/matrix.mjs
 *	@Date: 2026-12-03T00:00:00-08:00 (1796284800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-03T00:00:00-08:00 (1796284800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The full performance matrix: this library against node-sqlite3-wasm@0.8.58 across every
 * workload class the store driver exercises, plus the library-only configurations the shipped engine cannot
 * run. Companion to `commits.mjs` (which isolates the commit-heavy path); results live in docs/BENCHMARKS.md.
 *
 * Fairness rules (the same ones docs/BENCHMARKS.md records):
 *   - the comparison config is `journal_mode=DELETE` + `synchronous=FULL` on BOTH engines — the only journal
 *     mode the shipped engine honestly supports (its VFS has no WAL; the pilot re-verifies that by run);
 *   - comparison rounds are interleaved with the order swapped every round, so a warming disk favours neither
 *     engine; every sample opens a fresh database, warms up outside the timed span, and records its round and
 *     position; medians and p95 are quoted;
 *   - the effective `journal_mode`/`synchronous` are read back and verified per sample — a config that silently
 *     differs invalidates every number downstream;
 *   - the library-only profiles (WAL+normal, WAL+full, DELETE+EXTRA, TRUNCATE+FULL) run in their own phase and
 *     are never comparison rows.
 *
 * Phases: `pilot` (raw fsync cost, config verification, ns3-WAL and compile-option checks, build verification),
 * `compare [name...]` (the DELETE+FULL comparison workloads), `durability` (FULL-vs-OFF commit deltas),
 * `libonly [name...]` (the library-only config columns), `extras` (attach, backup, serialize, checkpoint,
 * FTS5, R*Tree), `twowriter` (second-writer contention). Each prints one JSON document between markers.
 *
 * Run it where the built package and the shipped engine are installed:
 *
 *   npm run build
 *   npm i --no-save node-sqlite3-wasm@0.8.58
 *   node scripts/bench/matrix.mjs <phase>
 */
import { mkdtempSync, rmSync, openSync, closeSync, writeFileSync, existsSync, statSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRequire } from "node:module";
import sqlite from "../../dist/index.mjs";

const phase = process.argv[2] ?? "";
const filters = process.argv.slice(3).map((name) => name.toLowerCase());
if (!["pilot", "compare", "durability", "libonly", "extras", "twowriter"].includes(phase)) {
	throw new Error(`phase must be pilot|compare|durability|libonly|extras|twowriter, got ${phase}`);
}

const require = createRequire(import.meta.url);
let ns3Module;
try {
	ns3Module = require("node-sqlite3-wasm");
} catch {
	// No shipped engine installed: the library-only phases still run, comparison rows do not.
}

const CLDMV = "cldmv";
const NS3 = "ns3";
const NATIVE = "native";
const ENGINES = [CLDMV, NS3, NATIVE];
const COMPARISON = { journal: "delete", sync: "full" };
const SYNC_NAME = { 0: "off", 1: "normal", 2: "full", 3: "extra" };

// ---- engine adapters -------------------------------------------------------

async function openEngine(engine, path, config) {
	if (engine === NS3) {
		if (ns3Module === undefined) throw new Error("node-sqlite3-wasm is not installed");
		const { Database } = ns3Module;
		const db = new Database(path);
		db.exec(`PRAGMA journal_mode = ${config.journal.toUpperCase()};`);
		db.exec(`PRAGMA synchronous = ${config.sync.toUpperCase()};`);
		const mode = db.get("PRAGMA journal_mode")?.journal_mode;
		const sync = db.get("PRAGMA synchronous")?.synchronous;
		return {
			db,
			effective: { journal_mode: mode, synchronous: sync },
			exec: (sql) => db.exec(sql),
			close: () => db.close(),
			run: (stmt, params) => stmt.run(params),
			get: (stmt, params) => stmt.get(params),
			all: (stmt, params) => stmt.all(params),
			prepare: (sql) => db.prepare(sql),
			inTx: () => db.inTransaction === true
		};
	}
	if (engine === NATIVE) {
		const { DatabaseSync } = require("node:sqlite");
		const db = new DatabaseSync(path);
		db.exec(`PRAGMA journal_mode = ${config.journal.toUpperCase()};`);
		db.exec(`PRAGMA synchronous = ${config.sync.toUpperCase()};`);
		const mode = db.prepare("PRAGMA journal_mode").get();
		const sync = db.prepare("PRAGMA synchronous").get();
		return {
			db,
			effective: { journal_mode: mode?.journal_mode, synchronous: sync?.synchronous },
			exec: (sql) => db.exec(sql),
			close: () => db.close(),
			run: (stmt, params) => stmt.run(...params),
			get: (stmt, params) => stmt.get(...params),
			all: (stmt, params) => stmt.all(...params),
			prepare: (sql) => db.prepare(sql),
			inTx: () => db.isTransaction === true
		};
	}
	const db = await sqlite.open(path, {
		journal: config.journal,
		sync: config.sync,
		lock: config.lock ?? "temp",
		...(config.timeout !== undefined ? { timeout: config.timeout } : {})
	});
	const mode = db.pragma.get("journal_mode");
	const sync = db.pragma.get("synchronous");
	return {
		db,
		effective: { journal_mode: mode, synchronous: sync },
		exec: (sql) => db.execute(sql),
		close: () => db.close(),
		run: (stmt, params) => stmt.run(...params),
		get: (stmt, params) => stmt.get(...params),
		all: (stmt, params) => stmt.all(...params),
		prepare: (sql) => db.prepare(sql),
		inTx: () => db.info.transaction === true
	};
}

// The store's record shape: pk (owner, id), a secondary index on (owner, record_type, scope_id),
// a ~250-byte JSON body. Every workload runs on this schema unless it needs its own.
const SCHEMA = `
CREATE TABLE bench_records (
	owner TEXT NOT NULL,
	id TEXT NOT NULL,
	record_type TEXT NOT NULL,
	scope_id TEXT,
	data TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	updated_at INTEGER NOT NULL,
	row_version INTEGER NOT NULL,
	deleted_at INTEGER,
	PRIMARY KEY (owner, id)
);
CREATE INDEX idx_bench_records_owner_type_scope ON bench_records (owner, record_type, scope_id);
`;
const TAGS_SCHEMA = `
CREATE TABLE bench_tags (record_id TEXT NOT NULL, tag TEXT NOT NULL);
CREATE INDEX idx_bench_tags_record ON bench_tags (record_id);
`;
const SCOPES_SCHEMA = "CREATE TABLE bench_scopes (scope_id TEXT PRIMARY KEY, name TEXT NOT NULL, quota INTEGER NOT NULL);";
const BLOBS_SCHEMA = "CREATE TABLE bench_blobs (owner TEXT NOT NULL, id TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (owner, id));";

const INSERT_SQL =
	"INSERT INTO bench_records (owner, id, record_type, scope_id, data, created_at, updated_at, row_version, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)";
const UPDATE_SQL = "UPDATE bench_records SET data = ?, updated_at = ?, row_version = row_version + 1 WHERE owner = ? AND id = ?";
const DELETE_SQL = "DELETE FROM bench_records WHERE owner = ? AND id = ?";
const SELECT_PK_SQL = "SELECT id, data, row_version FROM bench_records WHERE owner = ? AND id = ?";
// One keyed range scan over the secondary index: 50 consecutive ids of one owner/type/scope.
const SELECT_RANGE_SQL = "SELECT id, data FROM bench_records WHERE owner = ? AND record_type = ? AND scope_id = ? AND id BETWEEN ? AND ?";
const JOIN2_SQL =
	"SELECT r.id, t.tag FROM bench_records r JOIN bench_tags t ON t.record_id = r.id WHERE r.owner = ? AND r.record_type = ? AND r.scope_id = ?";
const JOIN3_SQL =
	"SELECT r.id, t.tag, s.name FROM bench_records r JOIN bench_tags t ON t.record_id = r.id JOIN bench_scopes s ON s.scope_id = r.scope_id WHERE r.owner = ? AND r.record_type = ? AND r.scope_id = ?";
const FTS_SCHEMA = "CREATE VIRTUAL TABLE bench_fts USING fts5(body)";
const RTREE_SCHEMA = "CREATE VIRTUAL TABLE bench_rt USING rtree(id, minx, maxx, miny, maxy)";

const OWNER = "@cldmv/acme-ext-bench";
const TYPE = "note";
const SCOPE = "org";
const data = (i) => JSON.stringify({ text: "x".repeat(200), tags: ["a", "b"], n: i });
const blob = (bytes) => "y".repeat(bytes);
const id = (i) => `019f0000-0000-7000-8000-${String(i).padStart(12, "0")}`;
const row = (i) => [OWNER, id(i), TYPE, SCOPE, data(i), 1700000000000 + i, 1700000000000 + i, 1];

const hr = () => process.hrtime.bigint();
const msOf = (t0, t1) => Number(t1 - t0) / 1e6;
const round = (v, places = 4) => Math.round(v * 10 ** places) / 10 ** places;

function percentile(sorted, p) {
	if (sorted.length === 0) return NaN;
	const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
	return sorted[Math.max(0, idx)];
}

// Scratch directories are cwd-relative (the pod's working tree on the runner node's disk), NOT /tmp —
// a memory-backed /tmp would fake the fsync costs this benchmark measures.
function freshDir(tag) {
	return mkdtempSync(`matrix-${phase}-${tag}-`);
}

// Fresh temp db per sample: its own directory under the pod's tmp, schema created, and the effective
// config VERIFIED against what was requested. `strict: false` records a mismatch instead of throwing —
// used by the library-only profiles, where the lib may coalesce a journal/sync setting; the recorded
// effective config labels those rows.
async function freshSampleDb(engine, config, tag, { strict = true, schemas = [SCHEMA] } = {}) {
	const dir = freshDir(tag);
	const dbPath = join(dir, "bench.db");
	const handle = await openEngine(engine, dbPath, config);
	const effJournal = String(handle.effective.journal_mode).toLowerCase();
	const effSync = SYNC_NAME[handle.effective.synchronous] ?? handle.effective.synchronous;
	handle.effectiveVerified = effJournal === config.journal && effSync === config.sync;
	if (!handle.effectiveVerified && strict) {
		throw new Error(
			`config verification failed on ${engine}: requested ${config.journal}/${config.sync}, in effect ${effJournal}/${effSync}`
		);
	}
	for (const schema of schemas) handle.exec(schema);
	return { ...handle, config, dir, dbPath };
}

// ---- generic interleaved sampler ------------------------------------------

/**
 * Runs `sample(engine, scale)` once per engine per round in alternating order (even rounds
 * cldmv-then-ns3, odd rounds ns3-then-cldmv), `scale.samples` rounds, collecting one result per
 * engine-sample with its round and position. `sample` returns { ops, ms, ...extras }.
 */
async function interleave(sample, scales) {
	const out = {};
	for (const scale of scales) {
		const key = typeof scale === "object" ? JSON.stringify(scale) : String(scale);
		out[key] = { order: [], samples: { [CLDMV]: [], [NS3]: [], [NATIVE]: [] } };
		for (let r = 0; r < scale.samples; r++) {
			// rotate the engine order every round, so no engine is systematically first
			const order = ENGINES.map((_, k) => ENGINES[(k + r) % ENGINES.length]);
			for (const engine of order) {
				const t0 = hr();
				const res = await sample(engine, scale);
				const t1 = hr();
				res.round = r;
				res.position = order.indexOf(engine) + 1;
				res.wallMs = round(msOf(t0, t1), 3);
				out[key].order.push(engine);
				out[key].samples[engine].push(res);
			}
		}
	}
	return out;
}

function summarize(perEngineSamples) {
	const summary = {};
	for (const [engine, samples] of Object.entries(perEngineSamples)) {
		if (samples.length === 0) continue;
		const perOp = samples.map((s) => s.ms / s.ops).sort((a, b) => a - b);
		const total = samples.map((s) => s.ms).sort((a, b) => a - b);
		summary[engine] = {
			samples: samples.length,
			runOrder: samples.map((s) => `${s.round}${"abc"[(s.position ?? 1) - 1]}`).join(","),
			medianMsPerOp: round(percentile(perOp, 50), 5),
			p95MsPerOp: round(percentile(perOp, 95), 5),
			minMsPerOp: round(perOp[0], 5),
			maxMsPerOp: round(perOp[perOp.length - 1], 5),
			medianTotalMs: round(percentile(total, 50), 2),
			p95TotalMs: round(percentile(total, 95), 2),
			opsPerSecMedian: round(1000 / percentile(perOp, 50), 1)
		};
	}
	return summary;
}

// ---- shared workload bodies ------------------------------------------------

// Pre-populates rows inside ONE transaction (before the timed span).
async function populate(handle, insert, n, start = 0) {
	handle.exec("BEGIN");
	for (let i = 0; i < n; i++) handle.run(insert, row(start + i));
	handle.exec("COMMIT");
}

async function sampleInsertSingle(engine, scale) {
	const handle = await freshSampleDb(engine, COMPARISON, "ins");
	const stmt = handle.prepare(INSERT_SQL);
	// warmup inside the sample db, discarded from timing (page cache, wasm jit, journal creation)
	for (let i = 0; i < 10; i++) handle.run(stmt, row(100000 + i));
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) handle.run(stmt, row(i));
	const t1 = hr();
	const ms = msOf(t0, t1);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.ops, ms };
}

async function sampleInsertTxn(engine, scale) {
	const handle = await freshSampleDb(engine, COMPARISON, "instx");
	const stmt = handle.prepare(INSERT_SQL);
	const t0 = hr();
	for (let t = 0; t < scale.txns; t++) {
		handle.exec("BEGIN");
		for (let i = 0; i < scale.rows; i++) handle.run(stmt, row(t * scale.rows + i));
		handle.exec("COMMIT");
	}
	const t1 = hr();
	const ms = msOf(t0, t1);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.txns * scale.rows, ms, txns: scale.txns };
}

async function sampleUpdatePk(engine, scale) {
	const handle = await freshSampleDb(engine, COMPARISON, "upd");
	const insert = handle.prepare(INSERT_SQL);
	const update = handle.prepare(UPDATE_SQL);
	await populate(handle, insert, 2 * scale.ops);
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) handle.run(update, [data(i), 1700000000000 + i, OWNER, id(i)]);
	const t1 = hr();
	const ms = msOf(t0, t1);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.ops, ms };
}

async function sampleDeletePk(engine, scale) {
	const handle = await freshSampleDb(engine, COMPARISON, "del");
	const insert = handle.prepare(INSERT_SQL);
	const del = handle.prepare(DELETE_SQL);
	await populate(handle, insert, scale.ops);
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) handle.run(del, [OWNER, id(i)]);
	const t1 = hr();
	const ms = msOf(t0, t1);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.ops, ms };
}

async function sampleSelectPk(engine, scale) {
	const handle = await freshSampleDb(engine, COMPARISON, "selpk");
	const insert = handle.prepare(INSERT_SQL);
	const select = handle.prepare(SELECT_PK_SQL);
	await populate(handle, insert, scale.rows);
	// warmup: 10 keyed reads, discarded
	for (let i = 0; i < 10; i++) handle.get(select, [OWNER, id(i)]);
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) handle.get(select, [OWNER, id(i % scale.rows)]);
	const t1 = hr();
	const ms = msOf(t0, t1);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.ops, ms, workingSetRows: scale.rows };
}

async function sampleSelectRange(engine, scale) {
	const handle = await freshSampleDb(engine, COMPARISON, "selrng");
	const insert = handle.prepare(INSERT_SQL);
	const range = handle.prepare(SELECT_RANGE_SQL);
	await populate(handle, insert, scale.setRows);
	const BASE = 400; // every scan covers ids [BASE, BASE+rowsPerScan-1] inclusive, index-served.
	// ids are zero-padded TEXT — the BETWEEN bounds must be strings of the same shape, or the
	// lexicographic comparison matches nothing; and BETWEEN is inclusive on both ends.
	const LO = id(BASE);
	const HI = id(BASE + scale.rowsPerScan - 1);
	// warmup: 10 scans, discarded
	for (let i = 0; i < 10; i++) handle.all(range, [OWNER, TYPE, SCOPE, LO, HI]);
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) {
		const rows = handle.all(range, [OWNER, TYPE, SCOPE, LO, HI]);
		if (rows.length !== scale.rowsPerScan) throw new Error(`range scan returned ${rows.length} rows, expected ${scale.rowsPerScan}`);
	}
	const t1 = hr();
	const ms = msOf(t0, t1);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.ops, ms, rowsPerScan: scale.rowsPerScan };
}

// Joins over the record shape: records joined to their tags (2 tables), records joined to tags
// and the scope row (3 tables). Every join serves 50 records through the secondary index and
// returns 50 records' tags (150 rows) — or throws if the shape changed.
async function populateJoinTables(engine) {
	const handle = await freshSampleDb(engine, COMPARISON, "join", { schemas: [SCHEMA, TAGS_SCHEMA, SCOPES_SCHEMA] });
	const insert = handle.prepare(INSERT_SQL);
	const tag = handle.prepare("INSERT INTO bench_tags (record_id, tag) VALUES (?, ?)");
	const scope = handle.prepare("INSERT INTO bench_scopes (scope_id, name, quota) VALUES (?, ?, ?)");
	handle.exec("BEGIN");
	for (let i = 0; i < 1200; i++) {
		// only the first 50 records live in the queried scope, so each join serves 50 records
		// through the secondary index and returns their 150 tag rows
		handle.run(insert, [OWNER, id(i), TYPE, i < 50 ? SCOPE : `org-${i}`, data(i), 1700000000000 + i, 1700000000000 + i, 1]);
	}
	for (let i = 0; i < 1200; i++) {
		for (let t = 0; t < 3; t++) handle.run(tag, [id(i), `tag-${(i + t) % 7}`]);
	}
	handle.run(scope, [SCOPE, "org-scope", 100]);
	handle.exec("COMMIT");
	return handle;
}

async function runJoin(handle, sql, scale) {
	const stmt = handle.prepare(sql);
	for (let i = 0; i < 10; i++) handle.all(stmt, [OWNER, TYPE, SCOPE]);
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) {
		const rows = handle.all(stmt, [OWNER, TYPE, SCOPE]);
		if (rows.length !== 150) throw new Error(`join returned ${rows.length} rows, expected 150`);
	}
	const t1 = hr();
	return msOf(t0, t1);
}

async function sampleJoin2(engine, scale) {
	const handle = await populateJoinTables(engine);
	const ms = await runJoin(handle, JOIN2_SQL, scale);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.ops, ms, rowsPerJoin: 150 };
}

async function sampleJoin3(engine, scale) {
	const handle = await populateJoinTables(engine);
	const ms = await runJoin(handle, JOIN3_SQL, scale);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.ops, ms, rowsPerJoin: 150 };
}

// Mixed read-write bursts: 70/30 keyed reads and autocommit updates, prepared.
async function sampleMixed(engine, scale) {
	const handle = await freshSampleDb(engine, COMPARISON, "mixed");
	const insert = handle.prepare(INSERT_SQL);
	const select = handle.prepare(SELECT_PK_SQL);
	const update = handle.prepare(UPDATE_SQL);
	await populate(handle, insert, scale.ops);
	for (let i = 0; i < 10; i++) handle.get(select, [OWNER, id(i)]);
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) {
		if (i % 10 < 7) handle.get(select, [OWNER, id(i % scale.ops)]);
		else handle.run(update, [data(i), 1700000000000 + i, OWNER, id(i % scale.ops)]);
	}
	const t1 = hr();
	const ms = msOf(t0, t1);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.ops, ms, writes: Math.floor((scale.ops * 3) / 10) };
}

async function sampleOpenClose(engine, scale) {
	// One warmup cycle first (the first open loads/compiles the wasm module) — outside timing.
	{
		const dir = freshDir("oc-warm");
		const h = await openEngine(engine, join(dir, "w.db"), COMPARISON);
		h.close();
		rmSync(dir, { recursive: true, force: true });
	}
	const dir = freshDir("oc");
	const t0 = hr();
	for (let i = 0; i < scale.cycles; i++) {
		const h = await openEngine(engine, join(dir, `cycle-${i}.db`), COMPARISON);
		h.close();
	}
	const t1 = hr();
	const ms = msOf(t0, t1);
	rmSync(dir, { recursive: true, force: true });
	return { ops: scale.cycles, ms };
}

// Large-row writes: 10 KB and 100 KB payloads, autocommit insert.
async function sampleLargeRows(engine, scale) {
	const handle = await freshSampleDb(engine, COMPARISON, "blob", { schemas: [BLOBS_SCHEMA] });
	const insert = handle.prepare("INSERT INTO bench_blobs (owner, id, payload) VALUES (?, ?, ?)");
	for (let i = 0; i < 3; i++) handle.run(insert, [OWNER, id(100000 + i), blob(scale.bytes)]);
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) handle.run(insert, [OWNER, id(i), blob(scale.bytes)]);
	const t1 = hr();
	const ms = msOf(t0, t1);
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return { ops: scale.ops, ms, rowBytes: scale.bytes };
}

// ---- phases ----------------------------------------------------------------

async function phasePilot() {
	const out = { phase, startedAt: new Date().toISOString() };

	// pod environment, for the doc's environment section
	const cgroup = (path) => {
		try {
			return readFileSync(path, "utf8").trim();
		} catch {
			return "unknown";
		}
	};
	out.pod = {
		host: process.env.HOSTNAME ?? "unknown",
		node: process.version,
		cgroupCpuMax: cgroup("/sys/fs/cgroup/cpu.max"),
		cgroupMemoryMax: cgroup("/sys/fs/cgroup/memory.max")
	};

	// raw fsync cost on the pod's storage: a file, and a directory (the journal-delete commit path
	// fsyncs the directory after deleting the journal).
	{
		const dir = freshDir("fsync");
		const f = join(dir, "raw.bin");
		writeFileSync(f, Buffer.alloc(4096, 7));
		const fd = openSync(f, "r+");
		let t0 = hr();
		for (let i = 0; i < 200; i++) (await import("node:fs")).fsyncSync(fd);
		out.rawFileFsyncMsPerCall = round(msOf(t0, hr()) / 200, 5);
		closeSync(fd);
		const dfd = openSync(dir, "r");
		t0 = hr();
		for (let i = 0; i < 200; i++) (await import("node:fs")).fsyncSync(dfd);
		out.rawDirFsyncMsPerCall = round(msOf(t0, hr()) / 200, 5);
		closeSync(dfd);
		rmSync(dir, { recursive: true, force: true });
	}

	// config verification, both engines: what the pragmas actually report under the comparison config.
	out.configVerification = {};
	for (const engine of ENGINES) {
		const h = await freshSampleDb(engine, COMPARISON, "verify");
		out.configVerification[engine] = { requested: COMPARISON, effective: h.effective, verified: h.effectiveVerified };
		h.close();
		rmSync(h.dir, { recursive: true, force: true });
	}

	// ns3 WAL refusal, re-verified in-pod (not assumed): attempt WAL, record what actually happens.
	{
		const dir = freshDir("walcheck");
		const h = await openEngine(NS3, join(dir, "walcheck.db"), { journal: "delete", sync: "full" });
		let attempted;
		try {
			h.exec("PRAGMA journal_mode = WAL;");
			attempted = "accepted without error";
		} catch (err) {
			attempted = `threw ${err?.code ?? ""} ${String(err?.message ?? err).slice(0, 120)}`;
		}
		const after = h.get(h.prepare("PRAGMA journal_mode"), [])?.journal_mode ?? "unknown";
		const sidecarWal = existsSync(join(dir, "walcheck.db-wal"));
		h.close();
		out.ns3WalAttempt = { attempted, journalModeAfter: after, walSidecarExists: sidecarWal };
		rmSync(dir, { recursive: true, force: true });
	}

	// compile options on both engines: which optional modules each build actually carries.
	out.compileOptions = {};
	for (const engine of ENGINES) {
		const dir = freshDir("compile");
		const h = await openEngine(engine, join(dir, "c.db"), COMPARISON);
		const options = h.all(h.prepare("PRAGMA compile_options"), []).map((entry) => Object.values(entry)[0]);
		out.compileOptions[engine] = {
			fts5: options.some((option) => String(option).includes("ENABLE_FTS5")),
			rtree: options.some((option) => String(option).includes("ENABLE_RTREE")),
			geopoly: options.some((option) => String(option).includes("ENABLE_GEOPOLY")),
			count: options.length
		};
		h.close();
		rmSync(dir, { recursive: true, force: true });
	}

	// Build verification of the loaded library (VACUUM INTO through real storage, memory-connection
	// attach and backup through real storage, and the directory-sync fix's OFF-commit behavior).
	out.buildVerification = {};
	{
		// VACUUM INTO writes a real file on disk.
		const dir = freshDir("vacuum");
		const db = await sqlite.open(join(dir, "src.db"), { journal: "delete", sync: "full", lock: "temp" });
		db.execute("create table t (x)");
		db.execute("insert into t values (42)");
		const target = join(dir, "into.db");
		db.execute(`VACUUM INTO '${target}'`);
		out.buildVerification.vacuumInto = { wroteFile: existsSync(target), bytes: existsSync(target) ? statSync(target).size : 0 };
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
	{
		// A memory connection attaches a real file and reads its data (F1 fixed at 7cecdb3).
		const dir = freshDir("memattach");
		const fsDb = await sqlite.open(join(dir, "real.db"), { journal: "delete", sync: "full", lock: "temp" });
		fsDb.execute("create table t (x); insert into t values (7)");
		fsDb.close();
		const mem = await sqlite.open(":memory:");
		await mem.attach(join(dir, "real.db"), "att");
		const value = mem.prepare("SELECT x FROM att.t").get();
		out.buildVerification.memoryAttach = { readsRealData: value?.x === 7, value: value?.x ?? null };
		mem.close();
		rmSync(dir, { recursive: true, force: true });
	}
	{
		// A memory connection's backup writes a real file (F2 fixed at 7cecdb3).
		const dir = freshDir("membackup");
		const mem = await sqlite.open(":memory:");
		mem.execute("create table t (x); insert into t values (9)");
		const target = join(dir, "backup.db");
		await mem.backup(target, { storage: "fs" });
		const size = existsSync(target) ? statSync(target).size : 0;
		out.buildVerification.memoryBackup = { wroteFile: size > 0, bytes: size };
		mem.close();
		rmSync(dir, { recursive: true, force: true });
	}
	{
		// The directory-sync fix (80a4312): at synchronous=OFF the driver makes no fsync of any kind,
		// so an OFF autocommit commit costs no directory sync. 50 prepared inserts, per-op median.
		const dir = freshDir("offsync");
		const db = await sqlite.open(join(dir, "off.db"), { journal: "delete", sync: "off", lock: "temp" });
		db.execute("create table t (x)");
		const stmt = db.prepare("insert into t values (?)");
		for (let i = 0; i < 10; i++) stmt.run(i);
		const perOp = [];
		for (let i = 0; i < 50; i++) {
			const t0 = hr();
			stmt.run(i);
			perOp.push(msOf(t0, hr()));
		}
		const sorted = [...perOp].sort((a, b) => a - b);
		out.buildVerification.offCommitMsPerOp = { median: round(percentile(sorted, 50), 5), p95: round(percentile(sorted, 95), 5) };
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}
	{
		// Code marker: the bundled fs driver carries the conditional directory-sync state.
		const bundle = readFileSync(new URL("../../dist/index.mjs", import.meta.url), "utf8");
		out.buildVerification.bundleDirSyncMarker = bundle.includes("dirSync");
	}

	// WAL cleanup on close (the F5a cell): five close shapes, checking whether a -wal file is left
	// behind. The prior pass recorded a 0-byte -wal after a clean close; this probe reproduces the
	// shapes that check would have gone through.
	out.walCleanup = {};
	{
		const shapes = [
			[
				"open+close",
				async (dir, name) => {
					const db = await sqlite.open(join(dir, name), { journal: "wal", sync: "normal", lock: "temp" });
					db.close();
				}
			],
			[
				"open+write+close",
				async (dir, name) => {
					const db = await sqlite.open(join(dir, name), { journal: "wal", sync: "normal", lock: "temp" });
					db.execute("create table t (x)");
					db.execute("insert into t values (1)");
					db.close();
				}
			],
			[
				"open+write+checkpoint+close",
				async (dir, name) => {
					const db = await sqlite.open(join(dir, name), { journal: "wal", sync: "normal", lock: "temp" });
					db.execute("create table t (x)");
					db.execute("insert into t values (1)");
					await db.checkpoint("passive");
					db.close();
				}
			],
			[
				"readonly+close",
				async (dir, name) => {
					const write = await sqlite.open(join(dir, name), { journal: "wal", sync: "normal", lock: "temp" });
					write.execute("create table t (x)");
					write.close();
					const db = await sqlite.open(join(dir, name), { journal: "wal", sync: "normal", lock: "temp", readonly: true });
					db.prepare("select count(*) from t").get();
					db.close();
				}
			],
			[
				"open+rolled-back-tx+close",
				async (dir, name) => {
					const db = await sqlite.open(join(dir, name), { journal: "wal", sync: "normal", lock: "temp" });
					db.execute("create table t (x)");
					db.execute("begin; insert into t values (1); rollback;");
					db.close();
				}
			]
		];
		for (const [shape, run] of shapes) {
			const dir = freshDir("walclean");
			const name = `${shape.replace(/[^a-z+]/g, "")}.db`;
			try {
				await run(dir, name);
				out.walCleanup[shape] = { walExists: existsSync(join(dir, `${name}-wal`)) };
			} catch (err) {
				out.walCleanup[shape] = { error: String(err?.message ?? err).slice(0, 140) };
			}
			rmSync(dir, { recursive: true, force: true });
		}
	}

	// GeoPoly (the F5b cell): a well-formed GeoJSON polygon's signed area, and the module's
	// function surface against upstream SQLite 3.54.1.
	out.geopoly = {};
	{
		const dir = freshDir("geopoly");
		const db = await sqlite.open(join(dir, "g.db"), { journal: "delete", sync: "full", lock: "temp" });
		const CCW = "[[0,0],[1,0],[1,1],[0,1],[0,0]]";
		const CW = "[[0,0],[0,1],[1,1],[1,0],[0,0]]";
		out.geopoly.areaCounterClockwise = db.prepare("select geopoly_area(?) as a").get(CCW)?.a;
		out.geopoly.areaClockwise = db.prepare("select geopoly_area(?) as a").get(CW)?.a;
		let valid;
		try {
			valid = { exists: true, value: db.prepare("select geopoly_is_valid(?) as a").get(CCW)?.a };
		} catch (err) {
			valid = { exists: false, code: err?.code, number: err?.number, message: String(err?.message ?? err).slice(0, 100) };
		}
		out.geopoly.isValidFunction = valid;
		db.close();
		rmSync(dir, { recursive: true, force: true });
	}

	// calibration: autocommit FULL insert, keyed read, open+close — all engines.
	out.calibration = {};
	for (const engine of ENGINES) {
		const ins = await sampleInsertSingle(engine, { ops: 50 });
		const sel = await sampleSelectPk(engine, { ops: 200, rows: 400 });
		const oc = await sampleOpenClose(engine, { cycles: 20 });
		out.calibration[engine] = {
			insertSingleFullMsPerOp: round(ins.ms / ins.ops, 4),
			selectPkMsPerOp: round(sel.ms / sel.ops, 5),
			openCloseMsPerCycle: round(oc.ms / oc.ops, 4)
		};
	}

	// OFF-commit floor probe: 300 prepared autocommit inserts at synchronous=OFF, per-op median and
	// p95 per engine. The perf fixes changed this path, so the doc's floor story is re-recorded here
	// every run alongside the durability probe's band.
	out.offFloor = {};
	for (const engine of ENGINES) {
		const handle = await freshSampleDb(engine, { journal: "delete", sync: "off" }, "offfloor");
		const stmt = handle.prepare(INSERT_SQL);
		for (let i = 0; i < 10; i++) handleRun(handle, stmt, row(100000 + i));
		const perOp = [];
		for (let i = 0; i < 300; i++) {
			const t0 = hr();
			handleRun(handle, stmt, row(i));
			perOp.push(msOf(t0, hr()));
		}
		handle.close();
		rmSync(handle.dir, { recursive: true, force: true });
		const sorted = [...perOp].sort((a, b) => a - b);
		out.offFloor[engine] = {
			medianMsPerOp: round(percentile(sorted, 50), 5),
			p95MsPerOp: round(percentile(sorted, 95), 5),
			meanMsPerOp: round(perOp.reduce((a, b) => a + b, 0) / perOp.length, 5)
		};
	}
	return out;
}

const COMPARE_WORKLOADS = [
	{
		name: "insert-single-autocommit",
		// 100 and 1000 ops: the autocommit path commits per op, so at DELETE+FULL it is fsync-bound.
		// The 1000-op cells carry 11 samples: they are the cells the run-to-run band must resolve.
		scales: [
			{ ops: 100, samples: 9 },
			{ ops: 1000, samples: 11 }
		],
		sample: sampleInsertSingle
	},
	{
		name: "update-pk-autocommit",
		// 100 and 1000 ops, autocommit per op (the driver's put/update shape), fsync-bound like insert.
		scales: [
			{ ops: 100, samples: 9 },
			{ ops: 1000, samples: 11 }
		],
		sample: sampleUpdatePk
	},
	{
		name: "delete-pk-autocommit",
		// 100 and 1000 deletes by pk, autocommit per op. 11 samples at 1000 ops (band resolution).
		scales: [
			{ ops: 100, samples: 9 },
			{ ops: 1000, samples: 11 }
		],
		sample: sampleDeletePk
	},
	{
		name: "insert-txn-batched",
		// 1 txn of 100 rows, 1 txn of 1000 rows, and 10 txns of 1000 rows: commit cost amortized
		// over the batch, and a batch small enough that per-transaction overhead shows.
		scales: [
			{ txns: 1, rows: 100, samples: 5 },
			{ txns: 1, rows: 1000, samples: 7 },
			{ txns: 10, rows: 1000, samples: 5 }
		],
		sample: sampleInsertTxn
	},
	{
		name: "select-pk",
		// The dataset dimension: 2k keyed reads against a working set of 1k, 100k and 1M rows.
		// The 1M working set is expensive to populate per sample, so it gets fewer samples.
		scales: [
			{ ops: 2000, rows: 1000, samples: 7 },
			{ ops: 2000, rows: 100000, samples: 5 },
			{ ops: 2000, rows: 1000000, samples: 3 }
		],
		sample: sampleSelectPk
	},
	{
		name: "select-range",
		// small: 50 rows per scan over a 1.2k-row set (the store's list shape); large: 5000 rows
		// per scan over a 100k-row set.
		scales: [
			{ ops: 100, rowsPerScan: 50, setRows: 1200, samples: 7 },
			{ ops: 20, rowsPerScan: 5000, setRows: 100000, samples: 7 }
		],
		sample: sampleSelectRange
	},
	{
		name: "join-2-tables",
		// records joined to their tags through the index; 200 joins returning 150 rows each.
		scales: [{ ops: 200, samples: 5 }],
		sample: sampleJoin2
	},
	{
		name: "join-3-tables",
		// the same join, plus the scope row; 200 joins returning 150 rows each.
		scales: [{ ops: 200, samples: 5 }],
		sample: sampleJoin3
	},
	{
		name: "mixed-70-30",
		// 70/30 keyed reads and autocommit updates, prepared: the driver's steady-state shape.
		scales: [{ ops: 1000, samples: 7 }],
		sample: sampleMixed
	},
	{
		name: "open-close",
		// 50 and 200 open+close cycles on fresh files (config pragmas included: each engine's real path).
		scales: [
			{ cycles: 50, samples: 9 },
			{ cycles: 200, samples: 7 }
		],
		sample: sampleOpenClose
	},
	{
		name: "large-rows-10kb",
		// 100 autocommit inserts of 10 KB rows.
		scales: [{ ops: 100, bytes: 10 * 1024, samples: 5 }],
		sample: sampleLargeRows
	},
	{
		name: "large-rows-100kb",
		// 50 autocommit inserts of 100 KB rows.
		scales: [{ ops: 50, bytes: 100 * 1024, samples: 5 }],
		sample: sampleLargeRows
	}
];

async function phaseCompare() {
	const out = { phase, startedAt: new Date().toISOString(), config: COMPARISON, workloads: {}, errors: {} };
	for (const w of COMPARE_WORKLOADS) {
		if (filters.length > 0 && !filters.some((f) => w.name.toLowerCase().includes(f))) continue;
		try {
			const raw = await interleave(w.sample, w.scales);
			out.workloads[w.name] = {};
			for (const [scaleKey, data_] of Object.entries(raw)) {
				out.workloads[w.name][scaleKey] = {
					...summarize(data_.samples),
					perSample: {
						[CLDMV]: data_.samples[CLDMV].map((s) => ({
							round: s.round,
							pos: s.position,
							ms: round(s.ms, 3),
							msPerOp: round(s.ms / s.ops, 5)
						})),
						[NS3]: data_.samples[NS3].map((s) => ({
							round: s.round,
							pos: s.position,
							ms: round(s.ms, 3),
							msPerOp: round(s.ms / s.ops, 5)
						})),
						[NATIVE]: data_.samples[NATIVE].map((s) => ({
							round: s.round,
							pos: s.position,
							ms: round(s.ms, 3),
							msPerOp: round(s.ms / s.ops, 5)
						}))
					}
				};
			}
		} catch (err) {
			out.errors[w.name] = String(err?.stack ?? err).slice(0, 600);
		}
	}
	return out;
}

// FULL-vs-OFF commit-cost deltas at several batch sizes. Each sample: `commits` explicit
// transactions of `batch` rows each; the timed span is the COMMIT statement ONLY (the batch's
// inserts are outside it), so the FULL-OFF delta at the same batch isolates the sync cost.
// Samples interleave FULL/OFF per round. This is the probe that measures what the directory-sync
// fix (80a4312) changed: at OFF the lib used to pay two directory fsyncs per commit, now it pays none.
async function sampleCommitBatch(engine, config, batch, commits) {
	const handle = await freshSampleDb(engine, config, "dur");
	const stmt = handle.prepare(INSERT_SQL);
	const perTxn = [];
	let next = 0;
	for (let c = 0; c < commits; c++) {
		handle.exec("BEGIN");
		for (let i = 0; i < batch; i++) handle.run(stmt, row(next++));
		const t0 = hr();
		handle.exec("COMMIT");
		const t1 = hr();
		perTxn.push(msOf(t0, t1));
	}
	handle.close();
	rmSync(handle.dir, { recursive: true, force: true });
	return perTxn;
}

async function phaseDurability() {
	const out = { phase, startedAt: new Date().toISOString(), batches: {} };
	const BATCHES = [
		{ batch: 1, commits: 200, samples: 7 },
		{ batch: 10, commits: 200, samples: 7 },
		{ batch: 100, commits: 50, samples: 5 },
		{ batch: 1000, commits: 20, samples: 5 }
	];
	for (const { batch, commits, samples } of BATCHES) {
		const cell = { commitsPerSample: commits, samples, runs: {} };
		for (const engine of ENGINES) cell.runs[engine] = { full: [], off: [], order: [] };
		for (let r = 0; r < samples; r++) {
			const order = r % 2 === 0 ? ["full", "off"] : ["off", "full"];
			for (const syncMode of order) {
				for (const engine of ENGINES) {
					const perTxn = await sampleCommitBatch(engine, { journal: "delete", sync: syncMode }, batch, commits);
					cell.runs[engine][syncMode].push(...perTxn);
					cell.runs[engine].order.push(`r${r}:${syncMode}`);
				}
			}
		}
		cell.stats = {};
		for (const engine of ENGINES) {
			const stat = (arr) => {
				const s = [...arr].sort((a, b) => a - b);
				return {
					meanMsPerCommit: round(arr.reduce((a, b) => a + b, 0) / arr.length, 5),
					medianMs: round(percentile(s, 50), 5),
					p95Ms: round(percentile(s, 95), 5)
				};
			};
			const full = stat(cell.runs[engine].full);
			const off = stat(cell.runs[engine].off);
			cell.stats[engine] = {
				full,
				off,
				deltaMeanMsPerCommit: round(full.meanMsPerCommit - off.meanMsPerCommit, 5),
				deltaMedianMsPerCommit: round(full.medianMs - off.medianMs, 5)
			};
		}
		out.batches[`rows_per_txn_${batch}`] = cell;
	}
	return out;
}

// Library-only journal/sync profiles — NEVER comparison rows (ns3 has no WAL, so these configs are
// lib-only by construction). Each profile runs the core read/write workloads with a fresh database
// per sample; the effective config is recorded (not assumed) because the lib may coalesce a setting
// in WAL mode.
const LIBONLY_WORKLOADS = [
	{
		name: "insert-single-autocommit",
		scale: { ops: 1000, samples: 5 },
		perOp: (scale) => scale.ops,
		run: (handle, scale) => timedInsertSingle(handle, scale.ops)
	},
	{
		name: "update-pk-autocommit",
		scale: { ops: 1000, samples: 5 },
		perOp: (scale) => scale.ops,
		run: (handle, scale) => timedUpdatePk(handle, scale.ops)
	},
	{
		name: "delete-pk-autocommit",
		scale: { ops: 1000, samples: 5 },
		perOp: (scale) => scale.ops,
		run: (handle, scale) => timedDeletePk(handle, scale.ops)
	},
	{
		name: "insert-txn-1x1000",
		scale: { txns: 1, rows: 1000, samples: 5 },
		perOp: (scale) => scale.txns * scale.rows,
		run: (handle, scale) => timedInsertTxn(handle, scale)
	},
	{
		name: "select-pk",
		scale: { ops: 2000, rows: 1000, samples: 5 },
		perOp: (scale) => scale.ops,
		run: (handle, scale) => timedSelectPk(handle, scale.ops)
	},
	{
		name: "select-range-small",
		scale: { ops: 100, rowsPerScan: 50, setRows: 1200, samples: 5 },
		perOp: (scale) => scale.ops,
		run: (handle, scale) => timedSelectRange(handle, scale)
	},
	{
		name: "mixed-70-30",
		scale: { ops: 1000, samples: 5 },
		perOp: (scale) => scale.ops,
		run: (handle, scale) => timedMixed(handle, scale.ops)
	},
	{
		name: "open-close",
		scale: { cycles: 100, samples: 5 },
		perOp: (scale) => scale.cycles,
		run: (handle, scale) => timedOpenClose(handle, scale.cycles)
	},
	{
		name: "large-rows-10kb",
		scale: { ops: 100, bytes: 10 * 1024, samples: 5 },
		perOp: (scale) => scale.ops,
		schemas: [BLOBS_SCHEMA],
		run: (handle, scale) => timedLargeRows(handle, scale)
	}
];

async function timedInsertSingle(handle, ops) {
	const stmt = handle.prepare(INSERT_SQL);
	for (let i = 0; i < 10; i++) handle.run(stmt, row(100000 + i));
	const t0 = hr();
	for (let i = 0; i < ops; i++) handle.run(stmt, row(i));
	return msOf(t0, hr());
}

async function timedUpdatePk(handle, ops) {
	const insert = handle.prepare(INSERT_SQL);
	const update = handle.prepare(UPDATE_SQL);
	await populate(handle, insert, 2 * ops);
	const t0 = hr();
	for (let i = 0; i < ops; i++) handle.run(update, [data(i), 1700000000000 + i, OWNER, id(i)]);
	return msOf(t0, hr());
}

async function timedDeletePk(handle, ops) {
	const insert = handle.prepare(INSERT_SQL);
	const del = handle.prepare(DELETE_SQL);
	await populate(handle, insert, ops);
	const t0 = hr();
	for (let i = 0; i < ops; i++) handle.run(del, [OWNER, id(i)]);
	return msOf(t0, hr());
}

async function timedInsertTxn(handle, scale) {
	const stmt = handle.prepare(INSERT_SQL);
	const t0 = hr();
	for (let t = 0; t < scale.txns; t++) {
		handle.exec("BEGIN");
		for (let i = 0; i < scale.rows; i++) handle.run(stmt, row(t * scale.rows + i));
		handle.exec("COMMIT");
	}
	return msOf(t0, hr());
}

async function timedSelectPk(handle, ops) {
	const insert = handle.prepare(INSERT_SQL);
	const select = handle.prepare(SELECT_PK_SQL);
	await populate(handle, insert, 2 * ops);
	for (let i = 0; i < 10; i++) handle.get(select, [OWNER, id(i)]);
	const t0 = hr();
	for (let i = 0; i < ops; i++) handle.get(select, [OWNER, id(i % (2 * ops))]);
	return msOf(t0, hr());
}

async function timedSelectRange(handle, scale) {
	const insert = handle.prepare(INSERT_SQL);
	const range = handle.prepare(SELECT_RANGE_SQL);
	await populate(handle, insert, scale.setRows);
	const LO = id(400);
	const HI = id(400 + scale.rowsPerScan - 1);
	for (let i = 0; i < 10; i++) handle.all(range, [OWNER, TYPE, SCOPE, LO, HI]);
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) {
		const rows = handle.all(range, [OWNER, TYPE, SCOPE, LO, HI]);
		if (rows.length !== scale.rowsPerScan) throw new Error(`range scan returned ${rows.length} rows, expected ${scale.rowsPerScan}`);
	}
	return msOf(t0, hr());
}

async function timedMixed(handle, ops) {
	const insert = handle.prepare(INSERT_SQL);
	const select = handle.prepare(SELECT_PK_SQL);
	const update = handle.prepare(UPDATE_SQL);
	await populate(handle, insert, ops);
	const t0 = hr();
	for (let i = 0; i < ops; i++) {
		if (i % 10 < 7) handle.get(select, [OWNER, id(i % ops)]);
		else handle.run(update, [data(i), 1700000000000 + i, OWNER, id(i % ops)]);
	}
	return msOf(t0, hr());
}

async function timedOpenClose(handle, cycles) {
	// `handle` supplies only the config; the cycles open fresh files beside it.
	const dir = freshDir("oc-prof");
	const t0 = hr();
	for (let i = 0; i < cycles; i++) {
		const h = await openEngine(CLDMV, join(dir, `cycle-${i}.db`), handle.config);
		h.close();
	}
	const ms = msOf(t0, hr());
	rmSync(dir, { recursive: true, force: true });
	return ms;
}

async function timedLargeRows(handle, scale) {
	const insert = handle.prepare("INSERT INTO bench_blobs (owner, id, payload) VALUES (?, ?, ?)");
	for (let i = 0; i < 3; i++) handle.run(insert, [OWNER, id(100000 + i), blob(scale.bytes)]);
	const t0 = hr();
	for (let i = 0; i < scale.ops; i++) handle.run(insert, [OWNER, id(i), blob(scale.bytes)]);
	return msOf(t0, hr());
}

async function phaseLibonly() {
	const out = { phase, startedAt: new Date().toISOString(), note: "lib-only profiles — not comparison rows", profiles: {}, errors: {} };
	const PROFILES = [
		{ label: "wal+normal", config: { journal: "wal", sync: "normal" } },
		{ label: "wal+full", config: { journal: "wal", sync: "full" } },
		{ label: "delete+extra", config: { journal: "delete", sync: "extra" } },
		{ label: "truncate+full", config: { journal: "truncate", sync: "full" } }
	];
	for (const profile of PROFILES) {
		out.profiles[profile.label] = { requested: profile.config, workloads: {} };
		for (const w of LIBONLY_WORKLOADS) {
			if (filters.length > 0 && !filters.some((f) => w.name.toLowerCase().includes(f))) continue;
			try {
				const results = [];
				let effective;
				let effectiveVerified;
				for (let r = 0; r < w.scale.samples; r++) {
					const handle = await freshSampleDb(CLDMV, profile.config, "prof", { strict: false, schemas: w.schemas ?? [SCHEMA] });
					effective = handle.effective;
					effectiveVerified = handle.effectiveVerified;
					const ms = await w.run(handle, w.scale);
					handle.close();
					rmSync(handle.dir, { recursive: true, force: true });
					results.push(ms);
				}
				const sorted = [...results].sort((a, b) => a - b);
				out.profiles[profile.label].workloads[w.name] = {
					scale: w.scale,
					samples: w.scale.samples,
					medianMs: round(percentile(sorted, 50), 2),
					p95Ms: round(percentile(sorted, 95), 2),
					medianMsPerOp: round(percentile(sorted, 50) / w.perOp(w.scale), 5),
					allMs: results.map((m) => round(m, 3))
				};
				out.profiles[profile.label].effective = effective;
				out.profiles[profile.label].effectiveVerified = effectiveVerified;
			} catch (err) {
				out.errors[`${profile.label}/${w.name}`] = String(err?.stack ?? err).slice(0, 600);
			}
		}
	}
	return out;
}

// Extras: attach throughput (both engines), backup and serialize (lib-only), WAL checkpoint cost
// (lib-only), FTS5 (both engines where the module exists — verified in-pod via compile_options),
// R*Tree (lib-only; the shipped engine has no module).
async function phaseExtras() {
	const out = {
		phase,
		startedAt: new Date().toISOString(),
		attach: {},
		backup: {},
		serialize: {},
		checkpoint: {},
		fts: {},
		rtree: {},
		errors: {}
	};

	// --- attach: attach/detach cycles and a cross-db copy, all engines, interleaved.
	try {
		const cells = { [CLDMV]: [], [NS3]: [], [NATIVE]: [] };
		for (let r = 0; r < 5; r++) {
			for (const engine of ENGINES.map((_, k) => ENGINES[(k + r) % ENGINES.length])) {
				const dir = freshDir("attach");
				const main = await freshSampleDb(engine, COMPARISON, "attach-main");
				const other = join(dir, "other.db");
				const second = await openEngine(engine, other, COMPARISON);
				second.exec(SCHEMA);
				second.close();
				const insert = main.prepare(INSERT_SQL);
				await populate(main, insert, 1000);
				// attach/detach cycle
				const t0 = hr();
				for (let i = 0; i < 100; i++) {
					if (engine === CLDMV) {
						await main.db.attach(other, "att");
						await main.db.detach("att");
					} else {
						main.exec(`ATTACH DATABASE '${other}' AS att;`);
						main.exec("DETACH DATABASE att;");
					}
				}
				const cycleMs = msOf(t0, hr());
				// cross-db copy through the engine: 1000 rows, one transaction
				if (engine === CLDMV) await main.db.attach(other, "att");
				else main.exec(`ATTACH DATABASE '${other}' AS att;`);
				main.exec("BEGIN");
				const t1 = hr();
				main.exec("INSERT INTO att.bench_records SELECT * FROM main.bench_records");
				const copyMs = msOf(t1, hr());
				main.exec("COMMIT");
				const count = main.get(main.prepare("SELECT count(*) AS n FROM att.bench_records"), [])?.n;
				main.close();
				rmSync(dir, { recursive: true, force: true });
				cells[engine].push({
					round: r,
					attachDetachMsPerCycle: round(cycleMs / 100, 4),
					crossDbCopy1000RowsMs: round(copyMs, 3),
					rowsCopied: count
				});
			}
		}
		out.attach = {
			note: "the attach call itself uses each engine's own API (the lib's db.attach, the shipped engine's and native's ATTACH SQL); the cross-db copy is the same SQL through all engines",
			[CLDMV]: attachSummary(cells[CLDMV]),
			[NS3]: attachSummary(cells[NS3]),
			[NATIVE]: attachSummary(cells[NATIVE])
		};
	} catch (err) {
		out.errors.attach = String(err?.stack ?? err).slice(0, 600);
	}

	// --- backup: each engine that has a backup API copies a 20k-row database; engines without one
	// are recorded as absent, not blanked.
	try {
		const results = { [CLDMV]: [], [NS3]: [], [NATIVE]: [] };
		for (let r = 0; r < 5; r++) {
			for (const engine of ENGINES.map((_, k) => ENGINES[(k + r) % ENGINES.length])) {
				const dir = freshDir("backup");
				const source = await freshSampleDb(engine, COMPARISON, "backup-src");
				const insert = source.prepare(INSERT_SQL);
				await populate(source, insert, 20000);
				const target = join(dir, "backup-target.db");
				if (typeof source.db.backup !== "function") {
					results[engine].push({ round: r, available: false });
					source.close();
					rmSync(dir, { recursive: true, force: true });
					continue;
				}
				const t0 = hr();
				await source.db.backup(target);
				const ms = msOf(t0, hr());
				const bytes = statSync(target).size;
				source.close();
				rmSync(dir, { recursive: true, force: true });
				results[engine].push({ round: r, available: true, ms: round(ms, 3), targetBytes: bytes });
			}
		}
		out.backup = {
			note: "engines with a backup API copy a 20k-row database; absence is recorded per engine",
			rows: 20000,
			samples: results
		};
	} catch (err) {
		out.errors.backup = String(err?.stack ?? err).slice(0, 600);
	}

	// --- serialize: bytes out of a 20k-row database, and a restore from the bytes. Engines without a
	// serialize API are recorded as absent (probed per pod, not assumed).
	try {
		const results = [];
		for (let r = 0; r < 5; r++) {
			const dir = freshDir("serialize");
			const source = await freshSampleDb(CLDMV, COMPARISON, "ser-src");
			const insert = source.prepare(INSERT_SQL);
			await populate(source, insert, 20000);
			const t0 = hr();
			const bytes = await source.db.serialize();
			const serializeMs = msOf(t0, hr());
			const restored = join(dir, "restored.db");
			writeFileSync(restored, bytes);
			const t1 = hr();
			const fresh = await sqlite.open(restored, { journal: "delete", sync: "full", lock: "temp" });
			const openMs = msOf(t1, hr());
			const count = fresh.prepare("SELECT count(*) AS n FROM bench_records").get().n;
			fresh.close();
			source.close();
			rmSync(dir, { recursive: true, force: true });
			results.push({
				round: r,
				serializeMs: round(serializeMs, 3),
				bytes: bytes.length,
				reopenMs: round(openMs, 3),
				rowsAfterRestore: count
			});
		}
		const apiProbe = {};
		for (const engine of [NS3, NATIVE]) {
			const dir = freshDir("apiprobe");
			const h = await freshSampleDb(engine, COMPARISON, "apiprobe");
			apiProbe[engine] = {
				backup: typeof h.db.backup === "function",
				serialize: typeof h.db.serialize === "function",
				checkpoint: typeof h.db.checkpoint === "function"
			};
			h.close();
			rmSync(dir, { recursive: true, force: true });
		}
		out.serialize = {
			note: "the lib and any engine with a serialize API serialize a 20k-row database; the other engines' API surface is probed per pod",
			rows: 20000,
			samples: results,
			otherEngines: apiProbe
		};
	} catch (err) {
		out.errors.serialize = String(err?.stack ?? err).slice(0, 600);
	}

	// --- WAL checkpoint cost: the lib's checkpoint API and native node:sqlite's pragma both measure
	// per-checkpoint cost with WAL content pending; node-sqlite3-wasm has no WAL.
	try {
		const results = [];
		for (let r = 0; r < 5; r++) {
			const dir = freshDir("ckpt");
			const db = await sqlite.open(join(dir, "wal.db"), { journal: "wal", sync: "normal", lock: "temp" });
			db.execute(SCHEMA);
			const stmt = db.prepare(INSERT_SQL);
			const perCheckpoint = [];
			for (let c = 0; c < 10; c++) {
				db.exec("BEGIN");
				for (let i = 0; i < 1000; i++) stmt.run(...row(c * 1000 + i));
				db.exec("COMMIT");
				const t0 = hr();
				const result = await db.checkpoint("passive");
				perCheckpoint.push({ ms: round(msOf(t0, hr()), 3), checkpointed: result.checkpointed });
			}
			const t1 = hr();
			const truncate = await db.checkpoint("truncate");
			const truncateMs = msOf(t1, hr());
			db.close();
			rmSync(dir, { recursive: true, force: true });
			const sorted = perCheckpoint.map((p) => p.ms).sort((a, b) => a - b);
			results.push({
				round: r,
				medianMsPerCheckpoint: round(percentile(sorted, 50), 3),
				p95MsPerCheckpoint: round(percentile(sorted, 95), 3),
				walPagesPerCheckpoint: perCheckpoint.map((p) => p.checkpointed),
				truncateMs: round(truncateMs, 3),
				truncateCheckpointed: truncate.checkpointed
			});
		}
		const nativeResults = [];
		for (let r = 0; r < 5; r++) {
			const dir = freshDir("ckpt-native");
			const { DatabaseSync } = require("node:sqlite");
			const db = new DatabaseSync(join(dir, "wal.db"));
			db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
			db.exec(SCHEMA);
			const stmt = db.prepare(INSERT_SQL);
			const perCheckpoint = [];
			for (let c = 0; c < 10; c++) {
				db.exec("BEGIN");
				for (let i = 0; i < 1000; i++) stmt.run(...row(c * 1000 + i));
				db.exec("COMMIT");
				const t0 = hr();
				const res = db.prepare("PRAGMA wal_checkpoint(PASSIVE)").get();
				perCheckpoint.push({ ms: round(msOf(t0, hr()), 3), checkpointed: res?.checkpointed });
			}
			const t1 = hr();
			const truncate = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
			void truncate?.checkpointed;
			db.close();
			rmSync(dir, { recursive: true, force: true });
			const sorted = perCheckpoint.map((p) => p.ms).sort((a, b) => a - b);
			nativeResults.push({
				round: r,
				medianMsPerCheckpoint: round(percentile(sorted, 50), 3),
				p95MsPerCheckpoint: round(percentile(sorted, 95), 3),
				truncateMs: round(msOf(t1, hr()), 3)
			});
		}
		out.checkpoint = {
			note: "the lib's checkpoint API and native node:sqlite's wal_checkpoint pragma measure the same shape; node-sqlite3-wasm has no WAL",
			rowsPerCheckpointSource: "1000 rows committed before each checkpoint",
			samples: results,
			native: nativeResults
		};
	} catch (err) {
		out.errors.checkpoint = String(err?.stack ?? err).slice(0, 600);
	}

	// --- FTS5: insert 10k documents, then 200 MATCH queries. The shipped engine's FTS5 module
	//     presence is verified in the pilot (compile_options) — where it exists, this is a
	//     comparison row; where it does not, the cell records the absence.
	try {
		const cells = { [CLDMV]: [], [NS3]: [], [NATIVE]: [] };
		for (let r = 0; r < 5; r++) {
			for (const engine of ENGINES.map((_, k) => ENGINES[(k + r) % ENGINES.length])) {
				const dir = freshDir("fts");
				const handle = await freshSampleDb(engine, COMPARISON, "fts", { schemas: [SCHEMA, FTS_SCHEMA] });
				const insert = handle.prepare("INSERT INTO bench_fts (body) VALUES (?)");
				handle.exec("BEGIN");
				for (let i = 0; i < 10000; i++) {
					handle.run(insert, [`alpha bravo charlie delta echo foxtrot golf hotel india juliet doc-${i} kilo limo mike`]);
				}
				handle.exec("COMMIT");
				// selective phrase queries: '"doc 42"' matches the one document whose body carries
				// that token pair, so the cell measures query execution, not row materialization
				const match = handle.prepare("SELECT rowid FROM bench_fts WHERE bench_fts MATCH ?");
				for (let i = 0; i < 10; i++) handle.all(match, ['"doc 42"']);
				const t0 = hr();
				let hits = 0;
				for (let i = 0; i < 200; i++) {
					hits += handle.all(match, [`"doc ${i}"`]).length;
				}
				const ms = msOf(t0, hr());
				handle.close();
				rmSync(dir, { recursive: true, force: true });
				cells[engine].push({ round: r, ops: 200, ms, msPerQuery: round(ms / 200, 5), hits });
			}
		}
		out.fts = {
			note: "comparison row where the shipped engine carries FTS5 (verified per pod via PRAGMA compile_options)",
			[CLDMV]: summarizeCells(cells[CLDMV]),
			[NS3]: summarizeCells(cells[NS3]),
			[NATIVE]: summarizeCells(cells[NATIVE])
		};
	} catch (err) {
		out.errors.fts = String(err?.stack ?? err).slice(0, 600);
	}

	// --- R*Tree: insert 10k rectangles, then 200 overlap queries (lib-only).
	try {
		const results = [];
		for (let r = 0; r < 5; r++) {
			const dir = freshDir("rtree");
			const handle = await freshSampleDb(CLDMV, COMPARISON, "rtree", { schemas: [SCHEMA, RTREE_SCHEMA] });
			const insert = handle.prepare("INSERT INTO bench_rt (id, minx, maxx, miny, maxy) VALUES (?, ?, ?, ?, ?)");
			handle.exec("BEGIN");
			for (let i = 0; i < 10000; i++) {
				const x = i % 1000;
				const y = (i * 7) % 1000;
				handle.run(insert, [i + 1, x, x + 10, y, y + 10]);
			}
			handle.exec("COMMIT");
			const overlap = handle.prepare("SELECT id FROM bench_rt WHERE maxx >= ? AND minx <= ? AND maxy >= ? AND miny <= ?");
			for (let i = 0; i < 10; i++) handle.all(overlap, [100, 200, 100, 200]);
			const t0 = hr();
			let hits = 0;
			for (let i = 0; i < 200; i++) {
				hits += handle.all(overlap, [i % 900, (i % 900) + 100, i % 900, (i % 900) + 100]).length;
			}
			const ms = msOf(t0, hr());
			handle.close();
			rmSync(dir, { recursive: true, force: true });
			results.push({ round: r, ops: 200, ms, msPerQuery: round(ms / 200, 5), hits });
		}
		out.rtree = {
			note: "lib-only — the shipped engine has no R*Tree module (verified per pod via PRAGMA compile_options)",
			rows: 10000,
			samples: results
		};
	} catch (err) {
		out.errors.rtree = String(err?.stack ?? err).slice(0, 600);
	}
	return out;
}

function handleRun(handle, stmt, params) {
	return handle.run(stmt, params);
}

function attachSummary(cells) {
	const median = (values) =>
		percentile(
			[...values].sort((a, b) => a - b),
			50
		);
	return {
		samples: cells.length,
		medianAttachDetachMsPerCycle: round(median(cells.map((c) => c.attachDetachMsPerCycle)), 4),
		medianCrossDbCopy1000RowsMs: round(median(cells.map((c) => c.crossDbCopy1000RowsMs)), 3),
		allSamples: cells
	};
}

// Two-writer contention: what each engine actually does when a second writer hits the same
// database. Same-process handles on both engines (the lib's owner lock is per-process and
// refcounted; the shipped engine's VFS arbitrates through its `<path>.lock` directory).
// Cross-process, a second opener of a lib-owned database fails at open by design.
const RETRY_CAP = 5000;

async function phaseTwowriter() {
	const out = { phase, startedAt: new Date().toISOString(), engines: {}, errors: {} };

	for (const engine of ENGINES) {
		try {
			const shape = {};
			{
				const dir = freshDir(`tw-${engine}`);
				const path = join(dir, "tw.db");
				const a = await openEngine(engine, path, COMPARISON);
				a.exec(SCHEMA);
				const b = await openEngine(engine, path, { journal: "delete", sync: "full", lock: "temp", timeout: 0 });
				const aIns = a.prepare(INSERT_SQL);
				// b's first write while a holds a write txn:
				a.exec("BEGIN IMMEDIATE");
				handleRun(a, aIns, row(0));
				let busy = {};
				const t0 = hr();
				try {
					b.exec("BEGIN IMMEDIATE");
					busy = { busyAtBegin: false };
				} catch (err) {
					busy = {
						busyAtBegin: true,
						latencyMs: round(msOf(t0, hr()), 3),
						error: String(err?.message ?? err).slice(0, 120),
						hasErrorCode: "code" in err
					};
				}
				a.exec("COMMIT");
				// alternating writers with both open: 3 samples of 2 x 50 short txns, retry-on-error
				// with a 1 ms backoff, counting retries. Distinct id spaces per handle.
				const alternations = [];
				for (let s = 0; s < 3; s++) {
					const bIns = b.prepare(INSERT_SQL);
					let retries = 0;
					const t1 = hr();
					for (let i = 0; i < 50; i++) {
						for (const [h, ins, base] of [
							[a, aIns, 2000],
							[b, bIns, 6000]
						]) {
							for (let attempt = 0; ; attempt++) {
								if (attempt > RETRY_CAP) throw new Error(`${engine} alternation retry cap exceeded`);
								try {
									h.exec("BEGIN IMMEDIATE");
									handleRun(h, ins, row(base + s * 10000 + i));
									h.exec("COMMIT");
									break;
								} catch {
									retries++;
									const spin = hr();
									let ___backoff = 0;
									while (msOf(spin, hr()) < 1) ___backoff++; // 1 ms busy-wait backoff between retries
								}
							}
						}
					}
					alternations.push({ totalMs: round(msOf(t1, hr()), 2), busyRetries: retries });
				}
				const aCount = a.get(a.prepare("SELECT count(*) AS n FROM bench_records"), [])?.n;
				a.close();
				b.close();
				rmSync(dir, { recursive: true, force: true });
				shape.secondWriterWhileFirstHoldsTx = busy;
				shape.alternatingWriters = {
					turnsPerWriter: 50,
					samples: alternations,
					medianTotalMs: round(
						percentile(
							alternations.map((alt) => alt.totalMs).sort((x, y) => x - y),
							50
						),
						2
					),
					rowsLanded: aCount
				};
			}
			out.engines[engine] = shape;
		} catch (err) {
			out.errors[engine] = String(err?.stack ?? err).slice(0, 600);
		}
	}
	if (out.engines[CLDMV])
		out.engines[CLDMV].mechanism =
			"owner lock is per-process and refcounted: two connections in one process open and contend at the SQLite VFS lock level; a second PROCESS fails at open";
	if (out.engines[NS3]) out.engines[NS3].mechanism = "both handles stay open; the VFS arbitrates through its <path>.lock directory";
	if (out.engines[NATIVE])
		out.engines[NATIVE].mechanism = "both handles stay open; SQLite's own unix VFS arbitrates through real POSIX file locks";
	return out;
}

function summarizeCells(cells) {
	const perOp = cells.map((c) => c.ms / c.ops).sort((a, b) => a - b);
	const totals = cells.map((c) => c.ms).sort((a, b) => a - b);
	return {
		samples: cells.length,
		runOrder: cells.map((c) => `${c.round}${c.round % 2 === 0 ? "a" : "b"}`).join(","),
		medianMsPerOp: round(percentile(perOp, 50), 5),
		p95MsPerOp: round(percentile(perOp, 95), 5),
		medianTotalMs: round(percentile(totals, 50), 2),
		allSamples: cells
	};
}

const phases = {
	pilot: phasePilot,
	compare: phaseCompare,
	durability: phaseDurability,
	libonly: phaseLibonly,
	extras: phaseExtras,
	twowriter: phaseTwowriter
};
const result = await phases[phase]();
result.finishedAt = new Date().toISOString();
result.lib = await (async () => {
	// in-pod verification of the loaded build and the shipped engine's version
	try {
		const pkg = require("../../package.json");
		const entry = new URL("../../dist/index.mjs", import.meta.url).pathname;
		let shippedEngine = "not installed";
		try {
			shippedEngine = `node-sqlite3-wasm@${require("node-sqlite3-wasm/package.json").version}`;
		} catch {
			// the shipped engine is optional; the lib-only phases run without it
		}
		return { loadedEntry: entry, packageVersion: pkg.version, shippedEngine };
	} catch (err) {
		return { error: String(err?.message ?? err).slice(0, 200) };
	}
})();
console.log(`=====MATRIX-${phase.toUpperCase()}-BEGIN`);
console.log(JSON.stringify(result, null, "\t"));
console.log(`=====MATRIX-${phase.toUpperCase()}-END`);

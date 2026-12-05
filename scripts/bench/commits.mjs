/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: scripts/bench/commits.mjs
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
 * @fileoverview Fair comparison probe for the commit-heavy paths: prepared autocommit inserts on a rollback
 * journal, this library against node-sqlite3-wasm, plus library-only profiles at `synchronous=OFF` and in WAL.
 *
 * The comparison is fair by construction:
 *   - both engines run DELETE journal with `synchronous=FULL`, the only config both honestly support (the shipped
 *     engine's VFS has no WAL, so its pragma silently stays delete);
 *   - rounds are interleaved with the order swapped every round, so a warming disk favours neither engine;
 *   - medians are reported, with every per-round sample, so the spread is visible;
 *   - the loaded configuration is printed (`journal_mode` of both engines) instead of assumed.
 *
 * The shipped engine is optional: without it, only the library profiles run. To compare, install it for the run
 * (it is a dependency of the probe, not of the package):
 *
 *   npm run build
 *   npm i --no-save node-sqlite3-wasm@0.8.58
 *   node scripts/bench/commits.mjs [ops-per-round] [rounds]
 *
 * Results as of the write-up are in docs/BENCHMARKS.md; rerun this script there when the commit path changes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import sqlite from "../../dist/index.mjs";

const require = createRequire(import.meta.url);
let Database;
try {
	({ Database } = require("node-sqlite3-wasm"));
} catch {
	// No shipped engine to compare against: only the library profiles run.
}

const ops = Number(process.argv[2] ?? 100);
const rounds = Number(process.argv[3] ?? 5);
const directory = mkdtempSync(join(tmpdir(), "bench-sync-"));

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

/** One round of `ops` prepared autocommit inserts; returns ms/op. */
function libRound(db) {
	const stmt = db.prepare("insert into t values (?)");
	const started = performance.now();
	for (let at = 0; at < ops; at++) stmt.run(at % 50);
	const done = performance.now();
	stmt.close();
	return (done - started) / ops;
}

/** The same round on node-sqlite3-wasm (better-sqlite3-style statement: run() binds and steps). */
function shippedRound(db) {
	const stmt = db.prepare("insert into t values (?)");
	const started = performance.now();
	for (let at = 0; at < ops; at++) stmt.run([at % 50]);
	const done = performance.now();
	stmt.finalize();
	return (done - started) / ops;
}

const samples = {
	"lib delete/full": [],
	"shipped delete/full": [],
	"lib delete/off": [],
	"shipped delete/off": [],
	"lib off+string": [],
	"shipped off+string": [],
	"lib off+string b10": [],
	"shipped off+string b10": [],
	"lib batched 1x1000": [],
	"shipped batched 1x1000": [],
	"lib wal/normal": []
};

try {
	const libFull = await sqlite.open(join(directory, "lib-full.db"), { journal: "delete", sync: "full", lock: "temp" });
	libFull.execute("create table t (x)");
	const shipped = Database === undefined ? undefined : new Database(join(directory, "shipped.db"));
	if (shipped !== undefined) shipped.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; create table t (x)");
	const libOff = await sqlite.open(join(directory, "lib-off.db"), { journal: "delete", sync: "off", lock: "temp" });
	libOff.execute("create table t (x)");
	const shippedOff = shipped === undefined ? undefined : new Database(join(directory, "shipped-off.db"));
	if (shippedOff !== undefined) shippedOff.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF; create table t (x)");
	// The string-payload shape: a ~250-byte JSON body per row, the per-commit encoding path.
	const body = JSON.stringify({ at: 0, kind: "record", payload: "x".repeat(200) });
	const libOffString = await sqlite.open(join(directory, "lib-off-string.db"), { journal: "delete", sync: "off", lock: "temp" });
	libOffString.execute("create table t (id integer primary key, body text)");
	const libOffStringStmt = libOffString.prepare("insert into t (body) values (?)");
	const shippedOffString = shipped === undefined ? undefined : new Database(join(directory, "shipped-off-string.db"));
	if (shippedOffString !== undefined) {
		shippedOffString.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF; create table t (id integer primary key, body text)");
	}
	const shippedOffStringStmt = shippedOffString === undefined ? undefined : shippedOffString.prepare("insert into t (body) values (?)");
	// The batched-transaction shape: 1000 rows per explicit transaction, at FULL sync.
	const libBatch = await sqlite.open(join(directory, "lib-batch.db"), { journal: "delete", sync: "full", lock: "temp" });
	libBatch.execute("create table t (id integer primary key, body text)");
	const libBatchStmt = libBatch.prepare("insert into t (body) values (?)");
	const shippedBatch = shipped === undefined ? undefined : new Database(join(directory, "shipped-batch.db"));
	if (shippedBatch !== undefined) {
		shippedBatch.exec("PRAGMA journal_mode = DELETE; PRAGMA synchronous = FULL; create table t (id integer primary key, body text)");
	}
	const shippedBatchStmt = shippedBatch === undefined ? undefined : shippedBatch.prepare("insert into t (body) values (?)");
	const libWal = await sqlite.open(join(directory, "lib-wal.db"), { journal: "wal", sync: "normal", lock: "temp" });
	libWal.execute("create table t (x)");

	console.log(
		"effective:",
		JSON.stringify({
			lib: libFull.pragma.get("journal_mode"),
			shipped: shipped === undefined ? "not installed" : shipped.all("PRAGMA journal_mode")
		})
	);

	for (let round = 0; round < rounds; round++) {
		// Interleave the engines and swap the order each round, so a warming disk favours neither.
		if (shipped === undefined) samples["lib delete/full"].push(libRound(libFull));
		else {
			const pair =
				round % 2 === 0
					? [libFull, libRound, "lib delete/full", shipped, shippedRound, "shipped delete/full"]
					: [shipped, shippedRound, "shipped delete/full", libFull, libRound, "lib delete/full"];
			samples[pair[2]].push(pair[1](pair[0]));
			samples[pair[5]].push(pair[4](pair[3]));
		}
		samples["lib delete/off"].push(libRound(libOff));
		if (shippedOff !== undefined) samples["shipped delete/off"].push(shippedRound(shippedOff));
		{
			const started = performance.now();
			for (let at = 0; at < ops; at++) libOffStringStmt.run(body);
			samples["lib off+string"].push((performance.now() - started) / ops);
			if (shippedOffStringStmt !== undefined) {
				const shippedStarted = performance.now();
				for (let at = 0; at < ops; at++) shippedOffStringStmt.run([body]);
				samples["shipped off+string"].push((performance.now() - shippedStarted) / ops);
			}
		}
		{
			// The same write in transactions of ten rows: the per-row cost without any journal lifecycle.
			const perBatch = 10;
			const started = performance.now();
			for (let batch = 0; batch < Math.ceil(ops / perBatch); batch++) {
				libOffString.transaction(() => {
					for (let at = 0; at < perBatch; at++) libOffStringStmt.run(body);
				})();
			}
			samples["lib off+string b10"].push((performance.now() - started) / ops);
			if (shippedOffString !== undefined) {
				const shippedStarted = performance.now();
				for (let batch = 0; batch < Math.ceil(ops / perBatch); batch++) {
					shippedOffString.exec("begin");
					for (let at = 0; at < perBatch; at++) shippedOffStringStmt.run([body]);
					shippedOffString.exec("commit");
				}
				samples["shipped off+string b10"].push((performance.now() - shippedStarted) / ops);
			}
		}
		{
			// One transaction of 1000 rows; per-op cost = the batch's commit spread over its rows.
			const perBatch = 1000;
			const started = performance.now();
			for (let batch = 0; batch < Math.ceil(ops / perBatch); batch++) {
				libBatch.transaction(() => {
					for (let at = 0; at < perBatch; at++) libBatchStmt.run(body);
				})();
			}
			samples["lib batched 1x1000"].push((performance.now() - started) / ops);
			if (shippedBatchStmt !== undefined) {
				const shippedStarted = performance.now();
				for (let batch = 0; batch < Math.ceil(ops / perBatch); batch++) {
					shippedBatch.exec("begin");
					for (let at = 0; at < perBatch; at++) shippedBatchStmt.run([body]);
					shippedBatch.exec("commit");
				}
				samples["shipped batched 1x1000"].push((performance.now() - shippedStarted) / ops);
			}
		}
		samples["lib wal/normal"].push(libRound(libWal));
	}

	const report = Object.fromEntries(
		Object.entries(samples)
			.filter(([, values]) => values.length > 0)
			.map(([name, values]) => [name, { median: median(values), samples: values }])
	);
	console.log(JSON.stringify(report, null, 1));

	libFull.close();
	shipped?.close();
	shippedOff?.close();
	libOffStringStmt.close();
	libOffString.close();
	shippedOffStringStmt?.finalize();
	shippedOffString?.close();
	libBatchStmt.close();
	libBatch.close();
	shippedBatchStmt?.finalize();
	shippedBatch?.close();
	libOff.close();
	libWal.close();
} finally {
	rmSync(directory, { recursive: true, force: true });
}

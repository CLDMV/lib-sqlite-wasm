/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: scripts/bench/scans.mjs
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
 * Fair comparison probe for row materialization: prepared scans and joins, this library against
 * node-sqlite3-wasm, interleaved rounds with the order swapped, medians reported. Mirrors the
 * scripts/bench/commits.mjs protocol.
 *
 *   npm run build
 *   npm i --no-save node-sqlite3-wasm@0.8.58
 *   node scripts/bench/scans.mjs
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
	// No shipped engine to compare against: only the library runs.
}

const rows = 10000;
const directory = mkdtempSync(join(tmpdir(), "bench-scan-"));

/** Times `body` once, in milliseconds. */
function time(body) {
	const started = performance.now();
	body();
	return performance.now() - started;
}

function median(values) {
	const sorted = [...values].sort((a, b) => a - b);
	return sorted[Math.floor(sorted.length / 2)];
}

const samples = {
	"lib scan 50": [],
	"shipped scan 50": [],
	"lib scan 5000": [],
	"shipped scan 5000": [],
	"lib join 150": [],
	"shipped join 150": []
};

try {
	const lib = await sqlite.open(join(directory, "lib.db"), { journal: "delete", sync: "off", lock: "temp" });
	lib.execute(
		`create table t (id integer primary key, a text, b real, c integer); create table u (id integer primary key, t integer, d text)`
	);
	const seed = lib.prepare("insert into t values (?, ?, ?, ?)");
	const seedU = lib.prepare("insert into u values (?, ?, ?)");
	lib.transaction(() => {
		for (let at = 1; at <= rows; at++) {
			seed.run(at, `text-${at}`, at * 1.5, at % 100);
			seedU.run(at, at, `u-${at}`);
		}
	})();
	seed.close();
	seedU.close();

	const libScan = lib.prepare("select id, a, b from t where id between ? and ?");
	const libJoin = lib.prepare("select t.a, u.d from t join u on u.t = t.id where t.id between ? and ?");
	const libBig = lib.prepare("select id, a, b, c from t where id <= ?");

	let shipped, shippedScan, shippedJoin, shippedBig;
	if (Database !== undefined) {
		shipped = new Database(join(directory, "shipped.db"));
		shipped.exec(
			`PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF; create table t (id integer primary key, a text, b real, c integer); create table u (id integer primary key, t integer, d text)`
		);
		const seed = shipped.prepare("insert into t values (?, ?, ?, ?)");
		const seedU = shipped.prepare("insert into u values (?, ?, ?)");
		shipped.exec("begin");
		for (let at = 1; at <= rows; at++) {
			seed.run([at, `text-${at}`, at * 1.5, at % 100]);
			seedU.run([at, at, `u-${at}`]);
		}
		shipped.exec("commit");
		seed.finalize();
		seedU.finalize();
		shippedScan = shipped.prepare("select id, a, b from t where id between ? and ?");
		shippedJoin = shipped.prepare("select t.a, u.d from t join u on u.t = t.id where t.id between ? and ?");
		shippedBig = shipped.prepare("select id, a, b, c from t where id <= ?");
	}

	const rounds = Number(process.argv[2] ?? 9);
	for (let round = 0; round < rounds; round++) {
		const first = round % 2 === 0;
		for (const [label, libRun, shippedRun] of [
			["scan 50", () => time(() => libScan.all(500, 550)), shippedScan && (() => time(() => shippedScan.all([500, 550])))],
			["scan 5000", () => time(() => libBig.all(5000)), shippedBig && (() => time(() => shippedBig.all([5000])))],
			["join 150", () => time(() => libJoin.all(100, 250)), shippedJoin && (() => time(() => shippedJoin.all([100, 250])))]
		]) {
			const libName = `lib ${label}`;
			const shippedName = `shipped ${label}`;
			if (first) {
				samples[libName].push(libRun());
				if (shippedRun) samples[shippedName].push(shippedRun());
			} else {
				if (shippedRun) samples[shippedName].push(shippedRun());
				samples[libName].push(libRun());
			}
		}
	}

	const report = Object.fromEntries(
		Object.entries(samples)
			.filter(([, values]) => values.length > 0)
			.map(([name, values]) => [name, { median: median(values), samples: values }])
	);
	console.log(JSON.stringify(report, null, 1));

	libScan.close();
	libJoin.close();
	libBig.close();
	lib.close();
	shipped?.close();
} finally {
	rmSync(directory, { recursive: true, force: true });
}

/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: scripts/bench/nul-text.mjs
 *	@Date: 2026-12-04T00:00:00-08:00 (1796371200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-04T09:27:11-08:00 (1796405231)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Correctness probe for TEXT holding embedded NUL bytes, this library against native `node:sqlite`
 * and the shipped node-sqlite3-wasm.
 *
 * SQLite stores TEXT byte-length aware (the C API takes explicit byte counts), so a value like "a\0b" is a legal,
 * fully-preserved 3-byte string: native `node:sqlite` binds, stores, extracts and matches it exactly. A JS layer that
 * moves strings through C strings (`strlen`) truncates at the first NUL instead, on both the way in (bind) and the
 * way out (column read). The probe checks nine cases where that difference shows:
 *
 *   1.  bind + select-back of a NUL-containing parameter;
 *   2.  INSERT/SELECT round-trip, with SQLite's own `length()` and `typeof()` alongside (note: `length()` on TEXT
 *       counts characters up to the first NUL — a correctly stored "a\0b" gives 1, so it is not a truncation signal);
 *   2b. the stored bytes via SQLite's own `hex()`;
 *   3.  `json_extract` over JSON text containing `\u0000`;
 *   4.  `WHERE col = ?` with a NUL-containing parameter;
 *   4b. two distinct values that differ only past the NUL — a truncating engine binds them both as "a", so they
 *       collide and equality matches both rows;
 *   5.  a keyed table (TEXT PRIMARY KEY) with three NUL-containing keys looked up by bound parameter — a truncating
 *       engine collapses them onto one key and cannot even insert them;
 *   6.  the same lookups against an explicitly indexed column, checking the returned value is the row's own (a
 *       truncating engine "hits" whichever row sorts first);
 *   7.  a NUL composed inside SQL (`'a' || char(0) || 'b'`), the engine-internal path that never crosses the JS
 *       boundary — the same engine that truncates at the boundary stores and reads it fully here.
 *
 * Ground truth is SQLite's own semantics, so a case passes when the engine returns exactly what native `node:sqlite`
 * returns. The library and `node:sqlite` are expected to agree on every case; the shipped engine truncates at the
 * boundary on all of them (measured: node-sqlite3-wasm 0.8.61; the 0.8.58 rummage hit behaves the same).
 *
 *   npm run build
 *   node scripts/bench/nul-text.mjs
 *
 * The shipped engine is optional: without it, only the library and `node:sqlite` run. To compare, install it for the
 * run (it is a dependency of the probe, not of the package):
 *
 *   npm i --no-save node-sqlite3-wasm@0.8.61
 *
 * Results as of the write-up are in the README's "NUL in TEXT" section; rerun this script there when the binding
 * changes.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import sqlite from "../../dist/index.mjs";

const require = createRequire(import.meta.url);

let nodeSqlite;
try {
	nodeSqlite = await import("node:sqlite");
} catch {
	// Node < 22.5 has no built-in engine; the probe runs without the native reference column.
}

let shippedDatabase;
try {
	({ Database: shippedDatabase } = require("node-sqlite3-wasm"));
} catch {
	// No shipped engine to compare against: only the library and node:sqlite run.
}

/** The value under test and the same value composed inside SQL. */
const value = "a\0b";
const valueHex = Buffer.from(value, "utf8").toString("hex").toUpperCase();
const keys = ["k\0one", "k\0two", "k\0three", "plain-key"];

const hex = (s) => Buffer.from(s, "utf8").toString("hex").toUpperCase();
const shown = (s) => `len=${s.length} hex=${hex(s)}`;

/**
 * One engine adapter: `run`/`all`/`get` take SQL plus positional parameters and mirror the engine's own statement
 * API, so every case below runs the same way on all three engines.
 */
function adapter(handle) {
	return {
		run: (sql, ...params) => handle.run(sql, ...params),
		all: (sql, ...params) => handle.all(sql, ...params),
		get: (sql, ...params) => handle.get(sql, ...params),
		close: () => handle.close()
	};
}

/** The library's own statement surface. */
async function openLibrary(directory) {
	const db = await sqlite.open(join(directory, "lib.db"), { lock: "temp" });
	return {
		run: (sql, ...params) => db.prepare(sql).run(...params),
		all: (sql, ...params) => db.prepare(sql).all(...params),
		get: (sql, ...params) => db.prepare(sql).get(...params),
		close: () => db.close()
	};
}

/** node:sqlite's DatabaseSync: prepare().run()/all()/get(). */
function openNodeSqlite(directory) {
	const db = new nodeSqlite.DatabaseSync(join(directory, "native.db"));
	return {
		run: (sql, ...params) => db.prepare(sql).run(...params),
		all: (sql, ...params) => db.prepare(sql).all(...params),
		get: (sql, ...params) => db.prepare(sql).get(...params),
		close: () => db.close()
	};
}

/** node-sqlite3-wasm: db.run(sql, params) with a parameter array. */
function openShipped(directory) {
	const db = new shippedDatabase(join(directory, "shipped.db"));
	return {
		run: (sql, ...params) => db.run(sql, params),
		all: (sql, ...params) => db.all(sql, params),
		get: (sql, ...params) => db.get(sql, params),
		close: () => db.close()
	};
}

const cases = [
	{
		id: 1,
		name: "bind + select-back",
		expect: shown(value),
		run: (t) => {
			const out = t.get("SELECT ? AS v", value);
			return { pass: out.v === value, actual: shown(out.v) };
		}
	},
	{
		id: 2,
		name: "insert/select round-trip",
		expect: `${shown(value)} sqlLen=1 type=text`,
		run: (t) => {
			t.run("CREATE TABLE t2 (id INTEGER PRIMARY KEY, v TEXT)");
			t.run("INSERT INTO t2 (v) VALUES (?)", value);
			// SQLite's own length() on TEXT counts characters up to the first NUL, so a correctly stored
			// "a\0b" gives 1 — the byte-truth checks are the string and hex() comparisons here and in 2b.
			const row = t.get("SELECT v, length(v) AS len, typeof(v) AS ty FROM t2 WHERE id = 1");
			const pass = row.v === value && hex(row.v) === valueHex && row.len === 1 && row.ty === "text";
			return { pass, actual: `${shown(row.v)} sqlLen=${row.len} type=${row.ty}` };
		}
	},
	{
		id: "2b",
		name: "stored bytes via hex()",
		expect: valueHex,
		run: (t) => {
			const row = t.get("SELECT hex(v) AS h FROM t2 WHERE id = 1");
			return { pass: row.h === valueHex, actual: row.h };
		}
	},
	{
		id: 3,
		name: "json_extract over \\u0000",
		expect: shown(value),
		run: (t) => {
			t.run("CREATE TABLE t3 (id INTEGER PRIMARY KEY, j TEXT)");
			t.run("INSERT INTO t3 (j) VALUES (?)", JSON.stringify({ k: value }));
			const row = t.get("SELECT json_extract(j, '$.k') AS v FROM t3 WHERE id = 1");
			return { pass: row.v === value, actual: shown(row.v) };
		}
	},
	{
		id: 4,
		name: "WHERE col = ? (NUL param)",
		expect: "1 row (id=1)",
		run: (t) => {
			t.run("CREATE TABLE t4 (id INTEGER PRIMARY KEY, v TEXT)");
			t.run("INSERT INTO t4 (v) VALUES (?)", value);
			t.run("INSERT INTO t4 (v) VALUES (?)", "plain");
			const rows = t.all("SELECT id FROM t4 WHERE v = ?", value);
			return { pass: rows.length === 1 && rows[0].id === 1, actual: `${rows.length} row(s) ids=[${rows.map((r) => r.id).join(",")}]` };
		}
		// A truncating engine can still pass 4 vacuously: both stored value and parameter shrink to "a",
		// so equality matches. 4b is the case that catches the difference.
	},
	{
		id: "4b",
		name: "distinct NUL values stay distinct",
		expect: "1 row (id=2)",
		run: (t) => {
			t.run("CREATE TABLE t4b (id INTEGER PRIMARY KEY, v TEXT)");
			t.run("INSERT INTO t4b (v) VALUES (?)", "a\0b");
			t.run("INSERT INTO t4b (v) VALUES (?)", "a\0c");
			const rows = t.all("SELECT id FROM t4b WHERE v = ?", "a\0c");
			return { pass: rows.length === 1 && rows[0].id === 2, actual: `${rows.length} row(s) ids=[${rows.map((r) => r.id).join(",")}]` };
		}
	},
	{
		id: 5,
		name: "keyed lookup (TEXT PRIMARY KEY)",
		expect: "4 correct hits",
		run: (t) => {
			t.run("CREATE TABLE t5 (k TEXT PRIMARY KEY, val TEXT)");
			for (let at = 0; at < keys.length; at++) t.run("INSERT INTO t5 (k, val) VALUES (?, ?)", keys[at], `val-${at}`);
			const found = keys.map((k, at) => {
				const row = t.get("SELECT val FROM t5 WHERE k = ?", k);
				return row === undefined ? "miss" : row.val === `val-${at}` ? "hit" : "WRONG-ROW";
			});
			return { pass: found.every((f) => f === "hit"), actual: found.join(",") };
		}
	},
	{
		id: 6,
		name: "keyed lookup (indexed column)",
		expect: "4 correct hits",
		run: (t) => {
			t.run("CREATE TABLE t6 (k TEXT, val TEXT)");
			t.run("CREATE INDEX idx_t6_k ON t6 (k)");
			for (let at = 0; at < keys.length; at++) t.run("INSERT INTO t6 (k, val) VALUES (?, ?)", keys[at], `val-${at}`);
			const found = keys.map((k, at) => {
				const row = t.get("SELECT val FROM t6 WHERE k = ?", k);
				return row === undefined ? "miss" : row.val === `val-${at}` ? "hit" : "WRONG-ROW";
			});
			return { pass: found.every((f) => f === "hit"), actual: found.join(",") };
		}
	},
	{
		id: 7,
		name: "NUL composed in SQL (char(0))",
		expect: `${shown(value)} sqlLen=1`,
		run: (t) => {
			t.run("CREATE TABLE t7 (id INTEGER PRIMARY KEY, v TEXT)");
			t.run("INSERT INTO t7 (v) VALUES ('a' || char(0) || 'b')");
			const row = t.get("SELECT v, length(v) AS len FROM t7 WHERE id = 1");
			const pass = row.v === value && hex(row.v) === valueHex && row.len === 1;
			return { pass, actual: `${shown(row.v)} sqlLen=${row.len}` };
		}
	}
];

const directory = mkdtempSync(join(tmpdir(), "probe-nul-text-"));
const engines = [
	{ name: "@cldmv/sqlite-wasm (this build)", open: openLibrary },
	...(nodeSqlite === undefined ? [] : [{ name: "node:sqlite (native)", open: openNodeSqlite }]),
	...(shippedDatabase === undefined ? [] : [{ name: "node-sqlite3-wasm", open: openShipped }])
];

const report = {};
try {
	for (const engine of engines) {
		const handle = await engine.open(directory);
		report[engine.name] = {};
		for (const item of cases) {
			try {
				const { pass, actual } = item.run(adapter(handle));
				report[engine.name][item.id] = { pass, actual };
			} catch (error) {
				report[engine.name][item.id] = { pass: false, actual: `THREW: ${error.message}` };
			}
		}
		handle.close();
	}

	const width = Math.max(...cases.map((item) => item.name.length));
	const columnWidth = Math.max(...engines.map((engine) => engine.name.length)) + 2;
	console.log(`\nNUL in TEXT — ${shown(value)} (expected everywhere: ${shown(value)}, stored bytes ${valueHex})\n`);
	console.log(`case`.padEnd(width + 2) + engines.map((engine) => engine.name.padEnd(columnWidth)).join(""));
	for (const item of cases) {
		const cells = engines.map((engine) => {
			const result = report[engine.name][item.id];
			return `${result.pass ? "PASS" : "FAIL"} ${result.actual}`.padEnd(columnWidth);
		});
		console.log(`${item.name}`.padEnd(width + 2) + cells.join(""));
	}
	console.log(`\nengines: ${engines.map((engine) => engine.name).join(" | ")}\n`);
	console.log(JSON.stringify(report, null, 1));
} finally {
	rmSync(directory, { recursive: true, force: true });
}

/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/node18/smoke.mjs
 *	@Date: 2026-12-04T23:12:19-08:00 (1796454739)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:17-08:00 (1795642217)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Smoke test for the built package on the oldest Node it supports (18, what nodejs-mobile runs). It is a
 * plain script with no test framework, because the framework needs a newer Node: run it with
 * `node tests/node18/smoke.mjs` under Node 18, or let `npm run test:node18` fetch one. It loads `dist/` through the ESM
 * entry (the CommonJS entry needs `require(esm)`, Node 20.19 or later).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import sqlite from "../../dist/index.mjs";

const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-node18-"));
try {
	// Memory: values, transactions and errors.
	const memory = await sqlite.open(":memory:");
	memory.execute("create table t (id integer primary key, v)");
	const insert = memory.prepare("insert into t (v) values (?)");
	memory.transaction(() => {
		for (const value of [1, 2.5, "text", null, 9007199254740993n, new Uint8Array([1, 2, 3])]) insert.run(value);
	})();
	assert.equal(memory.prepare("select count(*) from t").pluck.get(), 6);
	assert.equal(memory.prepare("select v from t where id = 5").pluck.get(), 9007199254740993n);
	assert.deepEqual(memory.prepare("select v from t where id = 6").pluck.get(), new Uint8Array([1, 2, 3]));
	assert.throws(() => memory.execute("select * from nope"), { code: "SQLITE_ERROR" });
	assert.ok(memory.prepare("select sqlite_version()").pluck.get().startsWith("3."));

	// User functions and the kind-aware ordering helper.
	memory.fn.scalar("kind_rank", sqlite.kinds.rank, { deterministic: true });
	assert.deepEqual(memory.prepare("select v from t order by kind_rank(v), v").pluck.all().slice(0, 1), [null]);
	memory.fn.aggregate("total", { start: 0, step: (sum, value) => sum + (typeof value === "number" ? value : 0) });
	assert.equal(memory.prepare("select total(v) from t").pluck.get(), 3.5);

	// A file in WAL mode: write, close, reopen, backup, serialize.
	const path = join(directory, "app.db");
	const db = await sqlite.open(path);
	assert.equal(db.pragma.get("journal_mode"), "wal");
	db.execute("create table n (a); insert into n values (1), (2), (3)");
	await db.backup(join(directory, "copy.db"));
	await db.close();
	const again = await sqlite.open(path);
	assert.equal(again.prepare("select sum(a) from n").pluck.get(), 6);
	assert.equal(again.prepare("pragma integrity_check").pluck.get(), "ok");
	await again.attach(join(directory, "copy.db"), "copy");
	assert.equal(again.prepare("select count(*) from copy.n").pluck.get(), 3);
	assert.equal(new TextDecoder().decode(again.serialize().subarray(0, 15)), "SQLite format 3");
	await again.close();

	// A second process can't take the lock while it is held (the owner lock needs only fs).
	const held = await sqlite.open(path);
	const other = spawnSync(process.execPath, [fileURLToPath(new URL("./lock-child.mjs", import.meta.url)), path], { encoding: "utf8" });
	assert.equal(other.status, 0, other.stderr);
	const outcome = JSON.parse(other.stdout.trim());
	assert.equal(outcome.code, "SQLITE_BUSY");
	assert.match(outcome.message, /is locked by another process/);
	await held.close();
	// Once the first process lets go, another one gets in.
	assert.deepEqual(
		JSON.parse(
			spawnSync(process.execPath, [fileURLToPath(new URL("./lock-child.mjs", import.meta.url)), path], { encoding: "utf8" }).stdout.trim()
		),
		{ opened: true }
	);
	await memory.close();
	console.log(`node18 smoke ok on ${process.version}`);
} finally {
	rmSync(directory, { recursive: true, force: true });
}

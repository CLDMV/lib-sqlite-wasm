/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/proxy.test.vitest.mjs
 *	@Date: 2026-12-05T16:42:12-08:00 (1796517732)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-05T16:53:09-08:00 (1796518389)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `db.proxy()` on the synchronous database: the result shapes match the worker client's, parameters bind
 * the same way and failures are `sqlite.error`.
 */
import { afterEach, describe, expect, it } from "vitest";
import sqlite from "../../src/index.mts";
import { connections } from "../../src/api/database.mts";
import { loadSqliteModule } from "../../src/core/loader.mts";
import { connect } from "../../src/worker/client.mts";
import { listen } from "../../src/worker/host.mts";

const module = await loadSqliteModule();
const closers = [];
let counter = 0;

afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

/** The same schema and rows in a synchronous database and in a client. */
async function pair() {
	const db = await sqlite.open(":memory:");
	const { port1, port2 } = new MessageChannel();
	listen(port2, { wasm: module });
	const client = await connect(port1, `proxy-parity-${process.pid}-${++counter}.db`, { storage: "memory" });
	closers.push(async () => {
		db.close();
		await client.close();
		port1.close();
		port2.close();
	});
	for (const side of [db.proxy, client.proxy]) {
		await side("create table t(a integer, b text)", [], "run");
		await side("insert into t values (?, ?), (?, ?)", [1, "x", 2, "y"], "run");
	}
	return { db, client };
}

describe("database.proxy", () => {
	it("is a function that works unbound", async () => {
		const { db } = await pair();
		const { proxy } = db;
		expect(typeof proxy).toBe("function");
		expect(await proxy("select 1", [], "get")).toEqual({ rows: [1] });
	});

	it.each([
		["run", "insert into t values (?, ?)", [3, "z"]],
		["all", "select a, b from t order by a", []],
		["values", "select a, b from t order by a", []],
		["get", "select a, b from t order by a", []],
		["get", "select a, b from t where a = ?", [99]],
		["all", "select a, b from t where a = ?", [99]]
	])("%s returns what the client returns (%s)", async (method, text, params) => {
		const { db, client } = await pair();
		const local = await db.proxy(text, params, method);
		const remote = await client.proxy(text, params, method);
		expect(local).toEqual(remote);
	});

	it("has the documented shapes", async () => {
		const { db } = await pair();
		expect(await db.proxy("insert into t values (?, ?)", [3, "z"], "run")).toEqual({ rows: [] });
		expect(await db.proxy("select a, b from t order by a", [], "all")).toEqual({
			rows: [
				[1, "x"],
				[2, "y"],
				[3, "z"]
			]
		});
		expect(await db.proxy("select a, b from t order by a", [], "values")).toEqual({
			rows: [
				[1, "x"],
				[2, "y"],
				[3, "z"]
			]
		});
		expect(await db.proxy("select a, b from t order by a", [], "get")).toEqual({ rows: [1, "x"] });
		expect(await db.proxy("select a, b from t where a = 42", [], "get")).toEqual({ rows: null });
		expect(await db.proxy("select a from t where a = 42", [], "all")).toEqual({ rows: [] });
	});

	it("binds the parameters in order, with blobs, null and bigint", async () => {
		const { db } = await pair();
		await db.proxy("create table v(a, b, c, d)", [], "run");
		await db.proxy("insert into v values (?, ?, ?, ?)", [1.5, null, new Uint8Array([1, 2]), 7n], "run");
		const { rows } = await db.proxy("select a, b, c, d from v", [], "get");
		expect(rows[0]).toBe(1.5);
		expect(rows[1]).toBeNull();
		expect([...rows[2]]).toEqual([1, 2]);
		expect(await db.proxy("select a from t where b = ? and a = ?", ["y", 2], "get")).toEqual({ rows: [2] });
	});

	it("rejects with sqlite.error, as the client does", async () => {
		const { db, client } = await pair();
		for (const method of ["run", "all", "values", "get"]) {
			const local = await db.proxy("select * from missing", [], method).catch((thrown) => thrown);
			const remote = await client.proxy("select * from missing", [], method).catch((thrown) => thrown);
			expect(local).toBeInstanceOf(sqlite.error);
			expect(remote).toBeInstanceOf(sqlite.error);
			expect(local.message).toBe(remote.message);
			expect(local.number).toBe(remote.number);
		}
		await db.proxy("create unique index t_a on t(a)", [], "run");
		await client.proxy("create unique index t_a on t(a)", [], "run");
		const local = await db.proxy("insert into t values (?, ?)", [1, "dup"], "run").catch((thrown) => thrown);
		const remote = await client.proxy("insert into t values (?, ?)", [1, "dup"], "run").catch((thrown) => thrown);
		expect(local).toBeInstanceOf(sqlite.error);
		expect(local.number).toBe(remote.number);
		expect(local.message).toBe(remote.message);
	});

	it("rejects usage errors with the client's class", async () => {
		const { db, client } = await pair();
		const local = await db.proxy("select 1; select 2", [], "all").catch((thrown) => thrown);
		const remote = await client.proxy("select 1; select 2", [], "all").catch((thrown) => thrown);
		expect(local).toBeInstanceOf(RangeError);
		expect(local).not.toBeInstanceOf(sqlite.error);
		expect(remote.name).toBe("RangeError");
		expect(local.message).toBe(remote.message);
	});

	it("rejects once the database is closed", async () => {
		const db = await sqlite.open(":memory:");
		db.close();
		await expect(db.proxy("select 1", [], "all")).rejects.toBeInstanceOf(sqlite.error);
	});

	it("leaves no statement open after a result or a failure while stepping", async () => {
		const { db } = await pair();
		const held = connections.get(db).statements;
		await db.proxy("select a from t", [], "all");
		expect(held.size).toBe(0);
		await db.proxy("create unique index t_a on t(a)", [], "run");
		await expect(db.proxy("insert into t values (?, ?)", [1, "dup"], "run")).rejects.toBeInstanceOf(sqlite.error);
		expect(held.size).toBe(0);
		await expect(db.proxy("select nope from t", [], "all")).rejects.toBeInstanceOf(sqlite.error);
		expect(held.size).toBe(0);
		expect(() => db.execute("drop table t")).not.toThrow();
	});
});

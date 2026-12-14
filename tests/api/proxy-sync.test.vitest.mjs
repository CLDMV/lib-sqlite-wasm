/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/proxy-sync.test.vitest.mjs
 *	@Date: 2026-12-14T00:00:00-08:00 (1797235200)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-14T00:00:00-08:00 (1797235200)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `db.proxy.sync()` on the synchronous database: the same rows as `await db.proxy()`, but returned (and
 * thrown) synchronously, so a caller can run BEGIN, its statements and COMMIT as one block.
 */
import { afterEach, describe, expect, it } from "vitest";
import { loadSqliteModule } from "../../src/core/loader.mts";
import { connect } from "../../src/worker/client.mts";
import { listen } from "../../src/worker/host.mts";
import { memory } from "./helpers.mjs";

const module = await loadSqliteModule();
const closers = [];
let counter = 0;

afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

async function seeded() {
	const db = await memory();
	closers.push(() => db.close());
	db.execute("create table t(a integer, b text); create table u(a integer, b text)");
	db.execute("insert into t values (1, 'x'), (2, 'y'); insert into u values (1, 'p'), (2, 'q')");
	return db;
}

describe("database.proxy.sync", () => {
	it.each([
		["all", "select a, b from t order by a", []],
		["all", "select a, b from t where a = ?", [99]],
		["values", "select a, b from t order by a", []],
		["get", "select a, b from t order by a", []],
		["get", "select a, b from t where a = ?", [99]],
		["run", "insert into t values (?, ?)", [3, "z"]],
		["all", "select t.a, u.a, t.b, u.b from t join u on t.a = u.a order by t.a", []],
		["get", "select t.a, u.a, t.b, u.b from t join u on t.a = u.a order by t.a", []]
	])("%s returns exactly what await db.proxy returns (%s)", async (method, text, params) => {
		const db = await seeded();
		const twin = await seeded();
		const sync = db.proxy.sync(text, params, method);
		expect(sync).not.toBeInstanceOf(Promise);
		expect(sync).toEqual(await twin.proxy(text, params, method));
	});

	it("keeps both columns of a join with two same-named columns", async () => {
		const db = await seeded();
		expect(db.proxy.sync("select t.a, u.a from t join u on t.a = u.a order by t.a", [], "all")).toEqual({
			rows: [
				[1, 1],
				[2, 2]
			]
		});
	});

	it("throws synchronously on a bad statement and does not return a promise", async () => {
		const db = await seeded();
		expect(() => db.proxy.sync("select * from missing", [], "all")).toThrow(/no such table: missing/);
		expect(() => db.proxy.sync("selec 1", [], "get")).toThrow();
		let result;
		try {
			result = db.proxy.sync("select * from missing", [], "all");
		} catch {
			result = "threw";
		}
		expect(result).toBe("threw");
	});

	it("throws before the next statement runs inside an open transaction, and ROLLBACK leaves no rows", async () => {
		const db = await seeded();
		const ran = [];
		const block = () => {
			db.proxy.sync("begin", [], "run");
			try {
				db.proxy.sync("insert into t values (?, ?)", [10, "a"], "run");
				ran.push("first");
				db.proxy.sync("insert into missing values (1)", [], "run");
				ran.push("second");
				db.proxy.sync("commit", [], "run");
			} catch (error) {
				db.proxy.sync("rollback", [], "run");
				throw error;
			}
		};
		expect(block).toThrow(/no such table: missing/);
		expect(ran).toEqual(["first"]);
		expect(db.proxy.sync("select a from t where a = 10", [], "all")).toEqual({ rows: [] });
		expect(db.info.transaction).toBe(false);
	});

	it("leaves db.proxy asynchronous and unchanged", async () => {
		const db = await seeded();
		const pending = db.proxy("select a from t order by a", [], "all");
		expect(pending).toBeInstanceOf(Promise);
		expect(await pending).toEqual({ rows: [[1], [2]] });
		const failing = db.proxy("select * from missing", [], "all");
		expect(failing).toBeInstanceOf(Promise);
		await expect(failing).rejects.toThrow(/no such table/);
	});

	it("is not on the worker client", async () => {
		const { port1, port2 } = new MessageChannel();
		listen(port2, { wasm: module });
		const client = await connect(port1, `proxy-sync-${process.pid}-${++counter}.db`, { storage: "memory" });
		closers.push(async () => {
			await client.close();
			port1.close();
			port2.close();
		});
		expect(typeof client.proxy).toBe("function");
		expect(client.proxy.sync).toBeUndefined();
	});
});

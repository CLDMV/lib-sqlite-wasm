/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/kind-fast-path.test.vitest.mjs
 *	@Date: 2026-12-04T23:35:31-08:00 (1796456131)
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
 * @fileoverview Proves the direct `kinds.rank` registration takes the fast path: the values marshalling the general path
 * goes through (`argumentValues` for the arguments, `setResult` for the result) is counted, and a registered
 * `kinds.rank` must not touch it, while a wrapper around it must.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { memory, sqlite } from "./helpers.mjs";

const { counts } = vi.hoisted(() => ({ counts: { arguments: 0, results: 0 } }));

vi.mock("../../src/api/values.mts", async (original) => {
	const real = await original();
	return {
		...real,
		argumentValues: (...args) => (counts.arguments++, real.argumentValues(...args)),
		setResult: (...args) => (counts.results++, real.setResult(...args))
	};
});

afterEach(() => {
	counts.arguments = 0;
	counts.results = 0;
});

/** A table of mixed values, with one function registered under `kind_rank`. */
async function table(callback) {
	const db = await memory();
	db.execute("create table t (v)");
	db.prepare("insert into t values (?)").run("text");
	db.prepare("insert into t values (?)").run(3);
	db.prepare("insert into t values (?)").run(null);
	counts.arguments = 0;
	counts.results = 0;
	db.fn.scalar("kind_rank", callback, { deterministic: true });
	return db;
}

describe("kinds.rank registered directly", () => {
	it("is answered without marshalling the argument or the result", async () => {
		const db = await table(sqlite.kinds.rank);
		expect(db.prepare("select kind_rank(v) from t order by 1").pluck.all()).toEqual([0, 1, 2]);
		expect(counts).toEqual({ arguments: 0, results: 0 });
		db.close();
	});

	it("goes through the marshalling when wrapped (so the counters do see that path)", async () => {
		const db = await table((value) => sqlite.kinds.rank(value));
		expect(db.prepare("select kind_rank(v) from t order by 1").pluck.all()).toEqual([0, 1, 2]);
		expect(counts.arguments).toBeGreaterThanOrEqual(3);
		expect(counts.results).toBeGreaterThanOrEqual(3);
		db.close();
	});
});

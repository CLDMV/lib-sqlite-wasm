/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/kind.test.vitest.mjs
 *	@Date: 2026-12-04T07:48:03-08:00 (1796399283)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-04T07:48:03-08:00 (1796399283)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

import { describe, expect, it } from "vitest";
import { memory, thrown } from "./helpers.mjs";
import sqlite, { kinds } from "../../src/index.mts";

describe("kinds.rank (direct)", () => {
	it("ranks each storage class", () => {
		expect(sqlite.kinds).toBe(kinds);
		expect(kinds.rank(null)).toBe(0);
		expect(kinds.rank(undefined)).toBe(0);
		expect(kinds.rank(0)).toBe(1);
		expect(kinds.rank(-2.5)).toBe(1);
		expect(kinds.rank(2n ** 62n)).toBe(1);
		expect(kinds.rank(true)).toBe(1);
		expect(kinds.rank(false)).toBe(1);
		expect(kinds.rank("")).toBe(2);
		expect(kinds.rank("text")).toBe(2);
		expect(kinds.rank(new Uint8Array([1, 2]))).toBe(3);
		expect(kinds.rank(new Uint8Array(0))).toBe(3);
	});

	it("rejects values that have no rank", () => {
		expect(() => kinds.rank(new Date())).toThrow(/cannot rank a Date/);
		expect(() => kinds.rank({})).toThrow(/cannot rank an object \(\[object Object\]\)/);
		expect(() => kinds.rank([])).toThrow(/cannot rank an object/);
		expect(() => kinds.rank(Symbol("x"))).toThrow(/cannot rank a symbol/);
		expect(() => kinds.rank(() => 1)).toThrow(/cannot rank a function/);
	});
});

describe("kind_rank (as a user function)", () => {
	/** Opens a database with `kind_rank` registered. */
	async function ranked() {
		const db = await memory();
		db.fn.scalar("kind_rank", sqlite.kinds.rank, { deterministic: true });
		return db;
	}

	it("orders a mixed typed column with the recipe", async () => {
		const db = await ranked();
		db.execute("create table t (v); insert into t values (x'0102'), ('z'), (2.5), (null), (10), ('A'), (2), (x''), ('a'), (-3)");
		expect(db.prepare("select v from t order by kind_rank(v), v").raw.all()).toEqual([
			[null],
			[-3],
			[2],
			[2.5],
			[10],
			["A"],
			["a"],
			["z"],
			[new Uint8Array()],
			[new Uint8Array([1, 2])]
		]);
		db.close();
	});

	it("matches native ordering on a typed column, in both directions", async () => {
		const db = await ranked();
		db.execute("create table t (v); insert into t values (x'01'), ('b'), (3), (null), ('a'), (1.5), (x'00')");
		const ascending = db.prepare("select v from t order by v").raw.all();
		expect(db.prepare("select v from t order by kind_rank(v), v").raw.all()).toEqual(ascending);
		const descending = db.prepare("select v from t order by v desc").raw.all();
		expect(db.prepare("select v from t order by kind_rank(v) desc, v desc").raw.all()).toEqual(descending);
		db.close();
	});

	it("keeps the kinds fixed while the values run the other way", async () => {
		const db = await ranked();
		db.execute("create table t (v); insert into t values (5), ('b'), (1), ('a'), (3)");
		// Kinds ascending, values descending inside each kind.
		expect(db.prepare("select v from t order by kind_rank(v), v desc").pluck.all()).toEqual([5, 3, 1, "b", "a"]);
		db.close();
	});

	it("orders JSON-stored values through json_extract, booleans with the numbers", async () => {
		const db = await ranked();
		db.execute(
			// JSON null, booleans, numbers, strings and nested values, stored as JSON text.
			`create table t (v); insert into t values
				('"zebra"'), ('true'), ('null'), ('3.5'), ('false'), ('12'), ('"apple"'), ('1'), ('{"a": 1}'), ('[1, 2]')`
		);
		const recipe = "select json_extract(v, '$') as v from t order by kind_rank(json_extract(v, '$')), json_extract(v, '$')";
		expect(db.prepare(recipe).raw.all()).toEqual([[null], [0], [1], [1], [3.5], [12], ["[1,2]"], ["apple"], ["zebra"], ['{"a":1}']]);
		// JSON true and the number 1 both rank with the numbers; the value breaks the tie.
		expect(
			db
				.prepare(
					"select json_extract(v, '$') from t where v in ('true', '1') order by kind_rank(json_extract(v, '$')), json_extract(v, '$')"
				)
				.pluck.all()
		).toEqual([1, 1]);
		// The native extraction order agrees, because json_extract already maps booleans to 1 and 0.
		expect(db.prepare("select json_extract(v, '$') as v from t order by json_extract(v, '$')").raw.all()).toEqual(
			db.prepare(recipe).raw.all()
		);
		db.close();
	});

	it("is deterministic, so SQLite accepts it in indexes and expressions", async () => {
		const db = await ranked();
		db.execute("create table t (v); insert into t values (2), ('a'), (null)");
		db.execute("create index i on t (kind_rank(v))");
		expect(db.prepare("select v from t where kind_rank(v) = 1 order by v").pluck.all()).toEqual([2]);
		expect(db.prepare("select kind_rank(v) + 1 from t order by 1").pluck.all()).toEqual([1, 2, 3]);
		db.close();
	});

	it("stays opt-in: the default surface has no kind_rank", async () => {
		const db = await memory();
		db.execute("create table t (v); insert into t values (1), ('a'), (null)");
		expect(() => db.prepare("select v from t order by kind_rank(v)").all()).toThrow(/no such function: kind_rank/);
		// And nothing about the default path changed: native ordering on a typed column stands on its own.
		expect(db.prepare("select v from t order by v").pluck.all()).toEqual([null, 1, "a"]);
		db.close();
	});

	it("rethrows what the callback throws", async () => {
		const db = await ranked();
		db.execute("create table t (v); insert into t values (null)");
		// A JSON object can't reach the function through SQL, so drive the failure through a registered alias instead.
		db.fn.scalar("bad_rank", (value) => sqlite.kinds.rank(value ?? new Date()));
		const failure = thrown(() => db.prepare("select bad_rank(v) from t").get());
		expect(failure).toBeInstanceOf(TypeError);
		expect(failure.message).toMatch(/cannot rank a Date/);
		// The connection is fine afterwards.
		expect(db.prepare("select 1").pluck.get()).toBe(1);
		db.close();
	});
});

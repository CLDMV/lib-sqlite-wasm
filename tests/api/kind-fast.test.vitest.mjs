/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/kind-fast.test.vitest.mjs
 *	@Date: 2026-12-04T23:03:11-08:00 (1796454191)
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
 * @fileoverview The faster routes to kind-aware ordering: `kinds.rank` registered directly answers from the stored
 * value's storage class, and `kinds.sql()` is the same ranking as SQL. Both must rank exactly as the general path does,
 * and the expression index only the SQL form can carry under `trusted_schema = OFF`.
 */
import { describe, expect, it } from "vitest";
import { memory, sqlite, thrown } from "./helpers.mjs";

/** One value of every storage class, plus values that reach SQL through JSON and through binding. */
const SAMPLES = [null, 0, 1, -7, 2.5, 9007199254740993n, "", "text", new Uint8Array([1, 2, 3]), new Uint8Array(0), true, false, Number.NaN];

/** A database with the same function registered three ways: directly, through a wrapper, and not at all (SQL). */
async function ranked() {
	const db = await memory();
	db.fn.scalar("kind_rank", sqlite.kinds.rank, { deterministic: true });
	db.fn.scalar("kind_rank_generic", (value) => sqlite.kinds.rank(value), { deterministic: true });
	db.execute("create table t (id integer primary key, v)");
	const insert = db.prepare("insert into t (v) values (?)");
	for (const sample of SAMPLES) insert.run(sample);
	insert.close();
	return db;
}

describe("kinds.rank registered directly", () => {
	it("ranks every stored value exactly as the general path does", async () => {
		const db = await ranked();
		const direct = db.prepare("select kind_rank(v) as r from t order by id").pluck.all();
		const general = db.prepare("select kind_rank_generic(v) as r from t order by id").pluck.all();
		expect(direct).toEqual(general);
		// Booleans rank as numbers, NaN is stored as NULL, and every kind is covered.
		expect(direct).toEqual([0, 1, 1, 1, 1, 1, 2, 2, 3, 3, 1, 1, 0]);
		db.close();
	});

	it("ranks values that come from JSON the same way", async () => {
		const db = await memory();
		db.fn.scalar("kind_rank", sqlite.kinds.rank, { deterministic: true });
		const json = ["null", "true", "false", "3", "2.5", '"s"', '{"a":1}', "[1]"];
		const ranks = json.map((text) => db.prepare("select kind_rank(json_extract(?, '$'))").pluck.get(text));
		expect(ranks).toEqual([0, 1, 1, 1, 1, 2, 2, 2]);
		db.close();
	});

	it("returns an INTEGER, calls with no argument as NULL, and reads only the first argument", async () => {
		const db = await memory();
		db.fn.scalar("rank0", sqlite.kinds.rank, { variadic: true });
		expect(db.prepare("select typeof(rank0('x'))").pluck.get()).toBe("integer");
		expect(db.prepare("select rank0()").pluck.get()).toBe(0);
		expect(db.prepare("select rank0('x', 1, null)").pluck.get()).toBe(2);
		db.close();
	});

	it("is a plain registration otherwise: another function of the same name and arity replaces it", async () => {
		const db = await memory();
		db.fn.scalar("kind_rank", sqlite.kinds.rank);
		db.fn.scalar("kind_rank", (_) => 42);
		expect(db.prepare("select kind_rank('x')").pluck.get()).toBe(42);
		db.close();
	});
});

describe("kinds.sql()", () => {
	it("ranks like kinds.rank for every stored value", async () => {
		const db = await ranked();
		const sql = db.prepare(`select ${sqlite.kinds.sql("v")} as r from t order by id`).pluck.all();
		expect(sql).toEqual(db.prepare("select kind_rank_generic(v) as r from t order by id").pluck.all());
		db.close();
	});

	it("orders like the function, in every direction of the recipe", async () => {
		const db = await ranked();
		const rows = (rank, direction) => db.prepare(`select id from t order by ${rank} ${direction}, v ${direction}`).pluck.all();
		for (const direction of ["asc", "desc"]) {
			expect(rows(sqlite.kinds.sql("v"), direction)).toEqual(rows("kind_rank(v)", direction));
		}
		const mixed = (rank) => db.prepare(`select id from t order by ${rank}, v desc`).pluck.all();
		expect(mixed(sqlite.kinds.sql("v"))).toEqual(mixed("kind_rank(v)"));
		db.close();
	});

	it("takes any expression, json_extract included", async () => {
		const db = await memory();
		const sql = sqlite.kinds.sql("json_extract(v, '$')");
		const ranks = ["null", "true", "7", '"s"', "[1]"].map((text) => db.prepare(`select ${sql} from (select ? as v)`).pluck.get(text));
		expect(ranks).toEqual([0, 1, 1, 2, 2]);
		db.close();
	});

	it("refuses anything but a non-empty string", () => {
		for (const input of [undefined, null, 5, "", "   ", {}]) expect(() => sqlite.kinds.sql(input)).toThrow(TypeError);
	});
});

describe("an index on the rank", () => {
	it("on the SQL form works with trusted_schema off, and orders from the index", async () => {
		const db = await memory();
		db.pragma.set("trusted_schema", 0);
		db.execute("create table t (id integer primary key, v)");
		db.execute(`create index t_rank on t (${sqlite.kinds.sql("v")}, v)`);
		db.execute("insert into t (v) values (1), ('a'), (null), (x'00'), (2.5)");
		const plan = db.prepare(`explain query plan select id from t order by ${sqlite.kinds.sql("v")}, v`).all();
		expect(plan.map((row) => row.detail).join(" ")).toMatch(/USING (COVERING )?INDEX t_rank/);
		expect(plan.map((row) => row.detail).join(" ")).not.toMatch(/TEMP B-TREE/);
		db.close();
	});

	it("on the registered function is refused as unsafe once trusted_schema is off (it isn't SQLITE_INNOCUOUS)", async () => {
		const db = await memory();
		db.fn.scalar("kind_rank", sqlite.kinds.rank, { deterministic: true });
		db.execute("create table t (id integer primary key, v)");
		db.pragma.set("trusted_schema", 0);
		const failure = thrown(() => db.execute("create index t_rank on t (kind_rank(v))"));
		expect(failure.message).toMatch(/unsafe use of kind_rank/);
		db.close();
	});

	it("on the registered function is accepted and used while trusted_schema is on", async () => {
		const db = await memory();
		db.fn.scalar("kind_rank", sqlite.kinds.rank, { deterministic: true });
		db.execute("create table t (id integer primary key, v)");
		db.pragma.set("trusted_schema", 1);
		db.execute("create index t_rank on t (kind_rank(v), v)");
		db.execute("insert into t (v) values (1), ('a'), (null)");
		const plan = db.prepare("explain query plan select id from t order by kind_rank(v), v").all();
		expect(plan.map((row) => row.detail).join(" ")).toMatch(/INDEX t_rank/);
		db.close();
	});
});

/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/drizzle/v1.test.vitest.mjs
 *	@Date: 2026-12-07T18:48:39-08:00 (1796698119)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-07T18:55:52-08:00 (1796698552)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The wrapper on drizzle-orm 1.0. The 1.0 line is installed next to 0.45 under the `drizzle-orm-v1`
 * alias, and every `drizzle-orm/*` module src/drizzle.mts imports is mocked with its 1.0 counterpart, so the wrapper
 * runs against 1.0 exactly as it would with 1.0 installed as `drizzle-orm`. The checks both lines share
 * (./lines.mjs), then what is particular to 1.0: `relations`, the rejected 0.45 options, batches, nested and
 * `behavior` transactions, `run()` results, logging, `bytes()` and migrations in both bundled shapes.
 */
import * as orm from "drizzle-orm-v1";
import * as core from "drizzle-orm-v1/sqlite-core";
import { describe, expect, it, vi } from "vitest";
import { bytes, drizzle, migrate } from "../../src/drizzle.mts";
import { bundled } from "./fixtures/data.mjs";
import { defineLine, local, remote } from "./lines.mjs";

vi.mock("drizzle-orm/better-sqlite3/session", () => import("drizzle-orm-v1/better-sqlite3/session"));
vi.mock("drizzle-orm/logger", () => import("drizzle-orm-v1/logger"));
vi.mock("drizzle-orm/relations", () => import("drizzle-orm-v1/relations"));
vi.mock("drizzle-orm/sqlite-core", () => import("drizzle-orm-v1/sqlite-core"));
vi.mock("drizzle-orm/sqlite-proxy", () => import("drizzle-orm-v1/sqlite-proxy"));

const { asc, defineRelations, sql } = orm;
const { integer, sqliteTable, text } = core;

describe("the drizzle-orm-v1 alias", () => {
	it("is the 1.0 line (peer.test.vitest.mjs checks the version in the lockfile)", () => {
		expect(core.SQLiteAsyncDatabase).toBeTypeOf("function");
		expect(core.BaseSQLiteDatabase).toBeUndefined();
	});
});

defineLine({ name: "drizzle-orm 1.0", orm, core, options: (tables) => ({ relations: defineRelations(tables) }) });

const users = sqliteTable("users", {
	id: integer("id").primaryKey(),
	name: text("name").notNull().unique(),
	thumb: bytes("thumb")
});
const posts = sqliteTable("posts", {
	id: integer("id").primaryKey(),
	author: integer("author")
		.notNull()
		.references(() => users.id),
	title: text("title").notNull()
});
const relations = defineRelations({ users, posts }, (r) => ({
	users: { posts: r.many.posts() },
	posts: { writer: r.one.users({ from: r.posts.author, to: r.users.id }) }
}));
const tables = [
	sql`create table users (id integer primary key, name text not null unique, thumb blob)`,
	sql`create table posts (id integer primary key, author integer not null references users(id), title text not null)`
];

for (const [kind, open, sync] of [
	["a synchronous database", local, true],
	["a worker client", remote, false]
]) {
	describe(`drizzle-orm 1.0 on ${kind}`, () => {
		/** Opens a database with the users and posts tables. */
		async function start(options = { relations }) {
			const raw = await open();
			const db = drizzle(raw, options);
			for (const statement of tables) await db.run(statement);
			return { raw, db };
		}

		/** Inserts two users and three posts. */
		async function seed(db) {
			await db
				.insert(users)
				.values([{ name: "ada" }, { name: "bob" }])
				.run();
			await db
				.insert(posts)
				.values([
					{ author: 1, title: "first" },
					{ author: 1, title: "second" },
					{ author: 2, title: "third" }
				])
				.run();
		}

		it("runs relational queries with `relations`", async () => {
			const { db } = await start();
			await seed(db);
			const found = await db.query.users.findMany({ with: { posts: { orderBy: { id: "asc" } } }, orderBy: { id: "asc" } });
			expect(found.map((user) => [user.name, user.posts.map((post) => post.title)])).toEqual([
				["ada", ["first", "second"]],
				["bob", ["third"]]
			]);
			const one = await db.query.posts.findFirst({ where: { title: "third" }, with: { writer: true } });
			expect(one).toMatchObject({ title: "third", writer: { name: "bob" } });
		});

		it("works without options, with no relational queries", async () => {
			const raw = await open();
			const db = drizzle(raw);
			await db.run(sql`create table t (a integer)`);
			await db.run(sql`insert into t values (1)`);
			expect(await db.all(sql`select a from t`)).toEqual([{ a: 1 }]);
			expect(await db.get(sql`select a from t`)).toEqual({ a: 1 });
			expect(await db.values(sql`select a from t`)).toEqual([[1]]);
			expect(db.query).toEqual({});
		});

		it("rejects 0.45's `schema` and `casing` options", async () => {
			const raw = await open();
			expect(() => drizzle(raw, { schema: { users } })).toThrow(/takes `relations`/);
			expect(() => drizzle(raw, { casing: "snake_case" })).toThrow(/no `casing` option/);
		});

		it("returns the changes and the rowid from run()", async () => {
			const { db } = await start();
			expect(await db.insert(users).values({ name: "ada" }).run()).toEqual({ changes: 1, lastInsertRowid: 1 });
			expect(await db.update(users).set({ name: "ada l" }).run()).toEqual({ changes: 1, lastInsertRowid: 1 });
		});

		it("stores bytes() columns as plain Uint8Array", async () => {
			const { db } = await start();
			await db
				.insert(users)
				.values({ name: "ada", thumb: new Uint8Array([0, 1, 255]) })
				.run();
			const row = await db.select({ thumb: users.thumb }).from(users).get();
			expect(row.thumb).toBeInstanceOf(Uint8Array);
			expect([...row.thumb]).toEqual([0, 1, 255]);
		});

		it("nests transactions: a failed inner one undoes only itself", async () => {
			const { db } = await start();
			const outcome = await (sync
				? db.transaction((tx) => {
						tx.insert(users).values({ name: "outer" }).run();
						try {
							tx.transaction((inner) => {
								inner.insert(users).values({ name: "inner" }).run();
								throw new Error("inner failed");
							});
						} catch (thrown) {
							return thrown.message;
						}
					})
				: db.transaction(async (tx) => {
						await tx.insert(users).values({ name: "outer" }).run();
						try {
							await tx.transaction(async (inner) => {
								await inner.insert(users).values({ name: "inner" }).run();
								throw new Error("inner failed");
							});
						} catch (thrown) {
							return thrown.message;
						}
					}));
			expect(outcome).toBe("inner failed");
			expect((await db.select({ name: users.name }).from(users).all()).map((row) => row.name)).toEqual(["outer"]);
		});

		it("takes a transaction behavior, and refuses `concurrent`", async () => {
			const { db } = await start();
			const body = sync
				? (tx) => tx.insert(users).values({ name: "ada" }).run()
				: async (tx) => {
						await tx.insert(users).values({ name: "ada" }).run();
					};
			await db.transaction(body, { behavior: "immediate" });
			expect(await db.$count(users)).toBe(1);
			const refused = await Promise.resolve()
				.then(() => db.transaction(body, { behavior: "concurrent" }))
				.catch((thrown) => thrown);
			expect(refused.message).toMatch(/Concurrent transactions are not supported/);
			expect(await db.$count(users)).toBe(1);
		});

		it("logs queries when logger is true, a custom logger when given one, and nothing for false", async () => {
			const raw = await open();
			const log = vi.spyOn(console, "log").mockImplementation(() => {});
			try {
				await drizzle(raw, { logger: true }).all(sql`select 1`);
				expect(log).toHaveBeenCalledWith(expect.stringContaining("Query: select 1"));
				log.mockClear();
				const queries = [];
				await drizzle(raw, { logger: { logQuery: (query, params) => queries.push([query, params]) } }).all(sql`select ${7} as n`);
				expect(queries).toEqual([["select ? as n", [7]]]);
				await drizzle(raw, { logger: false }).all(sql`select 1`);
				expect(log).not.toHaveBeenCalled();
			} finally {
				log.mockRestore();
			}
		});

		it("migrates drizzle-kit 0.x bundles (`{ journal, migrations }`), only what is pending", async () => {
			const raw = await open();
			const db = drizzle(raw);
			const first = { journal: { entries: bundled.journal.entries.slice(0, 1) }, migrations: bundled.migrations };
			const applied = migrate(db, first);
			if (sync) expect(applied).toBeUndefined();
			else expect(applied).toBeInstanceOf(Promise);
			await applied;
			const columns = async () => (await db.values(sql`select name from pragma_table_info('posts') order by cid`)).map(([name]) => name);
			expect(await columns()).not.toContain("published");
			await migrate(db, bundled);
			await migrate(db, bundled);
			expect(await columns()).toContain("published");
			expect(await db.values(sql`select name from __drizzle_migrations order by id`)).toEqual(
				bundled.journal.entries.map((entry) => [entry.tag])
			);
		});

		it("migrates drizzle-kit 1.0 bundles (`{ migrations }` keyed by folder name), in key order", async () => {
			const raw = await open();
			const db = drizzle(raw);
			const migrations = {
				"20250102000000_second": "alter table things add column label text;",
				"20250101000000_first":
					"create table things (id integer primary key);\n--> statement-breakpoint\ncreate index things_id on things (id);"
			};
			await migrate(db, { migrations });
			await migrate(db, { migrations });
			expect(await db.values(sql`select name, created_at from __drizzle_migrations order by id`)).toEqual([
				["20250101000000_first", Date.UTC(2025, 0, 1)],
				["20250102000000_second", Date.UTC(2025, 0, 2)]
			]);
			expect(await db.values(sql`select name from pragma_table_info('things') order by cid`)).toEqual([["id"], ["label"]]);
			expect(() => migrate(db, { migrations: { m0000: "select 1;" } })).toThrow(/m0000 doesn't start with a YYYYMMDDHHMMSS timestamp/);
		});
	});
}

describe("drizzle-orm 1.0 on a worker client: batches", () => {
	it("runs a batch as one client transaction and returns each result in shape", async () => {
		const raw = await remote();
		const db = drizzle(raw, { relations });
		for (const statement of tables) await db.run(statement);
		const transaction = vi.spyOn(raw, "transaction");
		const [inserted, listed, one, none, found] = await db.batch([
			db.insert(users).values([{ name: "ada" }, { name: "bob" }]),
			db.select({ name: users.name }).from(users).orderBy(asc(users.id)),
			db.get(sql`select id, name from users where id = ${2}`),
			db.query.users.findFirst({ where: { id: 9 } }),
			db.query.users.findFirst({ where: { name: "ada" } })
		]);
		expect(transaction).toHaveBeenCalledTimes(1);
		expect(inserted).toEqual({ changes: 2, lastInsertRowid: 2 });
		expect(listed).toEqual([{ name: "ada" }, { name: "bob" }]);
		expect(one).toEqual({ id: 2, name: "bob" });
		expect(none).toBeUndefined();
		expect(found).toMatchObject({ id: 1, name: "ada" });
	});

	it("rolls the whole batch back when one query fails", async () => {
		const raw = await remote();
		const db = drizzle(raw, { relations });
		for (const statement of tables) await db.run(statement);
		const failure = await db
			.batch([db.insert(users).values({ name: "ada" }), db.insert(users).values({ name: "ada" })])
			.catch((thrown) => thrown);
		expect(failure.message).toMatch(/UNIQUE/);
		expect(await db.$count(users)).toBe(0);
	});
});

/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/drizzle/database-proxy.test.vitest.mjs
 *	@Date: 2026-12-05T16:42:12-08:00 (1796517732)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-05T16:53:10-08:00 (1796518390)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `drizzle(db.proxy)` from `drizzle-orm/sqlite-proxy` over a synchronous database, and `drizzle(database)`
 * staying synchronous now that the database has `proxy` too.
 */
import { eq } from "drizzle-orm";
import { drizzle as proxied } from "drizzle-orm/sqlite-proxy";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, describe, expect, it } from "vitest";
import sqlite from "../../src/index.mts";
import { drizzle } from "../../src/drizzle.mts";

const users = sqliteTable("users", { id: integer("id").primaryKey({ autoIncrement: true }), name: text("name").notNull() });
const posts = sqliteTable("posts", {
	id: integer("id").primaryKey({ autoIncrement: true }),
	author: integer("author").notNull(),
	title: text("title").notNull()
});

const opened = [];
afterEach(() => {
	for (const db of opened.splice(0)) db.close();
});

/** A database with both tables created. */
async function open() {
	const db = await sqlite.open(":memory:");
	opened.push(db);
	db.execute("create table users (id integer primary key autoincrement, name text not null)");
	db.execute("create table posts (id integer primary key autoincrement, author integer not null, title text not null)");
	return db;
}

describe("drizzle(db.proxy)", () => {
	it("selects, inserts and gets through sqlite-proxy", async () => {
		const db = await open();
		const orm = proxied(db.proxy);
		await orm.insert(users).values([{ name: "ada" }, { name: "grace" }]);
		expect(await orm.select().from(users).orderBy(users.id)).toEqual([
			{ id: 1, name: "ada" },
			{ id: 2, name: "grace" }
		]);
		expect(await orm.select().from(users).where(eq(users.name, "grace")).get()).toEqual({ id: 2, name: "grace" });
		expect(await orm.select().from(users).where(eq(users.name, "nobody")).get()).toBeUndefined();
	});

	it("keeps both columns of a join that share a name", async () => {
		const db = await open();
		const orm = proxied(db.proxy);
		await orm.insert(users).values({ name: "ada" });
		await orm.insert(posts).values([
			{ author: 1, title: "one" },
			{ author: 1, title: "two" }
		]);
		const rows = await orm.select().from(users).innerJoin(posts, eq(posts.author, users.id)).orderBy(posts.id);
		expect(rows).toEqual([
			{ users: { id: 1, name: "ada" }, posts: { id: 1, author: 1, title: "one" } },
			{ users: { id: 1, name: "ada" }, posts: { id: 2, author: 1, title: "two" } }
		]);
	});
});

describe("sqlite-proxy transaction() over db.proxy", () => {
	const wrap = (db) => proxied((sql, params, method) => db.proxy(sql, params, method));

	it("commits, with awaits between statements", async () => {
		const db = await open();
		const orm = wrap(db);
		await orm.transaction(async (tx) => {
			await tx.insert(users).values({ name: "ada" });
			expect(db.info.transaction).toBe(true);
			await tx.insert(users).values({ name: "grace" });
		});
		expect(db.info.transaction).toBe(false);
		expect(await orm.select().from(users).orderBy(users.id)).toEqual([
			{ id: 1, name: "ada" },
			{ id: 2, name: "grace" }
		]);
	});

	it("rolls back when the callback throws partway through", async () => {
		const db = await open();
		const orm = wrap(db);
		await orm.insert(users).values({ name: "before" });
		await expect(
			orm.transaction(async (tx) => {
				await tx.insert(users).values({ name: "ada" });
				await tx.insert(users).values({ name: "grace" });
				throw new Error("stop");
			})
		).rejects.toThrow("stop");
		expect(db.info.transaction).toBe(false);
		expect(await orm.select().from(users)).toEqual([{ id: 1, name: "before" }]);
	});
});

describe("drizzle(database)", () => {
	it("still uses the synchronous better-sqlite3 session", async () => {
		const db = await open();
		const orm = drizzle(db);
		const inserted = orm.insert(users).values({ name: "ada" }).run();
		expect(inserted).not.toBeInstanceOf(Promise);
		const rows = orm.select().from(users).all();
		expect(rows).not.toBeInstanceOf(Promise);
		expect(rows).toEqual([{ id: 1, name: "ada" }]);
		expect(orm.select().from(users).get()).toEqual({ id: 1, name: "ada" });
		expect(orm.transaction((tx) => tx.select().from(users).all())).toEqual([{ id: 1, name: "ada" }]);
		expect(orm.$client).toBe(db);
	});
});

/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/drizzle/lines.mjs
 *	@Date: 2026-12-07T18:47:53-08:00 (1796698073)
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
 * @fileoverview The checks both drizzle-orm lines run (0.45 in v045.test.vitest.mjs, 1.0 in v1.test.vitest.mjs): open
 * a synchronous database and a worker client, query them, run transactions that commit and roll back, and fail
 * cleanly. Each line passes its own drizzle-orm modules, since the two can't be loaded under one name in one file.
 */
import { afterEach, describe, expect, it } from "vitest";
import sqlite from "../../src/index.mts";
import { drizzle } from "../../src/drizzle.mts";
import { loadSqliteModule } from "../../src/core/loader.mts";
import { connect } from "../../src/worker/client.mts";
import { listen } from "../../src/worker/host.mts";

const module = await loadSqliteModule();
let counter = 0;
const closers = [];

afterEach(async () => {
	for (const close of closers.splice(0)) await close();
});

/** A fresh in-memory synchronous database. */
export async function local() {
	const raw = await sqlite.open(`drizzle-line-${process.pid}-${++counter}.db`, { storage: "memory" });
	closers.push(() => raw.close());
	return raw;
}

/** A fresh in-memory database behind a worker client (the host runs behind a MessageChannel). */
export async function remote() {
	const { port1, port2 } = new MessageChannel();
	listen(port2, { wasm: module });
	const raw = await connect(port1, `drizzle-line-remote-${process.pid}-${++counter}.db`, { storage: "memory" });
	closers.push(async () => {
		await raw.close();
		port1.close();
		port2.close();
	});
	return raw;
}

/**
 * Registers the shared checks. `orm` is the line's `drizzle-orm` root module and `core` its `drizzle-orm/sqlite-core`;
 * `options(tables)` gives the wrapper options that enable `db.query` on that line.
 */
export function defineLine({ name, orm, core, options }) {
	const { count, eq, sql } = orm;
	const users = core.sqliteTable("users", {
		id: core.integer("id").primaryKey(),
		name: core.text("name").notNull().unique()
	});
	const setup = sql`create table users (id integer primary key, name text not null unique)`;

	for (const [kind, open, sync] of [
		["a synchronous database", local, true],
		["a worker client", remote, false]
	]) {
		describe(`${name}: ${kind}`, () => {
			/** Opens a database, wraps it and creates the table. */
			async function start() {
				const raw = await open();
				const db = drizzle(raw, options({ users }));
				await db.run(setup);
				return { raw, db };
			}

			it("opens: the Drizzle database keeps the connection on $client", async () => {
				const { raw, db } = await start();
				expect(db.$client).toBe(raw);
				expect(typeof db.select).toBe("function");
				expect(db.query.users).toBeDefined();
			});

			it("queries: inserts, selects, updates and deletes", async () => {
				const { db } = await start();
				await db
					.insert(users)
					.values([{ name: "ada" }, { name: "bob" }])
					.run();
				expect(await db.select().from(users).orderBy(users.id).all()).toEqual([
					{ id: 1, name: "ada" },
					{ id: 2, name: "bob" }
				]);
				expect(await db.select({ name: users.name }).from(users).where(eq(users.id, 2)).get()).toEqual({ name: "bob" });
				expect(await db.select().from(users).where(eq(users.id, 9)).get()).toBeUndefined();
				await db.update(users).set({ name: "ada l" }).where(eq(users.id, 1)).run();
				const [removed] = await db.delete(users).where(eq(users.id, 2)).returning().all();
				expect(removed).toEqual({ id: 2, name: "bob" });
				expect(await db.select({ n: count() }).from(users).get()).toEqual({ n: 1 });
				expect(await db.values(sql`select id, name from users`)).toEqual([[1, "ada l"]]);
			});

			it("transactions: commit what the callback did and return its result", async () => {
				const { db } = await start();
				const value = await (sync
					? db.transaction((tx) => {
							tx.insert(users).values({ name: "ada" }).run();
							return tx.select({ n: count() }).from(users).get();
						})
					: db.transaction(async (tx) => {
							await tx.insert(users).values({ name: "ada" }).run();
							return tx.select({ n: count() }).from(users).get();
						}));
				expect(value).toEqual({ n: 1 });
				expect(await db.$count(users)).toBe(1);
			});

			it("transactions: roll back when the callback throws, and rethrow", async () => {
				const { db } = await start();
				const failure = await Promise.resolve()
					.then(() =>
						sync
							? db.transaction((tx) => {
									tx.insert(users).values({ name: "ada" }).run();
									throw new Error("undo");
								})
							: db.transaction(async (tx) => {
									await tx.insert(users).values({ name: "ada" }).run();
									throw new Error("undo");
								})
					)
					.catch((thrown) => thrown);
				expect(failure.message).toBe("undo");
				expect(await db.$count(users)).toBe(0);
			});

			it("errors: a failing statement throws SQLite's error (or a DrizzleQueryError around it), and the connection stays usable", async () => {
				const { db } = await start();
				await db.insert(users).values({ name: "ada" }).run();
				const failure = await Promise.resolve()
					.then(() => db.insert(users).values({ name: "ada" }).run())
					.catch((thrown) => thrown);
				// Drizzle wraps driver errors in a DrizzleQueryError, except 0.45's better-sqlite3 session, which rethrows them.
				const cause = failure instanceof sqlite.error ? failure : failure.cause;
				if (cause !== failure) expect(failure).toBeInstanceOf(orm.DrizzleQueryError);
				expect(cause).toBeInstanceOf(sqlite.error);
				expect(cause.message).toMatch(/UNIQUE/);
				const broken = await Promise.resolve()
					.then(() => db.run(sql`select * from missing`))
					.catch((thrown) => thrown);
				expect(`${broken.message} ${broken.cause?.message}`).toMatch(/no such table: missing/);
				await db.insert(users).values({ name: "bob" }).run();
				expect(await db.$count(users)).toBe(2);
			});
		});
	}
}

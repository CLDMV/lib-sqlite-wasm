/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/typecheck-drizzle-v1/wrapper.check.mts
 *	@Date: 2026-12-07T18:51:01-08:00 (1796698261)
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
 * @fileoverview Type-level check, run by `npm run types:check` against drizzle-orm 1.0 (`.configs/tsconfig.drizzle-v1.json`
 * maps `drizzle-orm` to the `drizzle-orm-v1` alias): the wrapper's types resolve to the 1.0 classes, `relations` is
 * its option, and 0.45's `schema` and `casing` aren't.
 */
import { defineRelations, sql } from "drizzle-orm";
import { integer, SQLiteAsyncDatabase, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { SqliteRemoteDatabase } from "drizzle-orm/sqlite-proxy";
import type sqliteType from "../../src/index.mts";
import { bytes, drizzle, migrate, type local, type outcome, type remote } from "../../src/drizzle.mts";
import type { database as client } from "../../src/worker/client.mts";

declare const raw: Awaited<ReturnType<typeof sqliteType.open>>;
declare const connection: client;

const users = sqliteTable("users", { id: integer("id").primaryKey(), name: text("name").notNull(), thumb: bytes("thumb") });
const posts = sqliteTable("posts", { id: integer("id").primaryKey(), author: integer("author").notNull() });
const relations = defineRelations({ users, posts }, (r) => ({
	users: { posts: r.many.posts() },
	posts: { writer: r.one.users({ from: r.posts.author, to: r.users.id }) }
}));

/** Compiles only when `a` and `b` are the same type. */
type same<a, b> = (<t>() => t extends a ? 1 : 2) extends <t>() => t extends b ? 1 : 2 ? true : false;
const assert = <check extends true>(): check => true as check;

const db = drizzle(raw, { relations, logger: true });
export const sync: SQLiteAsyncDatabase<"sync", outcome, typeof relations> = db;
export const kept: local<typeof relations> = db;
export const found = db.query.users.findMany({ with: { posts: true } });
export const rows = assert<same<Awaited<typeof found>[number]["posts"], { id: number; author: number }[]>>();
export const thumb = assert<same<Awaited<typeof found>[number]["thumb"], Uint8Array | null>>();
export const migrated: void = migrate(db, { migrations: {} });

export const plain = drizzle(raw);
export const empty = assert<same<keyof typeof plain.query, never>>();

const far = drizzle(connection, { relations });
export const async: SqliteRemoteDatabase<outcome, typeof relations> = far;
export const kept2: remote<typeof relations> = far;
export const ran = assert<same<Awaited<ReturnType<typeof far.run>>, outcome>>();
export const client2 = assert<same<typeof far.$client, client>>();
export const statement = far.run(sql`select 1`);
export const migrating: Promise<void> = migrate(far, { migrations: {} });

// @ts-expect-error `schema` is drizzle-orm 0.45's option; 1.0 takes `relations`
export const wrong = drizzle(raw, { schema: { users } });
// @ts-expect-error drizzle-orm 1.0 has no `casing` option
export const cased = drizzle(raw, { casing: "snake_case" });

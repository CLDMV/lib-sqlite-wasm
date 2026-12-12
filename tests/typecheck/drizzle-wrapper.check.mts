/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/typecheck/drizzle-wrapper.check.mts
 *	@Date: 2026-12-07T18:46:11-08:00 (1796697971)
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
 * @fileoverview Type-level check, run by `npm run types:check` against drizzle-orm 0.45: the wrapper's types resolve to
 * the 0.45 classes they always did, `schema` and `casing` are its options, and 1.0's `relations` isn't.
 */
import { relations as relate, sql } from "drizzle-orm";
import { BaseSQLiteDatabase, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { SqliteRemoteDatabase, type SqliteRemoteResult } from "drizzle-orm/sqlite-proxy";
import type sqliteType from "../../src/index.mts";
import { drizzle, type local, type outcome, type remote } from "../../src/drizzle.mts";
import type { database as client } from "../../src/worker/client.mts";

declare const raw: Awaited<ReturnType<typeof sqliteType.open>>;
declare const connection: client;

const users = sqliteTable("users", { id: integer("id").primaryKey(), name: text("name").notNull() });
const posts = sqliteTable("posts", { id: integer("id").primaryKey(), author: integer("author").notNull() });
const schema = {
	users,
	posts,
	usersRelations: relate(users, ({ many }) => ({ posts: many(posts) })),
	postsRelations: relate(posts, ({ one }) => ({ author: one(users, { fields: [posts.author], references: [users.id] }) }))
};

/** Compiles only when `a` and `b` are the same type. */
type same<a, b> = (<t>() => t extends a ? 1 : 2) extends <t>() => t extends b ? 1 : 2 ? true : false;
const assert = <check extends true>(): check => true as check;

const db = drizzle(raw, { schema, casing: "snake_case", logger: true });
export const sync: BaseSQLiteDatabase<"sync", outcome, typeof schema> = db;
export const kept: local<typeof schema> = db;
export const rows =
	assert<
		same<
			ReturnType<ReturnType<typeof db.query.users.findMany<{ with: { posts: true } }>>["sync"]>[number]["posts"],
			{ id: number; author: number }[]
		>
	>();
export const changed = assert<same<ReturnType<typeof db.run>, outcome>>();

const far = drizzle(connection, { schema });
export const async: SqliteRemoteDatabase<typeof schema> = far;
export const kept2: remote<typeof schema> = far;
export const ran = assert<same<Awaited<ReturnType<typeof far.run>>, SqliteRemoteResult>>();
export const client2 = assert<same<typeof far.$client, client>>();
export const statement = far.run(sql`select 1`);

// @ts-expect-error `relations` is drizzle-orm 1.0's option
export const wrong = drizzle(raw, { relations: {} });

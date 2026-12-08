/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/drizzle.mts
 *	@Date: 2026-11-25T03:10:00-08:00 (1795605000)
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
 * @fileoverview Drizzle ORM on top of a sqlite-wasm database (`@cldmv/sqlite-wasm/drizzle`), for drizzle-orm 0.45 and 1.0.
 *
 *     import sqlite from "@cldmv/sqlite-wasm";
 *     import { drizzle } from "@cldmv/sqlite-wasm/drizzle";
 *
 *     const db = drizzle(await sqlite.open("app.sqlite3"), { schema });           // Node or inside a worker: synchronous
 *     const db = drizzle(await client.connect(worker, "app.sqlite3"), { schema }); // main thread: asynchronous
 *
 * On drizzle-orm 1.0, pass `relations` (from `defineRelations()`) instead of `schema`; 1.0 dropped `schema` and `casing`.
 *
 * A database from `sqlite.open()` is driven by Drizzle's own better-sqlite3 session: `drizzle-orm/better-sqlite3`
 * itself can't be imported without the native better-sqlite3 package, but its session (`.../better-sqlite3/session`)
 * only calls `prepare()`, `transaction()` and a statement's `run`, `all`, `get` and `raw()`, so a small client object
 * over our database is all it needs. A client from `@cldmv/sqlite-wasm/worker` goes through Drizzle's `sqlite-proxy`
 * session with `db.proxy` (0.45) or a set of executors over the client (1.0), plus a `batch` callback and a
 * `transaction()` that runs through the client's own transactions, which queue concurrent ones instead of interleaving
 * their BEGIN and COMMIT.
 *
 * Both drizzle lines are supported from one source. The classes this builds on moved between them (0.45's
 * `BaseSQLiteDatabase` and per-mode dialects became `SQLiteAsyncDatabase` and one `SQLiteDialect` in 1.0), so they are
 * read from namespace imports and the line is picked at runtime by what drizzle-orm exports. The public types do the
 * same at the type level: they resolve against whichever drizzle-orm the application has installed.
 *
 * Migrations: Drizzle's own `migrate()` from `drizzle-orm/better-sqlite3/migrator` works on the synchronous result as
 * is (it reads a folder, so Node and workers with a file system only). `migrate()` here takes migrations that were
 * bundled as data (`{ journal, migrations }`, the shape drizzle-kit writes for its bundled drivers) and works for both
 * kinds of database, so it also serves the browser.
 *
 * `bytes()` is a blob column that holds a plain `Uint8Array`. Drizzle's own `blob()` modes go through Node's `Buffer`,
 * which browsers don't have; `bytes()` never touches it.
 */
import * as betterSession from "drizzle-orm/better-sqlite3/session";
import { DefaultLogger, type Logger } from "drizzle-orm/logger";
import * as related from "drizzle-orm/relations";
import type { TablesRelationalConfig } from "drizzle-orm/relations";
import * as core from "drizzle-orm/sqlite-core";
import { customType } from "drizzle-orm/sqlite-core";
import * as proxied from "drizzle-orm/sqlite-proxy";
import type { database } from "./api/database.mts";
import { REMOTE } from "./api/proxy.mts";
import type { database as client } from "./worker/client.mts";

/** True when the installed drizzle-orm is the 1.0 line, which replaced 0.45's `BaseSQLiteDatabase` with `SQLiteAsyncDatabase`. */
type modern = typeof core extends { SQLiteAsyncDatabase: unknown } ? true : false;

// These are only read through `typeof`, in the types below, and emit no code.
/* eslint-disable @typescript-eslint/no-unused-vars */
/** Stands in for a class that only the other drizzle line has, so the types below are valid on both lines. */
declare class absent<a = unknown, b = unknown, c = unknown, d = unknown> {}

/** The synchronous database class of the installed line: `SQLiteAsyncDatabase` (1.0) or `BaseSQLiteDatabase` (0.45). */
declare const syncdb: typeof core extends { SQLiteAsyncDatabase: infer found }
	? found
	: typeof core extends { BaseSQLiteDatabase: infer found }
		? found
		: typeof absent;
/** `SqliteRemoteDatabase` when it takes 0.45's type arguments (`<schema>`). */
declare const remotedb0: modern extends true ? typeof absent : typeof proxied.SqliteRemoteDatabase;
/** `SqliteRemoteDatabase` when it takes 1.0's type arguments (`<run result, relations>`). */
declare const remotedb1: modern extends true ? typeof proxied.SqliteRemoteDatabase : typeof absent;
/* eslint-enable @typescript-eslint/no-unused-vars */

/** What the database's type argument means on the installed line: the schema on 0.45, the relations on 1.0. */
type tables<schema> = modern extends true
	? string extends keyof schema
		? Record<never, never>
		: schema extends TablesRelationalConfig
			? schema
			: never
	: schema;

/** Options both drizzle lines take. */
interface common {
	/** `true` logs every query to the console; or pass a logger. */
	logger?: boolean | Logger;
}

/** Drizzle 0.45's options. `cache` isn't supported. */
interface legacy<schema> extends common {
	/** The tables and relations (`import * as schema from "./schema"`), which enables `db.query.*`. */
	schema?: schema;
	/** Column name casing, as in Drizzle's own config. */
	casing?: "snake_case" | "camelCase";
}

/** Drizzle 1.0's options. */
interface current<schema> extends common {
	/** What `defineRelations()` returns, which enables `db.query.*`. */
	relations?: schema;
}

/** Drizzle's options: `schema` and `casing` on drizzle-orm 0.45, `relations` on 1.0. `cache` isn't supported. */
export type config<schema extends Record<string, unknown> = Record<string, never>> = modern extends true ? current<schema> : legacy<schema>;

/** What a statement's `run()` resolves to under Drizzle (better-sqlite3's shape, which Drizzle's types use). */
export interface outcome {
	changes: number;
	lastInsertRowid: number | bigint;
}

/** A Drizzle database over a synchronous sqlite-wasm database. */
export type local<schema extends Record<string, unknown> = Record<string, never>> = InstanceType<
	typeof syncdb<"sync", outcome, tables<schema>>
> & {
	$client: database;
};

/**
 * A Drizzle database over a worker client. `batch()` runs its queries in one transaction in the worker. On 1.0, `run()`
 * resolves to an {@link outcome}.
 */
export type remote<schema extends Record<string, unknown> = Record<string, never>> = (modern extends true
	? InstanceType<typeof remotedb1<outcome, tables<schema>>>
	: InstanceType<typeof remotedb0<schema>>) & {
	$client: client;
};

/**
 * Migrations as data: `meta/_journal.json` and the SQL files, keyed `m0000`, `m0001`, ... (drizzle-kit 0.x). Without
 * `journal`, the keys are drizzle-kit 1.0's migration folder names (`20250101120000_name`), applied in key order.
 */
export interface migrations {
	journal?: { entries: { idx: number; when: number; tag: string; breakpoints: boolean }[] };
	migrations: Record<string, string>;
}

/**
 * A blob column whose value is a `Uint8Array`, with no `Buffer` involved, so it works in browsers without a polyfill.
 * Its type is spelled out so the declaration file resolves it against the installed drizzle line.
 *
 *     import { bytes } from "@cldmv/sqlite-wasm/drizzle";
 *     const files = sqliteTable("files", { id: integer("id").primaryKey(), data: bytes("data").notNull() });
 */
export const bytes: ReturnType<typeof customType<{ data: Uint8Array; driverData: Uint8Array }>> = customType<{
	data: Uint8Array;
	driverData: Uint8Array;
}>({
	// Blobs already come back from the database (and through the worker client) as Uint8Array, so values pass through.
	dataType: () => "blob"
});

/** A drizzle class, typed loosely: the two lines construct it with different arguments. */
type constructor = new (...parameters: unknown[]) => object;

/** A drizzle module's exports by name, for the ones only one line has. */
type exports = Record<string, constructor | ((...parameters: unknown[]) => unknown) | undefined>;

/** Reads export `name` of a drizzle module, typed as the caller expects; undefined when the installed line lacks it. */
const take = <value,>(module: object, name: string): value => (module as exports)[name] as value;

/** Whether drizzle-orm 1.0 is installed (it has `SQLiteAsyncDatabase`; 0.45 has `BaseSQLiteDatabase`). */
const v1 = typeof take(core, "SQLiteAsyncDatabase") === "function";

/** Options as given, read without the installed line's narrower type. */
interface given {
	logger?: boolean | Logger;
	schema?: Record<string, unknown>;
	casing?: "snake_case" | "camelCase";
	relations?: Record<string, unknown>;
}

/** One migration as drizzle's migrators take it (`name` is used by 1.0 and ignored by 0.45). */
interface migration {
	sql: string[];
	bps: boolean;
	folderMillis: number;
	hash: string;
	name: string;
}

/** Drizzle's internal pieces that the public types leave out. */
interface internals {
	dialect: { migrate(list: migration[], session: unknown, config?: unknown): unknown };
	session: unknown;
	$client: database | client;
}

/** The marker the worker client has and a plain database lacks (both have `proxy`, so that can't tell them apart). */
const isclient = (db: database | client): db is client => REMOTE in db;

/** Drizzle's `logger` option as a Logger. */
const logger = (option: given["logger"]): Logger | undefined =>
	option === true ? new DefaultLogger() : option === false ? undefined : option;

/** Drizzle 0.45's schema bookkeeping for `db.query.*`. */
function relations(schema: Record<string, unknown> | undefined) {
	if (!schema) return undefined;
	const extract = take<(schema: unknown, helpers: unknown) => { tables: unknown; tableNamesMap: unknown }>(
		related,
		"extractTablesRelationalConfig"
	);
	const found = extract(schema, take(related, "createTableRelationsHelpers"));
	return { fullSchema: schema, schema: found.tables, tableNamesMap: found.tableNamesMap };
}

/** The slice of better-sqlite3 that Drizzle's session uses, written over our statements. */
function adapter(db: database) {
	return {
		prepare(sql: string) {
			const statement = db.prepare(sql);
			const self = {
				run(...parameters: unknown[]): outcome {
					const { changes, rowid } = statement.run(...parameters);
					return { changes, lastInsertRowid: rowid };
				},
				all: (...parameters: unknown[]) => statement.all(...parameters),
				get: (...parameters: unknown[]) => statement.get(...parameters),
				raw: () => statement.raw,
				// Drizzle 1.0 asks for integers as BigInt before mapping rows. Integers come back as the database was opened
				// (numbers unless `bigint: true`), which every column mapping accepts, so this is a no-op.
				safeIntegers: () => self
			};
			return self;
		},
		transaction: <output,>(callback: (...parameters: never[]) => output) => db.transaction(callback)
	};
}

/** A row mode Drizzle 1.0's `sqlite-proxy` executors take. */
type rowmode = "array" | "object" | undefined;

/** One statement over the client as Drizzle 1.0's `sqlite-proxy` executors expect: `run` gives an {@link outcome}. */
async function execute(db: client, sql: string, params: unknown[], method: "run" | "all" | "get", mode?: rowmode): Promise<unknown> {
	const statement = db.prepare(sql);
	if (method === "run") {
		const { changes, rowid } = await statement.run(params);
		return { changes, lastInsertRowid: rowid } satisfies outcome;
	}
	// Drizzle asks for "object" rows outside batches and leaves raw queries' mode unset inside them; both mean objects.
	const reader = mode === "array" ? statement.raw : statement;
	return method === "get" ? reader.get(params) : reader.all(params);
}

/** Drizzle 1.0's `sqlite-proxy` executors over the client; a batch joins one client transaction, which goes to the worker as one message. */
function executors(db: client) {
	return {
		run: (sql: string, params: unknown[]) => execute(db, sql, params, "run"),
		all: (sql: string, params: unknown[], mode?: rowmode) => execute(db, sql, params, "all", mode),
		get: (sql: string, params: unknown[], mode?: rowmode) => execute(db, sql, params, "get", mode),
		batch: (queries: { sql: string; params: unknown[]; method: "run" | "all" | "get"; rowMode?: rowmode }[]) =>
			db.transaction(() => Promise.all(queries.map(({ sql, params, method, rowMode }) => execute(db, sql, params, method, rowMode))))
	};
}

/** The `batch` callback of 0.45's sqlite-proxy: every query joins one client transaction, which goes to the worker as a batch. */
function batch(db: client) {
	return (queries: { sql: string; params: unknown[]; method: "run" | "all" | "values" | "get" }[]) =>
		db.transaction(() => Promise.all(queries.map(({ sql, params, method }) => db.proxy(sql, params, method))));
}

/** A transaction's `behavior`; 1.0 adds `concurrent`, which no SQLite driver of Drizzle's supports. */
type behavior = "deferred" | "immediate" | "exclusive" | "concurrent";

/** Drizzle's sqlite-proxy session whose transactions run through the client's transaction queue. */
class session extends take<constructor>(proxied, "SQLiteRemoteSession") {
	readonly #db: client;
	readonly #dialect: unknown;
	readonly #schema: unknown;

	/** `rest` is what the installed line's `SQLiteRemoteSession` takes after the client and the dialect. */
	constructor(db: client, connection: unknown, dialect: unknown, schema: unknown, ...rest: unknown[]) {
		super(connection, dialect, schema, ...rest);
		this.#db = db;
		this.#dialect = dialect;
		this.#schema = schema;
	}

	async transaction<output>(callback: (tx: unknown) => Promise<output>, config: { behavior?: behavior } = {}): Promise<output> {
		const behavior = config.behavior ?? "deferred";
		if (behavior === "concurrent") throw new Error("Concurrent transactions are not supported by driver");
		const tx = new (take<constructor>(proxied, "SQLiteProxyTransaction"))("async", this.#dialect, this, this.#schema);
		return this.#db.transaction[behavior](() => callback(tx));
	}
}

/** Rejects the options the installed line doesn't have, instead of quietly ignoring them. */
function check(options: given): void {
	if (v1 && options.schema !== undefined)
		throw new TypeError("sqlite-wasm: drizzle-orm 1.0 takes `relations` (from defineRelations()) instead of `schema`");
	if (v1 && options.casing !== undefined)
		throw new TypeError("sqlite-wasm: drizzle-orm 1.0 has no `casing` option; set casing on the tables");
}

/**
 * Wraps `db` for Drizzle. A database from `sqlite.open()` gives a synchronous Drizzle database; a client from
 * `@cldmv/sqlite-wasm/worker` gives an asynchronous one. Drizzle's own `sqlite-proxy` also works against
 * `proxy` of a client or a database directly (`drizzle-orm/sqlite-proxy`'s `drizzle(db.proxy)`, drizzle-orm 0.45), without the batch and transaction wiring.
 */
export function drizzle<schema extends Record<string, unknown> = Record<string, never>>(
	db: database,
	config?: config<schema>
): local<schema>;
export function drizzle<schema extends Record<string, unknown> = Record<string, never>>(
	db: client,
	config?: config<schema>
): remote<schema>;
export function drizzle(db: database | client, config: config<Record<string, unknown>> = {}): unknown {
	const options: given = config;
	check(options);
	const log = { logger: logger(options.logger) };
	const created = v1 ? modernbuild(db, options.relations ?? {}, log) : legacybuild(db, options, log);
	return Object.assign(created, { $client: db });
}

/** The Drizzle 1.0 database over `db`, as Drizzle's own better-sqlite3 and sqlite-proxy drivers build theirs. */
function modernbuild(db: database | client, relations: Record<string, unknown>, options: { logger?: Logger | undefined }): object {
	const dialect = new (take<constructor>(core, "SQLiteDialect"))({});
	if (isclient(db)) {
		const remote = new session(db, executors(db), dialect, relations, options);
		return new proxied.SqliteRemoteDatabase("async" as never, dialect as never, remote as never, relations as never);
	}
	const local = new betterSession.BetterSQLiteSession(adapter(db) as never, dialect as never, relations as never, options);
	return new (take<constructor>(core, "SQLiteAsyncDatabase"))("sync", dialect, local, relations);
}

/** The Drizzle 0.45 database over `db`. */
function legacybuild(db: database | client, options: given, log: { logger?: Logger | undefined }): object {
	const schema = relations(options.schema);
	const casing = { casing: options.casing };
	if (isclient(db)) {
		const dialect = new (take<constructor>(core, "SQLiteAsyncDialect"))(casing);
		const remote = new session(db, db.proxy, dialect, schema, batch(db), log);
		return new proxied.SqliteRemoteDatabase("async" as never, dialect as never, remote as never, schema as never);
	}
	const dialect = new (take<constructor>(core, "SQLiteSyncDialect"))(casing);
	const local = new betterSession.BetterSQLiteSession(adapter(db) as never, dialect as never, schema as never, log as never);
	return new (take<constructor>(core, "BaseSQLiteDatabase"))("sync", dialect, local, schema);
}

/** Milliseconds of a drizzle-kit 1.0 migration folder name's `YYYYMMDDHHMMSS` prefix, read as UTC as drizzle does. */
function stamp(key: string): number {
	const digits = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})/.exec(key);
	if (!digits) throw new Error(`sqlite-wasm: migration ${key} doesn't start with a YYYYMMDDHHMMSS timestamp`);
	const [year, month, day, hour, minute, second] = digits.slice(1).map(Number) as [number, number, number, number, number, number];
	return Date.UTC(year, month - 1, day, hour, minute, second);
}

/** The migrations in the order they apply. */
function list(config: migrations): migration[] {
	const split = (text: string) => text.split("--> statement-breakpoint");
	if (!config.journal)
		return Object.keys(config.migrations)
			.sort()
			.map((key) => ({ sql: split(config.migrations[key] as string), bps: true, folderMillis: stamp(key), hash: "", name: key }));
	return config.journal.entries.map((entry) => {
		const text = config.migrations[`m${String(entry.idx).padStart(4, "0")}`];
		if (text === undefined) throw new Error(`sqlite-wasm: missing migration ${entry.tag}`);
		return { sql: split(text), bps: entry.breakpoints, folderMillis: entry.when, hash: "", name: entry.tag };
	});
}

/** Applies bundled `migrations` that haven't run yet, in one transaction. Returns a promise for a worker client. */
export function migrate<schema extends Record<string, unknown>>(db: local<schema>, config: migrations): void;
export function migrate<schema extends Record<string, unknown>>(db: remote<schema>, config: migrations): Promise<void>;
export function migrate(db: unknown, config: migrations): void | Promise<void> {
	const pending = list(config);
	const { dialect, session, $client } = db as internals;
	if (!v1) return dialect.migrate(pending, session) as void | Promise<void>;
	// Drizzle 1.0 resolves to nothing unless it is asked to `init`, which this never does.
	if (isclient($client)) return take<(list: migration[], db: unknown) => Promise<void>>(core, "migrateAsync")(pending, db);
	take<(list: migration[], session: unknown) => void>(core, "migrateSync")(pending, session);
}

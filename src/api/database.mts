/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/api/database.mts
 *	@Date: 2026-11-25T01:43:39-08:00 (1795599819)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-05T16:53:07-08:00 (1796518387)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `database`: an open connection. Create one with `sqlite.open()`.
 */
import { SQLITE_CANTOPEN, SQLITE_DONE, SQLITE_ERROR, SQLITE_NOMEM } from "../core/constants.mts";
import { type Connection, execute, failure, handle, inTransaction, prepareOne, query } from "./connection.mts";
import { error } from "./error.mts";
import { type fn, functions } from "./functions.mts";
import { claim, connect, LOCK_TABLE, settings, targetStorage, type storage } from "./open.mts";
import { plan, rowsOf, type dualproxy, type proxy, type syncproxy } from "./proxy.mts";
import { statement } from "./statement.mts";
import { transaction } from "./transaction.mts";
import type { value } from "./values.mts";

/** Connection state behind each database object (internal: tests and the other API modules reach it here). */
export const connections = new WeakMap<database, Connection>();

/** `db.pragma`. */
export interface pragma {
	/** The first value `PRAGMA name` returns, or undefined. */
	get(name: string): value | undefined;
	/** Runs `PRAGMA name = value` and returns the first value it returns, or undefined. */
	set(name: string, value: number | bigint | string | boolean): value | undefined;
	/** Every row `PRAGMA name` (or `PRAGMA name(argument)`) returns. */
	all(name: string, argument?: number | bigint | string | boolean): Record<string, value>[];
}

/** `db.info`. */
export interface info {
	/** The path the database was opened with. */
	readonly path: string;
	/** The storage driver it uses. */
	readonly storage: string;
	/**
	 * The cross-process lock in effect: "beside", "temp", "db" or the folder given as `lock` (node-fs), "web" (OPFS
	 * with Web Locks), "none" (memory). "beside" reads "temp" when it fell back.
	 */
	readonly lock: string;
	/** Whether it is still open. */
	readonly open: boolean;
	/** Whether a transaction is open. */
	readonly transaction: boolean;
}

/** `db.checkpoint()`'s result, straight from `PRAGMA wal_checkpoint`. */
export interface checkpoint {
	/** 1 if the checkpoint couldn't finish because of a lock. */
	busy: number;
	/** Frames in the WAL (-1 when the database isn't in WAL mode). */
	log: number;
	/** Frames copied back into the database (-1 when not in WAL mode). */
	checkpointed: number;
}

/** Checkpoint modes. */
export type mode = "passive" | "full" | "restart" | "truncate";
const MODES: readonly string[] = ["passive", "full", "restart", "truncate"];

/** A pragma name, optionally schema-qualified. Checked because pragmas can't take bound parameters. */
const PRAGMA_NAME = /^(?:[A-Za-z_][A-Za-z0-9_]*\.)?[A-Za-z_][A-Za-z0-9_]*$/;

function pragmaName(name: unknown): string {
	if (typeof name !== "string" || !PRAGMA_NAME.test(name)) throw new TypeError(`sqlite-wasm: "${String(name)}" is not a pragma name`);
	return name;
}

/** An SQL literal for a pragma argument. */
function literal(input: unknown): string {
	switch (typeof input) {
		case "number":
			if (Number.isFinite(input)) return String(input);
			break;
		case "bigint":
			return String(input);
		case "boolean":
			return input ? "1" : "0";
		case "string":
			return `'${input.replaceAll("'", "''")}'`;
	}
	throw new TypeError(`sqlite-wasm: a pragma value must be a finite number, a bigint, a boolean or a string`);
}

/** A double-quoted SQL identifier. */
function identifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

/**
 * The lock for an attached database or a backup target: the main database's own, except that the "db" lock (a row in
 * the main database) becomes the default folder lock, since its row lives in one database only.
 */
function folder(requested: string): string {
	return requested === "db" ? "beside" : requested;
}

/** Checks a string argument. */
function text(input: unknown, what: string): string {
	if (typeof input !== "string") throw new TypeError(`sqlite-wasm: ${what} must be a string`);
	return input;
}

/**
 * ATTACH with exclusive locking, for a WAL target a normal-mode connection can't open. Only an unqualified
 * `PRAGMA locking_mode` sets the mode a later ATTACH starts with, and it also changes every schema already attached, so
 * their modes are read first and put back after; a WAL target keeps its heap-memory WAL index and stays exclusive. One
 * read on each of those schemas then drops any lock the switch left behind (`settle` does the same for the new schema).
 */
function attachExclusive(connection: Connection, name: string, schema: string, attached: () => void): void {
	const before = query(connection, "SELECT name FROM pragma_database_list").map((row) => {
		const own = identifier((row as { name: string }).name);
		return { own, mode: (query(connection, `PRAGMA ${own}.locking_mode`)[0] as { locking_mode: string }).locking_mode };
	});
	try {
		query(connection, "PRAGMA locking_mode = EXCLUSIVE");
		query(connection, "ATTACH DATABASE ? AS ?", [name, schema]);
		attached();
	} finally {
		query(connection, "PRAGMA locking_mode = NORMAL");
		for (const { own, mode } of before) query(connection, `PRAGMA ${own}.locking_mode = ${mode}`);
		for (const { own } of before) query(connection, `SELECT 1 FROM ${own}.sqlite_schema LIMIT 1`);
	}
}

/** The new schema after an exclusive ATTACH: a WAL database stays exclusive, any other goes back to normal; one read drops stray locks. */
function settle(connection: Connection, schema: string): void {
	const own = identifier(schema);
	const { journal_mode: mode } = query(connection, `PRAGMA ${own}.journal_mode`)[0] as { journal_mode: string };
	if (mode !== "wal") query(connection, `PRAGMA ${own}.locking_mode = NORMAL`);
	query(connection, `SELECT 1 FROM ${own}.sqlite_schema LIMIT 1`);
}

/** An open database connection. */
export class database {
	readonly #connection: Connection;
	/** Reads and sets pragmas. */
	readonly pragma: pragma;
	/** Registers user-defined functions and collations. */
	readonly fn: fn;
	/** Path, storage and state. */
	readonly info: info;
	/**
	 * Drizzle's `sqlite-proxy` callback over this connection, the same as the worker client's: `drizzle(db.proxy)` from
	 * `drizzle-orm/sqlite-proxy` gives an asynchronous Drizzle database. It resolves `{ rows }`: positional arrays for
	 * `all` and `values`, one positional row (or `null`) for `get`, and `[]` for `run`. SQLite failures reject with `sqlite.error`; binding and usage errors reject with `TypeError` or `RangeError`, as on the client.
	 * For a synchronous Drizzle database use `drizzle(db)` from `@cldmv/sqlite-wasm/drizzle`.
	 *
	 * `db.proxy.sync(sql, params, method)` is the same call made synchronously: it returns `{ rows }` directly, shaped exactly as `db.proxy` shapes them, and a failing statement throws from the call itself.
	 * The worker client has no `sync`.
	 */
	readonly proxy: dualproxy;

	/** @internal Use `sqlite.open()`. */
	constructor(connection: Connection) {
		this.#connection = connection;
		connections.set(this, connection);
		const first = (rows: Record<string, value>[]): value | undefined => (rows[0] ? Object.values(rows[0])[0] : undefined);
		this.pragma = Object.freeze({
			get: (name: string) => first(query(connection, `PRAGMA ${pragmaName(name)}`)),
			set: (name: string, input: number | bigint | string | boolean) =>
				first(query(connection, `PRAGMA ${pragmaName(name)} = ${literal(input)}`)),
			all: (name: string, argument?: number | bigint | string | boolean) =>
				query(connection, argument === undefined ? `PRAGMA ${pragmaName(name)}` : `PRAGMA ${pragmaName(name)}(${literal(argument)})`)
		});
		this.fn = functions(connection);
		const sync: syncproxy = (sql, params, method) => {
			const { shape, first } = plan(method);
			const compiled = this.prepare(sql);
			try {
				if (shape === "run") return rowsOf(method, compiled.run(params));
				return rowsOf(method, first ? compiled.raw.get(params) : compiled.raw.all(params));
			} finally {
				compiled.close();
			}
		};
		const asynchronous: proxy = async (sql, params, method) => sync(sql, params, method);
		this.proxy = Object.defineProperty(asynchronous, "sync", {
			value: sync,
			writable: false,
			configurable: false,
			enumerable: true
		}) as dualproxy;
		this.info = Object.freeze({
			path: connection.path,
			storage: connection.storage,
			lock: connection.lock,
			get open() {
				return connection.db !== 0;
			},
			get transaction() {
				return inTransaction(connection);
			}
		});
	}

	/** Compiles one SQL statement. `bigint` overrides the database's option for this statement. */
	prepare(sql: string, options: { bigint?: boolean } = {}): statement {
		const pointer = prepareOne(this.#connection, text(sql, "the SQL"), true);
		return new statement(this.#connection, pointer, options.bigint ?? this.#connection.bigint);
	}

	/** Alias of `prepare`. */
	declare prep: (sql: string, options?: { bigint?: boolean }) => statement;

	/** Runs one or more SQL statements, discarding any rows. */
	execute(sql: string): this {
		execute(this.#connection, text(sql, "the SQL"));
		return this;
	}

	/** Alias of `execute`. */
	declare exec: (sql: string) => this;

	/** Wraps `callback` so each call runs in a transaction (a savepoint when nested). */
	transaction<parameters extends unknown[], output>(callback: (...parameters: parameters) => output): transaction<parameters, output> {
		return transaction(this.#connection, callback);
	}

	/** Alias of `transaction`. */
	declare tx: database["transaction"];

	/**
	 * Attaches another database file as `schema`. The target uses this database's storage unless `options.storage`
	 * says otherwise — except from a memory connection, whose target is a file wherever the environment keeps files
	 * (`storage: "auto"`); attaching an in-memory database takes an explicit `storage: "memory"`.
	 */
	async attach(path: string, schema: string, options: { storage?: storage } = {}): Promise<void> {
		const connection = this.#connection;
		handle(connection);
		text(path, "the path");
		text(schema, "the schema");
		const resolved = settings(path, { storage: targetStorage(connection.storage, options.storage) });
		const { name, release } = await claim(connection.runtime, resolved.storage, {
			...connection.extra,
			path,
			readonly: connection.readonly,
			create: connection.create,
			timeout: connection.timeout,
			...(connection.wait === undefined ? {} : { wait: connection.wait }),
			lock: folder(connection.requested)
		});
		let switched = false;
		let attached = false;
		let routed = false;
		try {
			handle(connection);
			try {
				query(connection, "ATTACH DATABASE ? AS ?", [name, schema]);
				attached = true;
			} catch (thrown) {
				// A target that is already in WAL mode only opens in exclusive locking mode: there is no shared memory for
				// its WAL index (see open.mts). A connection that isn't in WAL mode itself (":memory:", a rollback
				// journal) runs in normal mode, so that ATTACH fails with SQLITE_CANTOPEN; any other failure is the caller's.
				if (!(thrown instanceof error) || (thrown.number & 0xff) !== SQLITE_CANTOPEN) throw thrown;
				switched = true;
				attachExclusive(connection, name, schema, () => {
					attached = true;
				});
			}
			connection.routes.set(schema, release);
			routed = true;
			if (!connection.readonly) query(connection, `PRAGMA ${identifier(schema)}.journal_mode = ${connection.journal}`);
			if (switched) settle(connection, schema);
		} catch (thrown) {
			// Anything that fails once the ATTACH has succeeded undoes it, so attach() either completes or leaves nothing
			// attached: detach the schema (best effort: the connection may be closed, or the engine may refuse), drop the
			// route, then release the claim. A failure of the ATTACH itself leaves the schema name alone: it may belong to
			// an earlier attachment.
			if (attached) {
				try {
					query(connection, "DETACH DATABASE ?", [schema]);
				} catch {
					// Reachable when the connection closed meanwhile or the engine refuses to detach; nothing more can be undone.
				}
			}
			if (routed) connection.routes.delete(schema);
			await release();
			throw thrown;
		}
	}

	/** Detaches the database attached as `schema`. */
	async detach(schema: string): Promise<void> {
		const connection = this.#connection;
		query(connection, "DETACH DATABASE ?", [text(schema, "the schema")]);
		const release = connection.routes.get(schema);
		connection.routes.delete(schema);
		await release?.();
	}

	/**
	 * Copies the database (or the attached `options.schema`) into the file `target` with SQLite's backup API, replacing
	 * whatever the file held. The target uses this database's storage unless `options.storage` says otherwise — from a
	 * memory connection the copy is another in-memory database, and a file target takes an explicit `storage`.
	 */
	async backup(target: string, options: { storage?: storage; schema?: string } = {}): Promise<void> {
		const connection = this.#connection;
		handle(connection);
		const schema = text(options.schema ?? "main", "the schema");
		const destination = await connect(
			target,
			settings(target, {
				// A backup's target follows the connection, so from memory the copy is in memory unless the caller asks
				// for files — unlike attach, whose file target is what a caller from memory almost always means.
				storage: options.storage ?? connection.storage,
				timeout: connection.timeout,
				...(connection.wait === undefined ? {} : { wait: connection.wait }),
				lock: folder(connection.requested)
			}),
			connection.extra
		);
		const { exports, memory } = connection.runtime.instance;
		try {
			const source = handle(connection);
			const main = memory.allocCString("main");
			const from = memory.allocCString(schema);
			const backup = exports.sqlite3_backup_init(destination.db, main.pointer, source, from.pointer);
			memory.free(main.pointer);
			memory.free(from.pointer);
			if (backup === 0) throw failure(destination, exports.sqlite3_extended_errcode(destination.db));
			const rc = exports.sqlite3_backup_step(backup, -1);
			const finished = exports.sqlite3_backup_finish(backup);
			if (rc !== SQLITE_DONE) throw failure(destination, finished);
			// The copy carries the source's "db" lock rows, which name this process; the copy isn't held by anyone.
			if (query(destination, "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", [LOCK_TABLE]).length > 0) {
				query(destination, `DELETE FROM ${LOCK_TABLE}`);
			}
		} finally {
			new database(destination).close();
			// close() releases the target's files asynchronously (the OPFS driver drops its empty -wal there); `closed`
			// is always a promise (open.mts starts it resolved), so waiting on it is harmless for a memory target.
			await destination.closed;
		}
	}

	/**
	 * Writes a compacted copy of the database (or the attached `options.schema`) into the new file `target`: `VACUUM
	 * INTO`, with the target claimed first. Where files need preparing before SQLite touches them (OPFS), a bare `VACUUM
	 * INTO` statement fails with `SQLITE_CANTOPEN` because nothing runs between the statement and its internal attach;
	 * this method prepares the target, runs the statement and gives the file back. The target follows the same storage
	 * rule as `attach()`: this database's storage unless `options.storage` says otherwise, and files (`"auto"`) from a
	 * memory connection. Like `VACUUM INTO`, it fails when `target` already holds data.
	 */
	async vacuum(target: string, options: { storage?: storage; schema?: string } = {}): Promise<void> {
		const connection = this.#connection;
		handle(connection);
		const path = text(target, "the target");
		const schema = text(options.schema ?? "main", "the schema");
		const resolved = settings(path, { storage: targetStorage(connection.storage, options.storage) });
		const { name, release } = await claim(connection.runtime, resolved.storage, {
			...connection.extra,
			path,
			readonly: false,
			create: true,
			timeout: connection.timeout,
			...(connection.wait === undefined ? {} : { wait: connection.wait }),
			lock: folder(connection.requested)
		});
		let copied = false;
		try {
			handle(connection);
			const locked = query(connection, `SELECT 1 FROM ${identifier(schema)}.sqlite_schema WHERE type = 'table' AND name = ?`, [LOCK_TABLE]);
			query(connection, `VACUUM ${identifier(schema)} INTO ?`, [name]);
			copied = true;
			// The copy carries the source's "db" lock rows, which name this process; the copy isn't held by anyone.
			if (locked.length > 0) {
				query(connection, "ATTACH DATABASE ? AS _cldmv_vacuum", [name]);
				try {
					query(connection, `DELETE FROM _cldmv_vacuum.${LOCK_TABLE}`);
				} finally {
					query(connection, "DETACH DATABASE _cldmv_vacuum");
				}
			}
		} finally {
			// A statement that failed leaves the empty file the claim made (or found); drop it.
			await release(!copied);
		}
	}

	/** The database (or attached `schema`) as the bytes of an SQLite file. */
	serialize(schema = "main"): Uint8Array {
		const connection = this.#connection;
		const name = text(schema, "the schema");
		if (query(connection, "SELECT 1 FROM pragma_database_list WHERE name = ?", [name]).length === 0) {
			throw new error(`unknown database schema "${name}"`, SQLITE_ERROR);
		}
		const { exports, memory } = connection.runtime.instance;
		const cname = memory.allocCString(name);
		const size = memory.alloc(8);
		memory.view().setBigInt64(size, 0n, true);
		const pointer = exports.sqlite3_serialize(connection.db, cname.pointer, size, 0);
		const length = Number(memory.view().getBigInt64(size, true));
		memory.free(cname.pointer);
		memory.free(size);
		if (pointer === 0) {
			/* v8 ignore next -- sqlite3_serialize returns NULL with a size only when its allocation fails, which the suite can't provoke */
			if (length > 0) throw new error("out of memory serializing the database", SQLITE_NOMEM);
			// An empty database that SQLite couldn't initialize (a read-only empty file): nothing to copy.
			return new Uint8Array(0);
		}
		const bytes = memory.bytes().slice(pointer, pointer + length);
		exports.sqlite3_free(pointer);
		return bytes;
	}

	/** Runs a WAL checkpoint; `mode` defaults to "passive". */
	checkpoint(mode: mode = "passive"): checkpoint {
		if (!MODES.includes(mode)) throw new TypeError(`sqlite-wasm: checkpoint mode must be one of ${MODES.join(", ")}`);
		return query(this.#connection, `PRAGMA wal_checkpoint(${mode.toUpperCase()})`)[0] as unknown as checkpoint;
	}

	/** Alias of `checkpoint`. */
	declare ckpt: (mode?: mode) => checkpoint;

	/** Finalizes every statement and closes the connection. A WAL database is checkpointed and its -wal file removed. Later calls do nothing. */
	close(): void {
		const connection = this.#connection;
		if (connection.db === 0) return;
		const { exports } = connection.runtime.instance;
		for (const hook of connection.closing.splice(0)) {
			try {
				hook();
			} catch {
				// Best effort: a lock row left behind names this process, which is stale once it exits.
			}
		}
		for (const state of connection.statements) {
			exports.sqlite3_finalize(state.pointer);
			state.pointer = 0;
		}
		connection.statements.clear();
		exports.sqlite3_close_v2(connection.db);
		connection.db = 0;
		connection.closed = Promise.all([...connection.routes.values()].map((release) => release())).then(() => {});
		connection.routes.clear();
	}
}

database.prototype.prep = database.prototype.prepare;
database.prototype.exec = database.prototype.execute;
database.prototype.tx = database.prototype.transaction;
database.prototype.ckpt = database.prototype.checkpoint;

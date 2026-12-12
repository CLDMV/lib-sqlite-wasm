/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/api/open.mts
 *	@Date: 2026-11-25T01:43:39-08:00 (1795599819)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T17:30:02-08:00 (1796866202)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `sqlite.open()`: resolves the storage driver, opens the connection and applies the connection
 * settings.
 *
 * Settings run in this order on every open:
 *   1. `PRAGMA locking_mode = EXCLUSIVE`, before anything reads the file. There are no xShm* methods, so a file in
 *      WAL mode only opens in exclusive mode (SQLite then keeps the WAL index in heap memory). Setting it first covers
 *      both a requested WAL journal and an existing file that is already in WAL mode.
 *   2. `PRAGMA journal_mode` (skipped for read-only connections, which can't change it).
 *   3. If the resulting mode isn't WAL, `PRAGMA locking_mode = NORMAL` and one trivial read (the lock the first two
 *      steps took is only dropped when a read transaction ends), so a rollback-journal connection releases its
 *      locks between transactions as usual.
 *   4. `PRAGMA synchronous`, `PRAGMA foreign_keys`.
 */
import {
	SQLITE_BUSY,
	SQLITE_CANTOPEN,
	SQLITE_OK,
	SQLITE_OPEN_CREATE,
	SQLITE_OPEN_EXRESCODE,
	SQLITE_OPEN_READONLY,
	SQLITE_OPEN_READWRITE
} from "../core/constants.mts";
import { detect, type DriverOptions, isStorage, load, loadSync, preload, type StorageDriver, type StorageKind } from "../vfs/registry.mts";
import { type Connection, execute, query } from "./connection.mts";
import { database } from "./database.mts";
import { error } from "./error.mts";
import { loadedRuntime, type Runtime, runtime } from "./runtime.mts";
import { node } from "../core/platform.mts";

/** Where the database lives: "auto" picks files in Node, OPFS in a browser worker, memory elsewhere. */
export type storage = "auto" | "memory" | "fs" | "opfs";

/** Rollback journal or write-ahead log. */
export type journal = "wal" | "truncate" | "delete";

/** `PRAGMA synchronous` level. */
export type sync = "off" | "normal" | "full" | "extra";

/** Options for `sqlite.open()`. */
export interface options {
	/** Storage driver; default "auto". `:memory:` and "" always use memory. */
	storage?: storage;
	/** Open read-only; default false. */
	readonly?: boolean;
	/** Create the file if it doesn't exist; default true (ignored when read-only). */
	create?: boolean;
	/** Journal mode; default "wal". */
	journal?: journal;
	/** `PRAGMA synchronous`; default "normal". */
	sync?: sync;
	/** Enforce foreign keys; default true. */
	foreign?: boolean;
	/** How long to wait for a lock, in milliseconds; default 5000. Also the SQLite busy timeout. */
	timeout?: number;
	/**
	 * How long to wait for another process (Node) or tab (browser) to let go of the database, in milliseconds. `0` fails
	 * at once, `Infinity` waits for as long as it takes. Defaults to `timeout`; the SQLite busy timeout between
	 * connections stays `timeout` either way.
	 */
	wait?: number;
	/** Return every INTEGER as a bigint; default false (only integers outside ±2^53 are bigints). */
	bigint?: boolean;
	/**
	 * How other processes are kept out (Node only; browsers always use Web Locks and ignore it): "beside" (default) a
	 * `<db>.lock/` folder, falling back to "temp" where that can't be created; "temp" a folder under the OS temp
	 * folder; a folder path of your own; or "db", a row in a `_cldmv_lock` table that detects a second process but
	 * can't prevent two opening at the same instant.
	 */
	lock?: lock;
}

/** The `lock` option: "beside", "temp", "db", or a folder path. */
export type lock = string;

/** Fully resolved options. */
export interface Settings {
	storage: StorageKind;
	readonly: boolean;
	create: boolean;
	journal: journal;
	sync: sync;
	foreign: boolean;
	timeout: number;
	/** The owner-lock wait; the connection's `timeout` is used when absent. */
	wait?: number;
	bigint: boolean;
	lock: string;
}

const JOURNALS: readonly string[] = ["wal", "truncate", "delete"];
const SYNCS: readonly string[] = ["off", "normal", "full", "extra"];

/** The storage kind for `path`: memory for SQLite's in-memory and temporary names, else `storage` resolved. */
export function resolveStorage(path: string, storage: storage): StorageKind {
	if (path === ":memory:" || path === "") return "memory";
	return storage === "auto" ? detect() : storage;
}

/**
 * The storage an attach or backup target gets when the caller doesn't ask for one: the connection's own, except that a
 * memory connection has no file behind it, so its target goes where the environment keeps files (`storage: "auto"`,
 * resolved at the target) instead of silently creating an in-memory database under the name. An in-memory database is
 * attached or written with an explicit `storage: "memory"`.
 */
export function targetStorage(own: StorageKind, requested: storage | undefined): storage {
	return requested ?? (own === "memory" ? "auto" : own);
}

/** Validates `options` and fills in the defaults. */
export function settings(path: unknown, options: unknown): Settings {
	if (typeof path !== "string") throw new TypeError("sqlite-wasm: the path must be a string");
	if (options === null || typeof options !== "object") throw new TypeError("sqlite-wasm: options must be an object");
	const {
		storage = "auto",
		readonly = false,
		create = true,
		journal = "wal",
		sync = "normal",
		foreign = true,
		timeout = 5000,
		wait,
		bigint = false,
		lock = "beside"
	} = options as options;
	if (!isStorage(storage)) throw new TypeError(`sqlite-wasm: unknown storage "${String(storage)}"`);
	for (const [name, flag] of Object.entries({ readonly, create, foreign, bigint })) {
		if (typeof flag !== "boolean") throw new TypeError(`sqlite-wasm: the ${name} option must be a boolean`);
	}
	if (!JOURNALS.includes(journal)) throw new TypeError(`sqlite-wasm: journal must be one of ${JOURNALS.join(", ")}`);
	if (!SYNCS.includes(sync)) throw new TypeError(`sqlite-wasm: sync must be one of ${SYNCS.join(", ")}`);
	if (!Number.isSafeInteger(timeout) || timeout < 0) throw new TypeError("sqlite-wasm: timeout must be a non-negative integer");
	if (
		wait !== undefined &&
		(typeof wait !== "number" || Number.isNaN(wait) || wait < 0 || (wait !== Infinity && !Number.isSafeInteger(wait)))
	) {
		throw new TypeError("sqlite-wasm: wait must be a non-negative integer or Infinity");
	}
	if (typeof lock !== "string" || lock === "") throw new TypeError('sqlite-wasm: lock must be "beside", "temp", "db" or a folder path');
	const resolved: Settings = {
		storage: resolveStorage(path, storage),
		readonly,
		create: create && !readonly,
		journal,
		sync,
		foreign,
		timeout,
		bigint,
		lock
	};
	if (wait !== undefined) resolved.wait = wait;
	return resolved;
}

/** Applies the connection settings (see the file overview for the order). */
function configure(connection: Connection, resolved: Settings): void {
	execute(connection, "PRAGMA locking_mode = EXCLUSIVE");
	const [row] = query(connection, resolved.readonly ? "PRAGMA journal_mode" : `PRAGMA journal_mode = ${resolved.journal}`);
	if ((row as { journal_mode: string }).journal_mode !== "wal") {
		execute(connection, "PRAGMA locking_mode = NORMAL");
		// Leaving EXCLUSIVE mode doesn't drop the lock the journal_mode read took; SQLite lets go when the next read
		// transaction ends. Run that transaction now, so an idle connection holds no lock between statements.
		execute(connection, "SELECT 1 FROM sqlite_schema LIMIT 1");
	}
	execute(connection, `PRAGMA synchronous = ${resolved.sync}; PRAGMA foreign_keys = ${resolved.foreign ? "ON" : "OFF"}`);
}

/** A database file claimed for one connection or attachment: the name SQLite opens, the lock in effect, and how to give it back. */
export interface Claim {
	name: string;
	lock: string;
	/** Undoes the claim at once; the promise settles when the driver's own release has finished (never rejects). */
	release: (discard?: boolean) => Promise<void>;
}

/**
 * Loads the driver for one database file, lets it prepare the file (when it has a `prepare` hook) and routes the
 * resulting name to it. `release()` undoes both: the route, then the driver's `release` hook.
 */
export async function claim(shared: Runtime, storage: StorageKind, options: DriverOptions): Promise<Claim> {
	const driver = await load(storage, options);
	const name = driver.prepare ? await driver.prepare(options.path, options) : options.path;
	return link(shared, storage, driver, name, options);
}

/** `claim()` for a driver module `ready()` loaded: takes the lock without waiting. */
export function claimSync(shared: Runtime, storage: StorageKind, options: DriverOptions): Claim {
	const driver = loadSync(storage, options);
	if (driver.prepare && !driver.prepareSync) throw new error(`storage "${storage}" can't be opened with openSync()`, SQLITE_CANTOPEN);
	const name = driver.prepareSync ? driver.prepareSync(options.path, options) : options.path;
	return link(shared, storage, driver, name, options);
}

/** Routes the prepared `name` to its driver; the claim's `release()` undoes the route, then the driver's `release` hook. */
function link(shared: Runtime, storage: StorageKind, driver: StorageDriver, name: string, options: DriverOptions): Claim {
	const free = (discard = false): Promise<void> =>
		// A driver's release failure has nowhere to go (close is synchronous); the promise only says when it is done.
		Promise.resolve(driver.release?.(name, discard, options)).then(
			() => {},
			() => {}
		);
	let unroute: () => void;
	try {
		// Keyed by storage kind: two connections to one file may each bring their own driver object of the same kind.
		unroute = shared.router.register(name, driver, storage);
	} catch (thrown) {
		// The driver's release runs at once even though only its completion is awaited.
		void free();
		throw new error((thrown as Error).message, SQLITE_CANTOPEN);
	}
	// A claim on real storage also decides where a main-database file SQLite opens on its own goes (VACUUM INTO's
	// target): the router keeps one persistent driver for those. Only after the route registered, so a claim that
	// failed to register does not leave its released driver behind as the persistent one.
	if (storage !== "memory") shared.router.persist(driver, storage);
	return {
		name,
		lock: driver.held?.(name) ?? "none",
		release: (discard = false) => {
			unroute();
			return free(discard);
		}
	};
}

/**
 * Opens `path` with resolved settings and returns its connection state. `extra` goes to the driver factory along with
 * the public options (the worker host passes its OPFS `root`, `locks` and `wait` this way).
 */
export async function connect(path: string, resolved: Settings, extra: Record<string, unknown> = {}): Promise<Connection> {
	const shared = await runtime();
	const claimed = await claim(shared, resolved.storage, driverOptions(path, resolved, extra));
	let connection: Connection;
	try {
		connection = attach(shared, claimed, path, resolved, extra);
	} catch (thrown) {
		await claimed.release();
		throw thrown;
	}
	try {
		// The "db" lock checks for another process before anything (the journal mode) is changed in the file.
		if (connection.lock === "db") await check(connection);
		configure(connection, resolved);
		if (connection.lock === "db" && !connection.readonly) await mark(connection);
	} catch (thrown) {
		detach(connection);
		await claimed.release();
		throw thrown;
	}
	return connection;
}

/** What the driver is told about the file `connect()` opens. */
function driverOptions(path: string, resolved: Settings, extra: Record<string, unknown>): DriverOptions {
	return {
		...extra,
		path,
		readonly: resolved.readonly,
		create: resolved.create,
		timeout: resolved.timeout,
		// Per open: a `wait` given here wins over the host's default for the OPFS driver.
		...(resolved.wait === undefined ? {} : { wait: resolved.wait }),
		lock: resolved.lock
	};
}

/** Opens the claimed file in SQLite and returns the connection state; on failure the handle is closed and the claim is left to the caller. */
function attach(shared: Runtime, claimed: Claim, path: string, resolved: Settings, extra: Record<string, unknown>): Connection {
	const { exports, memory } = shared.instance;
	const flags =
		(resolved.readonly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | (resolved.create ? SQLITE_OPEN_CREATE : 0)) | SQLITE_OPEN_EXRESCODE;
	const name = memory.allocCString(claimed.name);
	const out = memory.alloc(4);
	const rc = exports.sqlite3_open_v2(name.pointer, out, flags, 0);
	const db = memory.view().getUint32(out, true);
	memory.free(name.pointer);
	memory.free(out);
	if (rc !== SQLITE_OK) {
		const failed = new error(memory.readCString(exports.sqlite3_errmsg(db)) as string, rc);
		exports.sqlite3_close_v2(db);
		throw failed;
	}
	exports.sqlite3_busy_timeout(db, resolved.timeout);
	return {
		runtime: shared,
		db,
		path,
		storage: resolved.storage,
		readonly: resolved.readonly,
		create: resolved.create,
		timeout: resolved.timeout,
		wait: resolved.wait,
		journal: resolved.journal,
		bigint: resolved.bigint,
		requested: resolved.lock,
		lock: claimed.lock,
		extra,
		closing: [],
		statements: new Set(),
		routes: new Map([["main", claimed.release]]),
		closed: Promise.resolve()
	};
}

/** Closes the SQLite handle of a connection whose setup failed. */
function detach(connection: Connection): void {
	connection.runtime.instance.exports.sqlite3_close_v2(connection.db);
	connection.db = 0;
}

/**
 * The synchronous `connect()`: the same steps, with the pieces `ready()` already loaded and no waiting, so a lock
 * another live process holds fails at once with SQLITE_BUSY.
 */
export function connectSync(path: string, resolved: Settings): Connection {
	const shared = loadedRuntime();
	if (!shared || !loaded) throw new Error("sqlite-wasm: openSync() needs the runtime loaded first: await sqlite.ready()");
	const claimed = claimSync(shared, resolved.storage, driverOptions(path, resolved, {}));
	let connection: Connection;
	try {
		connection = attach(shared, claimed, path, resolved, {});
	} catch (thrown) {
		void claimed.release();
		throw thrown;
	}
	try {
		if (connection.lock === "db") checkSync(connection, loaded);
		configure(connection, resolved);
		if (connection.lock === "db" && !connection.readonly) markSync(connection, loaded.host);
	} catch (thrown) {
		detach(connection);
		void claimed.release();
		throw thrown;
	}
	return connection;
}

/** The table the "db" lock keeps its rows in. */
export const LOCK_TABLE = "_cldmv_lock";
/** How often the "db" lock looks again while a live process's row is there, in ms. */
const LOCK_POLL = 25;

/** This process's host name and a liveness check for a pid on it (Node only; the "db" lock exists only there). */
interface Processes {
	host: string;
	alive(pid: number): boolean;
}

/** The processes helper once `ready()` or a first "db" lock has loaded it. */
let loaded: Processes | undefined;

const processes = async (): Promise<Processes> => (loaded ??= await node('the "db" lock').processes());

/** The rows of `_cldmv_lock` that name another live process on this host. */
function others(connection: Connection, { host, alive }: Processes): { pid: number; host: string; started: string }[] {
	if (query(connection, "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?", [LOCK_TABLE]).length === 0) return [];
	const rows = query(connection, `SELECT pid, host, started FROM ${LOCK_TABLE}`) as { pid: number; host: string; started: string }[];
	return rows.filter((each) => each.host === host && each.pid !== process.pid && alive(each.pid));
}

/** The SQLITE_BUSY error for a database another live process has open. */
function occupied(connection: Connection, first: { pid: number; host: string; started: string }): error {
	return new error(`database "${connection.path}" is open in process ${first.pid} on ${first.host} (lock "db")`, SQLITE_BUSY, undefined, {
		owner: { pid: first.pid, hostname: first.host, started: first.started }
	});
}

/**
 * The "db" lock: a row in `_cldmv_lock` naming the process that has the database open. Opening refuses with
 * SQLITE_BUSY (after waiting up to `wait`, which defaults to `timeout`) while a row names another live process on this host. A writable open
 * then removes the stale rows (dead processes, other hosts) and adds its own, which close removes again; a read-only
 * open only checks. Other connections of this process don't count as a second process. This detects a second
 * process; two processes opening at the same instant can both get through.
 */
async function check(connection: Connection): Promise<void> {
	const helper = await processes();
	// Locking first, as in configure(): a file in WAL mode only opens in exclusive mode.
	execute(connection, "PRAGMA locking_mode = EXCLUSIVE");
	const deadline = Date.now() + (connection.wait ?? connection.timeout);
	for (let live = others(connection, helper); live.length > 0; live = others(connection, helper)) {
		if (Date.now() >= deadline) throw occupied(connection, live[0] as { pid: number; host: string; started: string });
		await new Promise((resolve) => setTimeout(resolve, LOCK_POLL));
	}
}

/** `check()` without waiting. */
function checkSync(connection: Connection, helper: Processes): void {
	execute(connection, "PRAGMA locking_mode = EXCLUSIVE");
	const [first] = others(connection, helper);
	if (first) throw occupied(connection, first);
}

/** Writes this connection's "db" lock row (see `check()`), removed again on close. */
async function mark(connection: Connection): Promise<void> {
	markSync(connection, (await processes()).host);
}

/** `mark()` once the host name is known. */
function markSync(connection: Connection, host: string): void {
	const started = new Date().toISOString();
	execute(connection, `CREATE TABLE IF NOT EXISTS ${LOCK_TABLE} (pid INTEGER NOT NULL, host TEXT NOT NULL, started TEXT NOT NULL)`);
	query(connection, `DELETE FROM ${LOCK_TABLE} WHERE host != ? OR pid != ?`, [host, process.pid]);
	query(connection, `INSERT INTO ${LOCK_TABLE} (pid, host, started) VALUES (?, ?, ?)`, [process.pid, host, started]);
	connection.closing.push(() => {
		query(connection, `DELETE FROM ${LOCK_TABLE} WHERE pid = ? AND host = ? AND started = ?`, [process.pid, host, started]);
	});
}

/**
 * Loads everything a synchronous open needs in Node: the wasm runtime, the file storage driver and the process
 * helper. Resolves once they are cached, and can be called again at no cost.
 */
export async function ready(): Promise<void> {
	await runtime();
	await preload("fs");
	await processes();
}

/** Opens a database. */
export async function open(path: string, options: options = {}): Promise<database> {
	const resolved = settings(path, options);
	return new database(await connect(path, resolved));
}

/**
 * Opens a database without waiting, in Node, after `await sqlite.ready()`. It takes the same options and returns the
 * same `database` as `open()`, except that `storage` can only be the files driver and a lock another live process holds
 * fails at once with SQLITE_BUSY: `timeout` (default 0 here) and `wait`, when given, must be 0.
 */
export function openSync(path: string, options: options = {}): database {
	// A lock can't be waited for here, so the timeout defaults to 0 instead of `open()`'s 5000.
	const resolved = settings(path, options !== null && typeof options === "object" ? { timeout: 0, ...options } : options);
	if (!loadedRuntime() || !loaded) throw new Error("sqlite-wasm: openSync() needs the runtime loaded first: await sqlite.ready()");
	if (resolved.storage !== "fs")
		throw new TypeError(`sqlite-wasm: openSync() only works with the files storage (this is "${resolved.storage}")`);
	if (resolved.timeout !== 0 || (resolved.wait !== undefined && resolved.wait !== 0)) {
		throw new TypeError("sqlite-wasm: openSync() can't wait for a lock: timeout (and wait) must be 0");
	}
	return new database(connectSync(path, resolved));
}

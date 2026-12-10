/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/vfs/registry.mts
 *	@Date: 2026-11-25T01:43:39-08:00 (1795599819)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T17:30:03-08:00 (1796866203)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Storage driver registry: maps a `storage` option to the module that implements it and loads that
 * module on first use.
 *
 * Each driver module exports one factory, `create(options)`, which returns a `VfsDriver` (or a promise of one, for
 * drivers that must open handles asynchronously, like OPFS). The factory runs once per database file the API opens:
 * for `sqlite.open()`, for `db.attach()` and for the target of `db.backup()`. A driver decides for itself what it
 * shares between those calls; the memory driver, for example, is one object per process so that reopening a name
 * finds its data again.
 *
 * Drivers are imported lazily (never at import time, and only the one asked for), so a browser bundle doesn't pull in
 * `node:fs` and the package can be loaded through require(esm).
 */
import { error } from "../api/error.mts";
import { SQLITE_CANTOPEN } from "../core/constants.mts";
import type { VfsDriver } from "../core/vfs-imports.mts";
import { MemoryDriver } from "./memory.mts";
import { node } from "../core/platform.mts";

/** A concrete storage kind ("auto" resolves to one of these). */
export type StorageKind = "memory" | "fs" | "opfs";

/** What a driver factory is told about the file it is opened for. */
export interface DriverOptions {
	/** The database path as the caller passed it. */
	path: string;
	/** Opened read-only. */
	readonly: boolean;
	/** The file may be created. */
	create: boolean;
	/** Busy timeout in milliseconds; also how long opening waits for another process or tab to let go. */
	timeout: number;
	/** How long opening waits for another process or tab to let go, in ms; `timeout` when absent. */
	wait?: number;
	/** The cross-process lock: "beside", "temp", "db" or a folder path (node-fs only; other drivers ignore it). */
	lock: string;
}

/**
 * A driver as a module's `create()` returns it. Drivers whose files must be made ready asynchronously before SQLite
 * touches them (OPFS: a Web Lock plus sync access handles for the database, -journal and -wal; node-fs: the owner
 * lock) add hooks:
 *   - `prepare(path, options)` runs before sqlite3_open_v2 / ATTACH and resolves to the name SQLite opens;
 *   - `release(name)` runs after sqlite3_close_v2 / DETACH (and when an open or attach fails after `prepare`). Close
 *     is synchronous, so a promise it returns is not awaited and its rejection is ignored;
 *     `discard` asks the driver to also remove the database file when it is empty (a claim whose statement failed);
 *   - `held(name)` reports the lock kind in effect for a prepared name (`db.info.lock`).
 */
export interface StorageDriver extends VfsDriver {
	prepare?(path: string, options: DriverOptions): Promise<string>;
	/** Like `prepare()`, without waiting: fails with SQLITE_BUSY at once while another process holds the file. */
	prepareSync?(path: string, options: DriverOptions): string;
	/** `claim` is the options object `prepare()` was given: it says which of several preparations of one name to give back. */
	release?(name: string, discard?: boolean, claim?: object): unknown;
	held?(name: string): string;
}

/** The shape of a driver module (src/vfs/<kind>.mts). */
export interface DriverModule {
	create(options: DriverOptions): StorageDriver | Promise<StorageDriver>;
}

let memory: MemoryDriver | undefined;

/** The process-wide memory driver; also the router's fallback for temporary files. */
export function sharedMemory(): MemoryDriver {
	memory ??= new MemoryDriver();
	return memory;
}

/**
 * Driver loaders. Each driver module is imported on first use only, so Node never loads OPFS code. The node-fs driver
 * comes through the Node capabilities (core/platform.mts), so the browser entries' graph never reaches it.
 */
/** Driver modules already loaded, by kind; what the synchronous open reads. */
const loaded = new Map<StorageKind, DriverModule>();

const loaders: Record<StorageKind, () => Promise<DriverModule>> = {
	memory: async () => ({ create: sharedMemory }),
	fs: () => node('storage "fs"').fs(),
	opfs: () => import("./opfs.mts")
};

/**
 * Replaces the loader for `kind` and returns the previous one. Internal: tests use it to stand in drivers, and a phase
 * that adds a driver module can try it before the static import above is switched over.
 */
export function install(kind: StorageKind, loader: () => Promise<DriverModule>): () => Promise<DriverModule> {
	const previous = loaders[kind];
	loaders[kind] = loader;
	// A replaced loader means the cached module is no longer the one to use.
	loaded.delete(kind);
	return previous;
}

/** The globals `detect()` looks at. */
export interface Environment {
	process?: { versions?: { node?: string } };
	FileSystemSyncAccessHandle?: unknown;
}

/**
 * The storage "auto" means here: files in Node, OPFS in a dedicated browser worker. Anywhere else (a browser main
 * thread, a shared or service worker) there is no persistent synchronous storage, and "auto" refuses with an error
 * that says what to do instead; `storage: "memory"` still works there.
 */
export function detect(scope: Environment = globalThis as Environment): StorageKind {
	if (typeof scope.process?.versions?.node === "string") return "fs";
	// FileSystemSyncAccessHandle is exposed in dedicated workers only.
	if (typeof scope.FileSystemSyncAccessHandle === "function") return "opfs";
	throw new error(
		'storage "auto" needs Node.js or a dedicated browser worker with OPFS; on a browser main thread run the database in a worker (@cldmv/sqlite-wasm/worker), or pass storage: "memory"',
		SQLITE_CANTOPEN
	);
}

/** Whether `value` names a storage kind or "auto". */
export function isStorage(value: unknown): value is StorageKind | "auto" {
	return value === "auto" || (typeof value === "string" && Object.hasOwn(loaders, value));
}

/** Loads the driver module for `kind` (once; later calls get the cached module). */
async function module(kind: StorageKind): Promise<DriverModule> {
	const cached = loaded.get(kind);
	if (cached) return cached;
	const found = await loaders[kind]();
	loaded.set(kind, found);
	return found;
}

/** Loads the driver module for `kind` and creates a driver for one database file. */
export async function load(kind: StorageKind, options: DriverOptions): Promise<StorageDriver> {
	let found: DriverModule;
	try {
		found = await module(kind);
	} catch (thrown) {
		if (thrown instanceof error) throw thrown;
		// A driver whose runtime is missing here (node:fs in a browser bundle) fails on import.
		throw new error(`storage "${kind}" is not available here: ${(thrown as Error).message}`, SQLITE_CANTOPEN, undefined, { cause: thrown });
	}
	return found.create(options);
}

/** Loads the driver module for `kind` ahead of time, so `loadSync()` can create drivers for it. */
export async function preload(kind: StorageKind): Promise<void> {
	try {
		await module(kind);
	} catch (thrown) {
		if (thrown instanceof error) throw thrown;
		throw new error(`storage "${kind}" is not available here: ${(thrown as Error).message}`, SQLITE_CANTOPEN, undefined, { cause: thrown });
	}
}

/**
 * Creates a driver for one database file from a module `preload()` (or an earlier `load()`) already loaded. Throws when
 * the module isn't loaded yet, or when its factory is asynchronous.
 */
export function loadSync(kind: StorageKind, options: DriverOptions): StorageDriver {
	const found = loaded.get(kind);
	if (!found) throw new error(`storage "${kind}" is not loaded yet: await sqlite.ready() first`, SQLITE_CANTOPEN);
	const driver = found.create(options);
	if (typeof (driver as { then?: unknown }).then === "function") {
		throw new error(`storage "${kind}" opens asynchronously, so it can't be opened with openSync()`, SQLITE_CANTOPEN);
	}
	return driver as StorageDriver;
}

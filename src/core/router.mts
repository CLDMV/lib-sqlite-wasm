/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/core/router.mts
 *	@Date: 2026-11-25T01:43:39-08:00 (1795599819)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:12-08:00 (1795642212)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A VFS driver that routes each file to the storage driver of the database it belongs to.
 *
 * Every connection in the process shares one module instance (see src/api/runtime.mts), and an instance has exactly
 * one VFS. The router is that VFS's driver. A connection registers its database name with the driver that should
 * store it before calling sqlite3_open_v2(); SQLite's own files for that database (`<name>-journal`, `<name>-wal`,
 * `<name>-mj…` super-journals) are matched by prefix. Files SQLite opens without a name (temporary files) go to the
 * fallback driver, which is the shared memory driver.
 *
 * SQLite can also open a main-database file no connection ever registered: `VACUUM INTO` opens its target through the
 * VFS in the middle of the statement. That file belongs in real storage, so the API tells the router which persistent
 * driver to hold such files with (`persist()`, called for every claim on real storage), and the route of an unclaimed
 * main database lives exactly as long as the file itself does — its companion files then route by prefix, and the name
 * is unclaimed again once SQLite closes the file.
 */
import { error } from "../api/error.mts";
import { SQLITE_CANTOPEN, SQLITE_OK, SQLITE_OPEN_MAIN_DB } from "./constants.mts";
import type { VfsDriver } from "./vfs-imports.mts";

/** A registered name, the key of the storage it belongs to, and how many registrations hold it. */
interface Entry {
	driver: VfsDriver;
	key: unknown;
	count: number;
}

/** Thrown by `register()` when a name is already registered with a different driver. */
export class RouteConflict extends Error {}

/** Routes VFS calls by file name (on open) and by file id (afterwards). */
export class VfsRouter implements VfsDriver {
	readonly #fallback: VfsDriver;
	readonly #names = new Map<string, Entry>();
	readonly #files = new Map<number, VfsDriver>();
	/** The persistent driver (with the key its claims register under) that unclaimed main-database files go to. */
	#persistent: { driver: VfsDriver; key: unknown } | undefined;
	/** The routes this router created for unclaimed main-database files, by file id; undone when the file closes. */
	readonly #unclaimed = new Map<number, () => void>();

	constructor(fallback: VfsDriver) {
		this.#fallback = fallback;
	}

	/**
	 * Marks `driver` (registering its claims under `key`) as where a main-database file nobody claimed goes. The API
	 * calls it for every claim on real storage: SQLite opens the target of `VACUUM INTO` through the VFS on its own,
	 * and that file belongs where the databases live, not in the temporary-file fallback.
	 */
	persist(driver: VfsDriver, key: unknown): void {
		this.#persistent = { driver, key };
	}

	/**
	 * Sends `name` (and the driver's full pathname for it) to `driver` until the returned function is called. Names are
	 * reference counted, so two connections to the same database can each register and release it.
	 *
	 * `key` says which drivers are interchangeable for one name; it defaults to the driver itself. Drivers of one
	 * storage kind that keep their per-file state process-wide (the node-fs driver) pass the kind, so two connections
	 * to one file can each bring their own driver object; the name stays routed to the first one.
	 */
	register(name: string, driver: VfsDriver, key: unknown = driver): () => void {
		const names = [...new Set([name, driver.fullPathname(name)])];
		for (const each of names) {
			const entry = this.#names.get(each);
			if (entry && entry.key !== key) throw new RouteConflict(`"${each}" is already open with another storage driver`);
		}
		for (const each of names) {
			const entry = this.#names.get(each);
			if (entry) entry.count++;
			else this.#names.set(each, { driver, key, count: 1 });
		}
		let released = false;
		return () => {
			if (released) return;
			released = true;
			for (const each of names) {
				const entry = this.#names.get(each) as Entry;
				if (--entry.count === 0) this.#names.delete(each);
			}
		};
	}

	/** The driver for a file name: an exact match, else the longest registered name followed by "-", else the fallback. */
	route(name: string): VfsDriver {
		const exact = this.#names.get(name);
		if (exact) return exact.driver;
		let best: string | undefined;
		for (const registered of this.#names.keys()) {
			if (name.length > registered.length && name.startsWith(registered) && name[registered.length] === "-") {
				if (best === undefined || registered.length > best.length) best = registered;
			}
		}
		return best === undefined ? this.#fallback : (this.#names.get(best) as Entry).driver;
	}

	#file(fileId: number): VfsDriver {
		return this.#files.get(fileId) as VfsDriver;
	}

	/**
	 * The driver that opens `name`, plus the route to undo when the file closes (for an unclaimed main database).
	 * A name a claim registered wins; a main-database file SQLite opens on its own goes to the persistent driver and
	 * is routed here for its lifetime, so its companion files route by prefix; everything else falls back.
	 */
	#dispatch(name: string, flags: number): { driver: VfsDriver; unroute?: () => void } {
		const entry = this.#names.get(name);
		if (entry) return { driver: entry.driver };
		if (flags & SQLITE_OPEN_MAIN_DB) {
			if (this.#persistent === undefined)
				throw new error(
					`no storage driver is registered to hold the database file "${name}" (a database opened with real storage registers its driver; without one there is nowhere to put the file)`,
					SQLITE_CANTOPEN
				);
			const unroute = this.register(name, this.#persistent.driver, this.#persistent.key);
			return { driver: this.#persistent.driver, unroute };
		}
		return { driver: this.route(name) };
	}

	open(name: string | null, fileId: number, flags: number): number {
		const { driver, unroute } = name === null ? { driver: this.#fallback } : this.#dispatch(name, flags);
		const rc = driver.open(name, fileId, flags);
		if (rc === SQLITE_OK) {
			this.#files.set(fileId, driver);
			if (unroute !== undefined) this.#unclaimed.set(fileId, unroute);
		} else unroute?.();
		return rc;
	}

	delete(name: string, syncDir: boolean): number {
		return this.route(name).delete(name, syncDir);
	}

	access(name: string, flags: number): boolean {
		return this.route(name).access(name, flags);
	}

	fullPathname(name: string): string {
		return this.route(name).fullPathname(name);
	}

	read(fileId: number, target: Uint8Array, offset: number): number {
		return this.#file(fileId).read(fileId, target, offset);
	}

	write(fileId: number, data: Uint8Array, offset: number): number {
		return this.#file(fileId).write(fileId, data, offset);
	}

	truncate(fileId: number, size: number): number {
		return this.#file(fileId).truncate(fileId, size);
	}

	sync(fileId: number, flags: number): number {
		return this.#file(fileId).sync(fileId, flags);
	}

	size(fileId: number): number {
		return this.#file(fileId).size(fileId);
	}

	lock(fileId: number, level: number): number {
		return this.#file(fileId).lock(fileId, level);
	}

	unlock(fileId: number, level: number): number {
		return this.#file(fileId).unlock(fileId, level);
	}

	checkReserved(fileId: number): boolean {
		return this.#file(fileId).checkReserved(fileId);
	}

	close(fileId: number): number {
		const driver = this.#file(fileId);
		this.#files.delete(fileId);
		this.#unclaimed.get(fileId)?.();
		this.#unclaimed.delete(fileId);
		return driver.close(fileId);
	}

	sectorSize(fileId: number): number {
		return this.#file(fileId).sectorSize(fileId);
	}

	deviceCharacteristics(fileId: number): number {
		return this.#file(fileId).deviceCharacteristics(fileId);
	}
}

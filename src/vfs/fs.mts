/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: src/vfs/fs.mts
 *	@Date: 2026-11-25T01:49:24-08:00 (1795600164)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T19:37:14-08:00 (1796873834)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Node storage driver: real files on disk through synchronous `node:fs` calls.
 *
 * Locking works on two levels:
 *
 * - Across processes, a main database is owned by one process at a time. Opening it takes an owner lock: a directory
 *   `<db>.lock/` holding `owner.json` ({ pid, hostname, started }). The directory is built under a temporary name and
 *   renamed into place, so it appears atomically and always with its owner file. A lock whose pid is dead on this
 *   host is stale and gets taken over; a live owner makes the open wait up to `wait` ms (`timeout` when `wait` is not given) and then fail with
 *   SQLITE_BUSY. Node has no fcntl locks, which is why this exists; native SQLite doesn't know about it.
 * - Within the process, the lock levels SQLite asks for (shared, reserved, pending, exclusive) are tracked in JS per
 *   file (by device and inode, so a renamed folder doesn't split them), shared by every driver object, so two connections in
 *   one process arbitrate like they would on disk. A `<db>.lock/` that moves with a renamed folder is still the one this process
 *   holds: another open of the new path shares it, and closing removes it where it now is (found through the directory kept
 *   open, `/proc/self/fd`, so on Linux only; elsewhere the moved folder is left and the next open takes it over as stale).
 *
 * Taking over a stale lock is itself serialized: the taker first claims `<db>.lock/reap` (the same kind of lock, one
 * level down), checks that the stale owner is still the one it saw, and only then removes the directory. Two takers
 * can't both remove it, and a taker that sees a fresh owner backs off.
 *
 * Where the owner lock lives is the `lock` option `sqlite.open()` passes to `prepare()` (DESIGN.md, "Lock option"):
 *   - "beside" (default): `<db>.lock/`, falling back to "temp" only when nothing can be created in the database's folder
 *     (a read-only database in a folder this process can't write to) and no lock is in the way. A lock that is there is
 *     read first: in use (also on another machine) or unreadable is busy, a leftover is passed by. Where the folder can
 *     be written, a lock that can't be placed or cleared (a refused rename) is busy;
 *   - "temp": `<os.tmpdir()>/cldmv-sqlite-locks-<uid>/<sha256 of the real path>/`, private to the user: the root is
 *     created with mode 0700 and refused when it is a symlink, isn't a directory, belongs to another user, or is group-
 *     or world-writable. Every process of one user finds the same root. Where there are no uids (Windows) it is
 *     `cldmv-sqlite-locks/`, unchecked;
 *   - a folder path: `<folder>/<sha256 of the real path>/`;
 *   - "db": no folder at all; `sqlite.open()` keeps a row in a `_cldmv_lock` table instead (detects, doesn't prevent).
 * The hash is of the file's resolved real path, so two paths to one file (a symlink, `..`) share one lock. A file
 * opened without `prepare()` (the driver used on its own) gets the "beside" lock at open, as before.
 *
 * The journal, WAL and super-journal SQLite keeps beside a database are created with 0644 when the database is readable by its
 * group and by everyone, otherwise 0600, less the umask; they are opened with O_NOFOLLOW, and owner and group are never changed.
 * One of ours that was already there is only ever narrowed to that mode.
 *
 * Temporary files SQLite asks for without a name (sorts, temp tables, statement journals) hold database data, so they go
 * in a folder private to this process: made on first use with `mkdtemp` (mode 0700) under `os.tmpdir()`, files inside it
 * created exclusively with mode 0600, and the folder removed when the process exits normally.
 */
import {
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	fdatasyncSync,
	readdirSync,
	lstatSync,
	mkdtempSync,
	fstatSync,
	fsyncSync,
	ftruncateSync,
	mkdirSync,
	rmdirSync,
	openSync,
	readFileSync,
	readlinkSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	accessSync,
	realpathSync,
	unlinkSync,
	writeFileSync,
	writeSync
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createHash, randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { error } from "../api/error.mts";
import {
	SQLITE_ACCESS_EXISTS,
	SQLITE_ACCESS_READWRITE,
	SQLITE_BUSY,
	SQLITE_CANTOPEN,
	SQLITE_FULL,
	SQLITE_IOCAP_POWERSAFE_OVERWRITE,
	SQLITE_IOERR_DELETE_NOENT,
	SQLITE_IOERR_SHORT_READ,
	SQLITE_LOCK_NONE,
	SQLITE_LOCK_PENDING,
	SQLITE_LOCK_RESERVED,
	SQLITE_LOCK_SHARED,
	SQLITE_OK,
	SQLITE_OPEN_CREATE,
	SQLITE_OPEN_DELETEONCLOSE,
	SQLITE_OPEN_EXCLUSIVE,
	SQLITE_OPEN_MAIN_DB,
	SQLITE_OPEN_MAIN_JOURNAL,
	SQLITE_OPEN_READONLY,
	SQLITE_OPEN_SUPER_JOURNAL,
	SQLITE_OPEN_WAL
} from "../core/constants.mts";
import type { VfsDriver } from "../core/vfs-imports.mts";

/** xSync flag: only the data needs to reach the disk, not the metadata (sqlite3.h). */
const SQLITE_SYNC_DATAONLY = 0x10;
/** How long the owner-lock wait sleeps between attempts, in ms. */
const POLL_MS = 25;
/** Default for `options.timeout`, in ms. */
const DEFAULT_TIMEOUT = 5000;

/** Options for `create()`. */
export interface options {
	/** The busy timeout `sqlite.open()` passes; the default for `wait`. Default 5000. */
	timeout?: number;
	/**
	 * How long opening a database waits for another process's owner lock before SQLITE_BUSY, in ms. `0` fails at once,
	 * `Infinity` waits for as long as it takes. Defaults to `timeout`.
	 */
	wait?: number;
}

/** Options for `prepare()`; `sqlite.open()` passes its own (path, readonly and create are not used here). */
export interface preparation {
	/** The open's busy timeout; the default for `wait`. */
	timeout?: number;
	/** How long to wait for another process's lock, in ms; `timeout`, else the driver's own wait, when omitted. */
	wait?: number;
	/** "beside" (default), "temp", "db" or a folder path. */
	lock?: string;
}

/** A database `prepare()` has set up: the lock kind in effect and its folder (none for "db"). */
interface prepared {
	kind: string;
	directory: string | undefined;
	/** The owner lock this preparation holds a reference to (none for "db"). */
	lock: held | undefined;
	count: number;
	/** Whether the file didn't exist when the lock was first taken, so an empty one after a failure is this library's own. */
	created: boolean;
	/** The database file's device and inode once known (when prepared, or when SQLite first opens it). */
	file: string | undefined;
	/** The lock on that file's identity taken at prepare time ("temp" and folder kinds, for a file that already exists). */
	guard: held | undefined;
}

/** The contents of `owner.json`. */
interface owner {
	pid: number;
	hostname: string;
	started: string;
	/** Tells this lock from every other one, including one written in the same millisecond. */
	id?: string;
	/** Which module instance (the process's main thread or one of its worker threads) took the lock. */
	instance?: string;
	/** When the holding process started, in ms since the epoch (from its uptime; the same in every thread). */
	since?: number;
	/** Linux only: the holding process's start time in clock ticks since boot (`/proc/<pid>/stat`, field 22). */
	ticks?: string;
}

/** An owner lock this process holds, shared by every handle open on the same database. */
interface held {
	record: owner;
	count: number;
	/** Where the lock directory was last known to be; a "beside" lock moves when its folder is renamed. */
	directory: string;
	/** The lock directory's device and inode: the same folder under a new path is still this lock. */
	identity: string | undefined;
	/** Linux only: the lock directory held open, so `/proc/self/fd` can say where it is now. */
	fd: number | undefined;
}

/** An open file. */
interface handle {
	fd: number;
	path: string;
	deleteOnClose: boolean;
	/** The owner lock, for a main database. */
	lock?: held;
	/** The lock on the file's identity that a "temp" or custom-folder database takes besides its path-named one. */
	identity?: held;
	/** The file's device and inode: what the in-process SQLite lock levels are keyed by (a rename keeps them). */
	key: string;
	/** Whether it is a main database: the files created beside it follow its mode. */
	main: boolean;
	/** A newly created journal whose directory entry becomes durable with the file's first sync (once). */
	dirSync: boolean;
}

/** This host's name; constant for the process's lifetime, but not free to read (node:os reads the kernel). */
let hostName: string | undefined;
function host(): string {
	return (hostName ??= hostname());
}

/** Owner locks this process holds. */
const owners = new Set<held>();
/** Databases `prepare()` set up, by resolved path; shared by every driver object in the process. */
const preparations = new Map<string, prepared>();
/**
 * The preparation each `prepare()` call's options object made, so `release()` can give back that one even when a newer
 * preparation has since taken the name (a new database at the path a renamed one used to have).
 */
const claims = new WeakMap<object, prepared>();
/** SQLite lock levels per file (device and inode), then per file id; shared by every driver object in the process. */
const levels = new Map<string, Map<number, number>>();
/** Whether the exit handler that releases owner locks and removes the temporary-file folder is registered. */
let exitHook = false;
/** This process's private folder for unnamed temporary files, once made. */
let scratch: string | undefined;

/** Permission bits for what a lock writes: the lock directories and their `owner.json`. */
interface modes {
	directory: number;
	file: number;
}

/**
 * Locks beside a database or in a chosen folder: the process umask decides, so other users who share the database can
 * read the owner record and wait for a live owner instead of failing.
 */
const SHARED: modes = { directory: 0o777, file: 0o666 };
/** Locks under the per-user "temp" root: nobody else needs to read them. */
const PRIVATE: modes = { directory: 0o700, file: 0o600 };

/** The suffix of a file SQLite keeps beside its database: the journal, the WAL, or a super-journal (`-mj` and nine hex digits). */
const COMPANION = /-(?:journal|wal|mj[0-9A-F]{6}9[0-9A-F]{2})$/i;

/**
 * The mode a database's journal, WAL and super-journal get: 0644 when the database is readable by both its group and everyone
 * else, otherwise 0600. A group that may read the database but not everyone can't tell, from the bits, which other group the
 * file will belong to (the creator's), so it gets nothing.
 */
function companionMode(database: number): number {
	return (database & 0o044) === 0o044 ? 0o644 : 0o600;
}

/** Registers, once per process, the exit handler that releases every owner lock and removes the temporary-file folder. */
function onExit(): void {
	if (exitHook) return;
	exitHook = true;
	// Best effort: a normal exit releases every lock still held and removes the temporary files. A killed process leaves
	// a stale lock (taken over later) and its private folder behind.
	process.on("exit", () => {
		for (const entry of [...owners]) release(entry, true);
		if (scratch !== undefined) rmSync(scratch, { recursive: true, force: true });
		scratch = undefined;
	});
}

/** This process's private folder for temporary files: made on first use (mkdtemp, mode 0700). */
function scratchFolder(): string {
	if (scratch === undefined) {
		scratch = mkdtempSync(join(tmpdir(), "sqlite-wasm-"));
		onExit();
	}
	return scratch;
}

/** How often `openFile()` tries again when others create and delete the file between its two opens. */
const OPEN_TRIES = 100;

/**
 * Opens `path` with the open flags `mode` (no O_CREAT/O_EXCL in it) and says whether this call created the file.
 * With `create`, the file is created when missing; with `exclusive` as well, an existing file is an error (EEXIST).
 * Creating is tried first with O_EXCL, so `created` comes from the open itself rather than from a separate check.
 * Undefined when the file (or its folder) doesn't exist and can't be created: also for a symbolic link to a missing file,
 * and after OPEN_TRIES tries at a file that keeps being created and deleted.
 */
function openFile(
	path: string,
	mode: number,
	create: boolean,
	exclusive: boolean,
	permissions: number
): { fd: number; created: boolean } | undefined {
	for (let tries = 0; tries < OPEN_TRIES; tries++) {
		if (create) {
			try {
				return { fd: openSync(path, mode | constants.O_CREAT | constants.O_EXCL, permissions), created: true };
			} catch (error) {
				const code = (error as NodeJS.ErrnoException).code;
				// A missing folder: nothing can be created there.
				if (code === "ENOENT") return undefined;
				if (code !== "EEXIST" || exclusive) throw error;
			}
		}
		try {
			return { fd: openSync(path, mode), created: false };
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			if (!create) return undefined;
			// A link to a missing file is "there" to the create and "missing" to the open, every time.
			if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) return undefined;
			// It existed a moment ago and was deleted before we opened it: try creating it again.
		}
	}
	return undefined;
}

/**
 * The root folder of "temp" locks. On POSIX it is per user and must be private: created with mode 0700, and refused
 * when it is a symlink or not a directory, belongs to another user, or is group- or world-writable (another user could
 * otherwise pre-create it, or plant a link, and see or steal every lock in it).
 */
export function temporaryLocks(): string {
	const uid = process.getuid?.();
	// Windows has no uids (process.getuid is missing) and no shared-tmp permission model to check.
	if (uid === undefined) {
		const root = join(tmpdir(), "cldmv-sqlite-locks");
		mkdirSync(root, { recursive: true });
		return root;
	}
	const root = join(tmpdir(), `cldmv-sqlite-locks-${uid}`);
	mkdirSync(root, { recursive: true, mode: 0o700 });
	const stats = lstatSync(root);
	let problem: string | undefined;
	if (stats.isSymbolicLink()) problem = "is a symbolic link";
	else if (!stats.isDirectory()) problem = "is not a directory";
	else if (stats.uid !== uid) problem = `belongs to uid ${stats.uid}, not ${uid}`;
	else if (stats.mode & 0o022) problem = `is writable by other users (mode ${(stats.mode & 0o777).toString(8)})`;
	if (problem !== undefined) throw new Error(`refusing the temp lock folder "${root}": it ${problem}`);
	return root;
}

/** Blocks the thread for `ms` milliseconds (the driver API is synchronous). */
function sleep(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** A name for a sibling of `path` that no other process or call uses. */
function unique(path: string, suffix: string): string {
	return `${path}.${process.pid}-${randomBytes(6).toString("hex")}.${suffix}`;
}

/** Flushes a directory entry change (create, delete, rename) in `directory` to disk. */
function syncDirectory(directory: string): void {
	/* v8 ignore next 2 -- Windows can't open a directory for fsync and doesn't need it; CI runs on Linux. */
	if (process.platform === "win32") return;
	const fd = openSync(directory, "r");
	try {
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
}

/**
 * Reads `<dir>/owner.json`. `owner` is undefined when the record is missing or isn't a valid one: a leftover nobody can
 * vouch for. `unreadable` says the read itself failed for another reason (no permission, an I/O error): the lock can't be
 * judged, so it counts as in use.
 */
function read(directory: string): { owner: owner | undefined; unreadable: boolean } {
	let text: string;
	try {
		text = readFileSync(join(directory, "owner.json"), "utf8");
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		return { owner: undefined, unreadable: code !== "ENOENT" };
	}
	try {
		const parsed = JSON.parse(text) as Partial<owner>;
		if (
			Number.isSafeInteger(parsed.pid) &&
			(parsed.pid as number) > 0 &&
			typeof parsed.hostname === "string" &&
			typeof parsed.started === "string" &&
			(parsed.id === undefined || typeof parsed.id === "string") &&
			(parsed.instance === undefined || typeof parsed.instance === "string") &&
			(parsed.since === undefined || Number.isFinite(parsed.since)) &&
			(parsed.ticks === undefined || typeof parsed.ticks === "string")
		) {
			return { owner: parsed as owner, unreadable: false };
		}
	} catch {
		// Not JSON: treated like a lock nobody can vouch for.
	}
	return { owner: undefined, unreadable: false };
}

/** `<dir>/owner.json`'s record; undefined when it is missing, invalid or can't be read. */
function readOwner(directory: string): owner | undefined {
	return read(directory).owner;
}

/** Identifies this module instance; worker threads share the pid but each loads its own copy of this file. */
const instance = randomBytes(8).toString("hex");

/** How far apart two readings of one process's start time may be, in ms (the uptime clock isn't exact). */
const SINCE_TOLERANCE = 500;

/** Process `pid`'s start time in clock ticks since boot, where `/proc` has it (Linux); undefined elsewhere. */
function startTicks(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		// The process name (field 2) sits in parentheses and may hold spaces or parentheses itself: parse after the last ")".
		// What follows starts at field 3, so field 22 is the 20th entry.
		const ticks = stat
			.slice(stat.lastIndexOf(")") + 1)
			.trim()
			.split(/\s+/)[19];
		return ticks !== undefined && /^\d+$/.test(ticks) ? ticks : undefined;
	} catch {
		return undefined;
	}
}

/** This process's start time in ms since the epoch, worked out once from its uptime (equal in every thread). */
let processSince: number | undefined;
function since(): number {
	return (processSince ??= Math.round(Date.now() - process.uptime() * 1000));
}

/** This process's Linux start ticks, read once. `null` when `/proc` doesn't have them. */
let processTicks: string | null | undefined;
function ticks(): string | undefined {
	processTicks ??= startTicks(process.pid) ?? null;
	return processTicks ?? undefined;
}

/** Whether this process holds the lock `record` describes, under any key (one database can be reached through several paths). */
function holds(record: owner): boolean {
	for (const entry of owners) if (same(entry.record, record)) return true;
	return false;
}

/**
 * Whether `record`'s process may still be running. An owner on another host can't be checked, so it counts as live.
 * On this host a record that names this very process is stale only when this process doesn't hold it and it was written
 * by another run: the owner crashed and this process (often pid 1 in a container) took its pid. A record this module
 * instance wrote and still holds, under whatever path, is live. Worker threads share the pid, so a record with another
 * instance id is told apart by the process start time, which needs `/proc`; where it can't be read, the record stays
 * live. Records without the newer fields are judged by the pid alone.
 */
function alive(record: owner): boolean {
	if (record.hostname !== host()) return true;
	if (record.pid === process.pid) {
		if (record.instance === undefined) return true;
		if (record.instance === instance) return holds(record);
		const mine = ticks();
		if (record.ticks === undefined || mine === undefined) return true;
		if (record.ticks !== mine) return false;
		return record.since === undefined || Math.abs(record.since - since()) <= SINCE_TOLERANCE;
	}
	try {
		process.kill(record.pid, 0);
	} catch (error) {
		// EPERM: the process exists but belongs to another user.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
	// The pid is in use; a different start time means the pid was reused and the owner is gone. Where the start time
	// can't be read, a live pid stays live.
	if (record.ticks !== undefined) {
		const now = startTicks(record.pid);
		if (now !== undefined && now !== record.ticks) return false;
	}
	return true;
}

/** Whether two owner records (either possibly missing) describe the same lock. */
function same(a: owner | undefined, b: owner | undefined): boolean {
	return a?.pid === b?.pid && a?.hostname === b?.hostname && a?.started === b?.started && a?.id === b?.id && a?.instance === b?.instance;
}

/** Removes a lock directory: renamed away first, so its path is free at once, then deleted. */
function remove(directory: string, root: string, tries = 1): void {
	const grave = unique(root, "dead");
	for (let left = tries; ;) {
		try {
			renameSync(directory, grave);
			break;
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code as string;
			// Someone else removed it already.
			if (code === "ENOENT") return;
			// Windows refuses while another process has the record open, which lasts a moment.
			if (--left <= 0 || !REFUSED.has(code)) throw error;
			sleep(POLL_MS);
		}
	}
	// The grave holds one file (owner.json) and, while a stale lock was being taken over, a `reap` directory with
	// one of its own; removing those directly spares the recursive removal's directory reads.
	try {
		unlinkSync(join(grave, "owner.json"));
		rmdirSync(grave);
	} catch {
		rmSync(grave, { recursive: true, force: true });
	}
}

/**
 * What is at `path`, a link itself rather than what it points to; undefined when there is nothing, or it can't be looked
 * at. Never throws.
 */
function inspect(path: string): { isDirectory(): boolean } | undefined {
	try {
		return lstatSync(path, { throwIfNoEntry: false });
	} catch {
		return undefined;
	}
}

/**
 * Tries once to create the lock directory `directory` with `record` as its owner. True when it did; false when something
 * is already there (or, one level down, when the parent lock has gone away in the meantime); the error code when the
 * rename was refused with nothing there. Throws when something that isn't a folder is in the lock's place, and, marked
 * `uncreatable`, when nothing can be made in the folder at all.
 */
function place(directory: string, root: string, record: owner, modes: modes): boolean | string {
	// Temporary directories sit beside the top-level lock so the rename stays on one filesystem.
	const temp = unique(root, "tmp");
	try {
		mkdirSync(temp, { mode: modes.directory });
	} catch (error) {
		throw Object.assign(error as Error, { uncreatable: UNWRITABLE.has((error as NodeJS.ErrnoException).code as string) });
	}
	writeFileSync(join(temp, "owner.json"), JSON.stringify(record), { mode: modes.file });
	try {
		// Windows lets a folder replace a plain file (or a link), which would delete another tool's without a word. One
		// that appears between this check and the rename is still replaced there.
		if (inspect(directory)?.isDirectory() === false) throw Object.assign(new Error("a file is in the way"), { code: "ENOENT" });
		renameSync(temp, directory);
		return true;
	} catch (error) {
		try {
			rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
		} catch {
			// Another program still has the record open; the stray folder holds no lock.
		}
		const code = (error as NodeJS.ErrnoException).code as string;
		const there = inspect(directory);
		if (there !== undefined && !there.isDirectory()) {
			throw Object.assign(new Error(`ENOTDIR: the lock path is not a folder, '${directory}'`), { code: "ENOTDIR" });
		}
		// Windows answers "access denied", not "exists", for a rename onto a folder (and so may a sticky folder).
		if (REFUSED.has(code)) return there === undefined ? code : false;
		if (code === "EEXIST" || code === "ENOTEMPTY" || code === "ENOENT") return false;
		throw error;
	}
}

/** Result of one attempt at a lock: held by us, held by a live owner, or changed under us (try again at once). */
type attempt = "held" | "busy" | "retry";

/** The error code of the last refused rename of the attempt under way (attempts are synchronous). */
let refusal: string | undefined;

/** One attempt at the lock directory `directory` (`root` is the top-level lock it belongs to). */
function claim(directory: string, root: string, record: owner, modes: modes): attempt {
	const placed = place(directory, root, record, modes);
	if (placed === true) return "held";
	// Refused with nothing there (a scanner holding the record, a lock just being removed): look again later.
	if (placed !== false) {
		refusal = placed;
		return "busy";
	}
	const { owner: found, unreadable } = read(directory);
	// A record that can't be read says nothing about its owner: the lock counts as in use, never as a leftover.
	if (unreadable) return "busy";
	// Released between our attempt and the read.
	if (found === undefined && !existsSync(directory)) return "retry";
	if (found !== undefined && alive(found)) return "busy";
	// A stale lock. Take it over under a nested lock so only one process removes it.
	const reap = join(directory, "reap");
	const reaping = claim(reap, root, record, modes);
	if (reaping !== "held") return reaping;
	const now = read(directory);
	if (!now.unreadable && same(now.owner, found)) {
		try {
			remove(directory, root);
		} catch (error) {
			// Still there: withdraw our marker, so that attempts which follow don't nest one inside another.
			remove(reap, root);
			throw error;
		}
	}
	// Otherwise a new owner took the place between our read and the claim, or the record can't be read now: leave it alone.
	else remove(reap, root);
	return "retry";
}

/** A path's device and inode as one string, or undefined when it can't be read (or the file system has no inodes). Never throws. */
function identify(directory: string): string | undefined {
	let stats;
	try {
		stats = statSync(directory, { bigint: true, throwIfNoEntry: false });
	} catch {
		// Another reason than a missing entry (a folder that can't be searched, say): the path counts as unknown.
		return undefined;
	}
	if (stats === undefined) return undefined;
	/* v8 ignore next -- some Windows and network file systems report inode 0; CI runs on Linux with real inodes. */
	return stats.ino === 0n ? undefined : `${stats.dev}:${stats.ino}`;
}

/** Records a lock directory this process now holds. */
function hold(directory: string, record: owner): held {
	const entry: held = { record, count: 1, directory, identity: identify(directory), fd: undefined };
	owners.add(entry);
	onExit();
	return entry;
}

/**
 * Keeps a "beside" lock's folder open (Linux), so that if the database's folder is renamed, `/proc/self/fd` still says
 * where the lock folder is now. Only a lock named after the database's own path moves with a rename, and only those are
 * followed: the "temp" and folder kinds are named by a hash and stay where they are. A lock that is already followed (a
 * shared one) is left as it is.
 */
function follow(entry: held | undefined, directory: string): void {
	/* v8 ignore else -- the other platforms can't resolve a descriptor to a path; CI runs on Linux. */
	if (entry !== undefined && entry.fd === undefined && process.platform === "linux") {
		try {
			entry.fd = openSync(directory, "r");
			/* v8 ignore next 3 -- reachable when the process is out of file descriptors, which the suite can't provoke; the lock
			   is still taken and only a rename of its folder then leaves the folder behind (taken over later as stale). */
		} catch {
			// Best effort.
		}
	}
}

/** Whether `entry`'s lock is the one in `directory`, the folder `identity` (undefined when unknown) names. */
function matches(entry: held, directory: string, identity: string | undefined): boolean {
	/* v8 ignore next -- no inode numbers (some Windows and network file systems): only the path says which lock it is. */
	if (entry.identity === undefined) return entry.directory === directory;
	// A path with no folder at all holds nobody's lock.
	if (identity === undefined) return false;
	const there = identify(entry.directory);
	// Still where it was taken: only that path leads to it (another path to the same folder, such as a symlink, doesn't
	// share it; the lock is then refused as held, not mistaken for stale).
	if (there === entry.identity) return entry.directory === directory;
	// Its folder has been renamed: the same folder under a new path is still this lock. The owner record has to agree too,
	// so an inode number a file system handed out again (off Linux) isn't taken for it.
	return entry.identity === identity && same(readOwner(directory), entry.record);
}

/**
 * The lock this process already holds for `directory`, with one more reference taken; undefined when it holds none.
 * Renaming the database's folder moves a "beside" lock with it, so a lock whose folder has moved is found again by
 * the folder's device and inode. A held lock at this path that is a different folder is stale (its folder was
 * renamed away and something else took its place) and doesn't count.
 */
function share(directory: string): held | undefined {
	if (owners.size === 0) return undefined;
	const identity = identify(directory);
	for (const entry of owners) {
		if (!matches(entry, directory, identity)) continue;
		entry.directory = directory;
		entry.count++;
		return entry;
	}
	return undefined;
}

/** Where `entry`'s lock directory is now, or undefined when it can't be found holding this process's record. */
function locate(entry: held): string | undefined {
	if (same(readOwner(entry.directory), entry.record)) return entry.directory;
	if (entry.fd === undefined) return undefined;
	try {
		const moved = readlinkSync(`/proc/self/fd/${entry.fd}`);
		if (same(readOwner(moved), entry.record)) return moved;
		/* v8 ignore next 3 -- /proc is missing (a Linux without it); the suite always has it. */
	} catch {
		// Nothing to find the folder by.
	}
	return undefined;
}

/** A fresh owner record for this process. */
function self(): owner {
	const record: owner = {
		pid: process.pid,
		hostname: host(),
		started: new Date().toISOString(),
		id: randomBytes(8).toString("hex"),
		instance,
		since: since()
	};
	const own = ticks();
	if (own !== undefined) record.ticks = own;
	return record;
}

/** One attempt at `directory` until it is either ours or held by a live owner. */
function settle(directory: string, record: owner, modes: modes = SHARED): "held" | "busy" {
	refusal = undefined;
	for (;;) {
		const result = claim(directory, directory, record, modes);
		if (result !== "retry") return result;
	}
}

/** How many identity-lock folders one open looks at when it sweeps a lock root for dead owners. */
const SWEEP_LIMIT = 8;

/**
 * The folder of the lock named after a file's identity (`key`: device and inode) under `parent`. The host name is part
 * of the name: a lock folder shared between hosts is read by all of them, and device and inode numbers of different
 * hosts' files can be equal.
 */
export function identityFolder(parent: string, key: string, hostName: string = host()): string {
	return join(parent, `inode-${createHash("sha256").update(`inode:${hostName}:${key}`).digest("hex")}`);
}

/** The name of an identity-lock folder; not the `.tmp` and `.dead` folders another process is building or removing. */
const IDENTITY_NAME = /^inode-[0-9a-f]{64}$/;

/**
 * Takes over the lock folder `directory` when it exists, its owner record reads back, and the owner is a dead process on
 * this host: the same stale takeover `claim()` does (through a `reap` lock inside it), but it never creates the folder.
 * A folder that is missing, unreadable, held by a live owner or on another host is left alone.
 */
export function reclaim(directory: string, modes: modes = SHARED): void {
	const found = readOwner(directory);
	if (found === undefined || found.hostname !== host() || alive(found)) return;
	if (claim(join(directory, "reap"), directory, self(), modes) !== "held") return;
	// Only while it is still the owner we judged; otherwise somebody took it over first.
	if (same(readOwner(directory), found)) remove(directory, directory);
	else remove(join(directory, "reap"), directory);
}

/**
 * Removes a few identity-lock folders under `parent` whose owner is a dead process on this host: a crashed process leaves
 * its folder behind, and nothing else would reclaim it unless the same file were opened again. At most SWEEP_LIMIT
 * folders are looked at per call, starting at a random one, so no open pays for a big folder. It is best effort and
 * never throws: a folder that can't be read or taken over (permissions, a racing remover) is skipped.
 */
function sweep(parent: string, modes: modes): void {
	let names: string[];
	try {
		names = readdirSync(parent).filter((name) => IDENTITY_NAME.test(name));
	} catch {
		return;
	}
	const start = Math.floor(Math.random() * names.length);
	for (let at = 0; at < Math.min(SWEEP_LIMIT, names.length); at++) {
		try {
			reclaim(join(parent, names[(start + at) % names.length] as string), modes);
		} catch {
			// Skipped; the open goes on.
		}
	}
}

/** Takes the owner lock in `directory`; undefined when another process kept it for `timeout` ms. */
function acquire(directory: string, timeout: number, modes: modes = SHARED): held | undefined {
	const existing = share(directory);
	if (existing) return existing;
	const record = self();
	const deadline = Date.now() + timeout;
	while (settle(directory, record, modes) === "busy") {
		const left = deadline - Date.now();
		if (left <= 0) return undefined;
		sleep(Math.min(POLL_MS, left));
	}
	return hold(directory, record);
}

/** Like `acquire()` for any lock directory, but without waiting: undefined while a live owner holds it. */
function enterNow(directory: string, modes: modes = SHARED): held | undefined {
	const existing = share(directory);
	if (existing) return existing;
	const record = self();
	if (settle(directory, record, modes) === "busy") return undefined;
	return hold(directory, record);
}

/** The resolved real path of a database file, or of its folder plus its name when the file doesn't exist yet. */
export function real(path: string): string {
	try {
		return realpathSync(path);
	} catch {
		try {
			return join(realpathSync(dirname(path)), basename(path));
		} catch {
			return path;
		}
	}
}

/** The lock folder for `path` under `parent`: named by the SHA-256 of the file's real path. */
export function hashed(parent: string, path: string): string {
	return join(parent, createHash("sha256").update(real(path)).digest("hex"));
}

/** `O_NOFOLLOW` where the platform has it (Windows doesn't): a journal, WAL or super-journal is never opened through a link. */
/* v8 ignore next -- Windows has no O_NOFOLLOW; CI runs on Linux. */
const NOFOLLOW = constants.O_NOFOLLOW ?? 0;

/** Errors that mean "this folder can't be written here", for which "beside" falls back to "temp". */
const UNWRITABLE = new Set(["EACCES", "EPERM", "EROFS"]);

/** Errors of a rename that was refused for now; the lock then counts as busy. */
const REFUSED = new Set(["EACCES", "EPERM", "EBUSY"]);

/** How many times releasing a lock tries to remove it. */
const RELEASE_TRIES = 5;

/** Drops one reference to an owner lock; the directory goes when the last one does (or at once with `all`). */
function release(entry: held, all = false): void {
	// Already released by the exit handler.
	if (!owners.has(entry)) return;
	if (--entry.count > 0 && !all) return;
	owners.delete(entry);
	// Only remove the directory while it is still ours, wherever a rename has put it.
	const directory = locate(entry);
	if (directory !== undefined) remove(directory, directory, RELEASE_TRIES);
	if (entry.fd !== undefined) closeSync(entry.fd);
}

/** Why the record in the lock folder `directory` can't be read (an error code such as EACCES or EIO); undefined when it can, or is missing. */
function unreadableBecause(directory: string): string | undefined {
	try {
		readFileSync(join(directory, "owner.json"));
	} catch (thrown) {
		const code = (thrown as NodeJS.ErrnoException).code;
		if (code !== "ENOENT") return code;
	}
	return undefined;
}

/** Why the lock in `directory` can't be judged or cleared, for the message; undefined when it is simply in use. */
function reasonFor(directory: string): string | undefined {
	return unreadableBecause(directory) ?? (existsSync(directory) ? refusal : undefined);
}

/**
 * The error for a database whose lock another live process kept for the whole timeout. With a `reason` (the lock can't be read
 * or can't be removed, and why) the message says how to clear it; a lock that is simply in use reads as it always has.
 */
function busy(path: string, directory: string, reason?: string, elsewhere = false): error {
	// The holder as the lock folder names it now; none when it let go in the meantime.
	const holder = readOwner(directory);
	let advice = "";
	if (reason !== undefined) {
		advice = `. The lock can't be read or removed (${reason}). Check that nobody has the database open, then open it once as the lock's owner, or remove the lock folder.`;
	} else if (elsewhere) {
		advice = `. The lock was taken on another machine; if this is a copy that nobody there has open, open it with lock: "temp".`;
	}
	return new error(`database "${path}" is locked by another process (lock folder ${directory})${advice}`, SQLITE_BUSY, undefined, {
		folder: directory,
		...(holder === undefined ? {} : { owner: { pid: holder.pid, hostname: holder.hostname, started: holder.started } })
	});
}

/**
 * What identifies an open file for the lock levels: its device and inode, so every path to it (a rename, a symlink, a
 * hard link) shares one table. A file system without inode numbers falls back to the path.
 */
function fileKey(fd: number, path: string): string {
	const stats = fstatSync(fd, { bigint: true });
	/* v8 ignore next -- no inode numbers (some Windows and network file systems); CI runs on Linux with real inodes. */
	return stats.ino === 0n ? path : `${stats.dev}:${stats.ino}`;
}

/** Whether nothing exists at `path` (a path that can't be searched isn't known to be missing). */
function missing(path: string): boolean {
	try {
		return statSync(path, { throwIfNoEntry: false }) === undefined;
	} catch {
		return false;
	}
}

/**
 * Whether the preparation `entry` for `name` still describes what is at that path: the lock folder is still where it
 * took it (a renamed database folder takes its `.lock` along) and the database file is still the one SQLite opened.
 * When either has moved, the path belongs to a different database now, which needs its own lock.
 */
function stillHolds(name: string, entry: prepared): boolean {
	if (entry.lock?.identity !== undefined && identify(entry.directory as string) !== entry.lock.identity) return false;
	return entry.file === undefined || identify(name) === entry.file;
}

/** The lock-level table for the file `key`. */
function table(key: string): Map<number, number> {
	let found = levels.get(key);
	if (!found) {
		found = new Map();
		levels.set(key, found);
	}
	return found;
}

/** Driver for real files on disk. */
export class driver implements VfsDriver {
	readonly #wait: number;
	readonly #handles = new Map<number, handle>();

	constructor(wait: number) {
		this.#wait = wait;
	}

	#handle(fileId: number): handle {
		const found = this.#handles.get(fileId);
		if (!found) throw new Error(`fs driver: no open file with id ${fileId}`);
		return found;
	}

	/**
	 * Takes the owner lock of the kind `settings.lock` asks for and returns the name SQLite opens (the resolved path).
	 * Waits for another process up to `settings.wait` (default `settings.timeout`), then fails with SQLITE_BUSY.
	 */
	async prepare(path: string, settings: preparation = {}): Promise<string> {
		const name = resolve(path);
		const timeout = settings.wait ?? settings.timeout ?? this.#wait;
		const deadline = Date.now() + timeout;
		for (;;) {
			try {
				return this.#prepare(name, settings);
			} catch (thrown) {
				const left = deadline - Date.now();
				// Another process holds the lock: look again until the wait runs out.
				if (!(thrown instanceof error && thrown.number === SQLITE_BUSY) || left <= 0) throw thrown;
				await delay(Math.min(POLL_MS, left));
			}
		}
	}

	/**
	 * `prepare()` without waiting, for the synchronous open: takes the owner lock now, or fails with SQLITE_BUSY while
	 * another live process holds it.
	 */
	prepareSync(path: string, settings: preparation = {}): string {
		return this.#prepare(resolve(path), settings);
	}

	/** One attempt at taking the owner lock for `name`; throws SQLITE_BUSY while another live process holds it. */
	#prepare(name: string, settings: preparation): string {
		try {
			return this.#lock(name, settings);
		} catch (thrown) {
			if (thrown instanceof error) throw thrown;
			// The lock folder couldn't be made at all (a missing parent folder, a file in the way).
			throw new error(`cannot lock "${name}": ${(thrown as Error).message}`, SQLITE_CANTOPEN, undefined, { cause: thrown });
		}
	}

	#lock(name: string, settings: preparation): string {
		const existing = preparations.get(name);
		if (existing && stillHolds(name, existing)) {
			if (existing.lock !== undefined) existing.lock.count++;
			if (existing.guard !== undefined) existing.guard.count++;
			existing.count++;
			claims.set(settings, existing);
			return name;
		}
		// Before any lock is taken, so a failure reading them can't leave a lock held by a failed preparation.
		const created = missing(name);
		const file = identify(name);
		const requested = settings.lock ?? "beside";
		let kind = requested;
		let directory: string | undefined;
		let lock: held | undefined;
		if (requested !== "db") {
			if (requested === "beside") {
				directory = `${name}.lock`;
				try {
					lock = enterNow(directory);
					follow(lock, directory);
					if (lock === undefined) throw busy(name, directory, reasonFor(directory));
				} catch (thrown) {
					const { code, uncreatable } = thrown as NodeJS.ErrnoException & { uncreatable?: boolean };
					if (!uncreatable) {
						// A rename refused while a leftover was being cleared.
						if (REFUSED.has(code as string)) throw busy(name, directory, code);
						throw thrown;
					}
					// A folder that can't be written says nothing about a lock already in it: that is read first.
					if (existsSync(directory)) {
						const { owner: holder, unreadable } = read(directory);
						if (unreadable) throw busy(name, directory, unreadableBecause(directory));
						if (holder !== undefined && alive(holder)) throw busy(name, directory, undefined, holder.hostname !== host());
					}
					kind = "temp";
					directory = undefined;
				}
			}
			if (directory === undefined) {
				if (kind === "temp") directory = hashed(temporaryLocks(), name);
				else {
					const parent = resolve(requested);
					mkdirSync(parent, { recursive: true });
					directory = hashed(parent, name);
				}
				lock = enterNow(directory, kind === "temp" ? PRIVATE : SHARED);
				if (lock === undefined) throw busy(name, directory, reasonFor(directory));
			}
		}
		// A "temp" or folder lock is named after the path, which a renamed folder changes; a second lock named after the file
		// isn't. For a file that exists it is taken here, so waiting for it is the asynchronous wait and a refusal names the
		// holder; a file SQLite is about to create gets it in open(), when it exists.
		let guard: held | undefined;
		if (directory !== undefined && kind !== "beside" && file !== undefined) {
			const parent = dirname(directory);
			const modes = kind === "temp" ? PRIVATE : SHARED;
			const folder = identityFolder(parent, file);
			try {
				guard = enterNow(folder, modes);
				if (guard === undefined) throw busy(name, folder, reasonFor(folder));
			} catch (thrown) {
				// A directory means the path-named lock was taken above: a failed preparation keeps nothing.
				release(lock as held);
				throw thrown;
			}
			sweep(parent, modes);
		}
		const made: prepared = {
			kind,
			directory,
			lock,
			count: 1,
			created,
			file,
			guard
		};
		// A preparation that no longer fits the name (see stillHolds) stays with the claims that made it; the name is the new one's.
		preparations.set(name, made);
		claims.set(settings, made);
		return name;
	}

	/** Drops what `prepare()` took for `name`. */
	release(name: string, discard = false, claim?: object): void {
		const entry = (claim === undefined ? undefined : claims.get(claim)) ?? preparations.get(name);
		if (!entry) return;
		if (claim !== undefined) claims.delete(claim);
		// Only the last claim on a file this library created may remove it, and only while still empty: a file the caller
		// made is theirs to keep.
		// A preparation another one has displaced from the name isn't for the file there now.
		if (discard && entry.created && entry.count === 1 && (preparations.get(name) === entry || identify(name) === entry.file)) {
			const stats = statSync(name, { throwIfNoEntry: false });
			if (stats?.isFile() && stats.size === 0) unlinkSync(name);
		}
		if (entry.lock !== undefined) release(entry.lock);
		if (entry.guard !== undefined) release(entry.guard);
		if (--entry.count === 0 && preparations.get(name) === entry) preparations.delete(name);
	}

	/** The lock kind in effect for a prepared `name` ("beside" for a file opened without `prepare()`). */
	held(name: string): string {
		return preparations.get(name)?.kind ?? "beside";
	}

	/** The permission bits of the database a journal, WAL or super-journal at `name` belongs to; undefined when there is none to look at. */
	#database(name: string): number | undefined {
		const database = resolve(name).replace(COMPANION, "");
		// An open database counts even when it has been moved or deleted since.
		// Several handles on one database: only the bits they all have.
		let shared: number | undefined;
		for (const entry of this.#handles.values()) {
			if (entry.main && entry.path === database) shared = (shared ?? 0o7777) & fstatSync(entry.fd).mode;
		}
		return shared ?? statSync(database, { throwIfNoEntry: false })?.mode;
	}

	open(name: string | null, fileId: number, flags: number): number {
		const temporary = name === null;
		// What SQLite keeps beside its database follows the database's mode (see companionMode) less the umask, and is never a link.
		const companion = !temporary && (flags & (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_SUPER_JOURNAL | SQLITE_OPEN_WAL)) !== 0;
		const mode = (flags & SQLITE_OPEN_READONLY ? constants.O_RDONLY : constants.O_RDWR) | (companion ? NOFOLLOW : 0);
		const create = temporary || (flags & SQLITE_OPEN_CREATE) !== 0;
		const exclusive = temporary || (flags & SQLITE_OPEN_EXCLUSIVE && flags & SQLITE_OPEN_CREATE) !== 0;
		// Temporary files hold database data: private to the user, in this process's private folder.
		const owning = companion ? this.#database(name) : undefined;
		const permissions = temporary ? 0o600 : owning === undefined ? 0o644 : companionMode(owning);
		const base = `${fileId}-${randomBytes(6).toString("hex")}`;
		let path = temporary ? join(scratchFolder(), base) : resolve(name);
		let opened = openFile(path, mode, create, exclusive, permissions);
		if (opened !== undefined && owning !== undefined) this.#narrow(opened, permissions);
		if (opened === undefined && temporary) {
			// The private folder was removed under us (a temp cleaner): make a new one.
			scratch = undefined;
			path = join(scratchFolder(), base);
			opened = openFile(path, mode, create, exclusive, permissions);
		}
		if (opened === undefined) return SQLITE_CANTOPEN;
		const { fd, created } = opened;
		let entry: handle;
		try {
			entry = {
				fd,
				path,
				key: fileKey(fd, path),
				main: (flags & SQLITE_OPEN_MAIN_DB) !== 0,
				deleteOnClose: temporary || (flags & SQLITE_OPEN_DELETEONCLOSE) !== 0,
				dirSync: false
			};
			// A newly created journal's directory entry becomes durable with the journal's first sync — the one-time
			// DIRSYNC of SQLite's unix VFS (os_unix.c). Until SQLite syncs, nothing makes a directory entry durable:
			// at synchronous=OFF the pager never syncs, and the file may not survive a crash, exactly as upstream.
			entry.dirSync =
				created && !entry.deleteOnClose && (flags & (SQLITE_OPEN_MAIN_JOURNAL | SQLITE_OPEN_SUPER_JOURNAL | SQLITE_OPEN_WAL)) !== 0;
			// A prepared database already holds its lock (or, for "db", deliberately none).
			if (flags & SQLITE_OPEN_MAIN_DB && !preparations.has(path)) {
				let lock: held | undefined;
				try {
					lock = acquire(`${path}.lock`, this.#wait);
				} catch (thrown) {
					// A lock in a folder nothing can be made in (a plain ATTACH has no "temp" to go to) is busy, not an error.
					if (!(thrown as { uncreatable?: boolean }).uncreatable || !existsSync(`${path}.lock`)) throw thrown;
				}
				if (lock === undefined) {
					closeSync(fd);
					return SQLITE_BUSY;
				}
				entry.lock = lock;
				follow(lock, `${path}.lock`);
			}
			const prep = flags & SQLITE_OPEN_MAIN_DB ? preparations.get(path) : undefined;
			if (prep !== undefined) {
				// Remember which file this preparation is for.
				if (prep.file === undefined) prep.file = identify(path);
				// The lock named after the file's identity (see #lock) is already held when the file existed at prepare time and
				// still is that file; a file created since, or replaced, gets it now.
				if (prep.directory !== undefined && prep.kind !== "beside" && (prep.guard === undefined || prep.file !== entry.key)) {
					const parent = dirname(prep.directory);
					const modes = prep.kind === "temp" ? PRIVATE : SHARED;
					entry.identity = acquire(identityFolder(parent, entry.key), this.#wait, modes);
					if (entry.identity === undefined) {
						closeSync(fd);
						return SQLITE_BUSY;
					}
					sweep(parent, modes);
				}
			}
		} catch (error) {
			closeSync(fd);
			throw error;
		}
		table(entry.key).set(fileId, SQLITE_LOCK_NONE);
		this.#handles.set(fileId, entry);
		return SQLITE_OK;
	}

	/**
	 * Narrows a journal, WAL or super-journal of ours that was already there to `permissions`: only ever removing bits,
	 * never adding one. A new file got its mode from the open (less the umask). A refusal leaves the
	 * file as it is.
	 */
	#narrow(opened: { fd: number; created: boolean }, permissions: number): void {
		/* v8 ignore next 2 -- Windows has no permission bits to set (and a read-only flag instead); CI runs on Linux. */
		if (process.platform === "win32" || opened.created) return;
		try {
			const stats = fstatSync(opened.fd);
			const narrowed = stats.mode & permissions;
			if (stats.uid !== process.geteuid?.() || narrowed === (stats.mode & 0o777)) return;
			fchmodSync(opened.fd, narrowed);
		} catch {
			// The file system refuses (some network or FAT-like ones): the file keeps the mode it has.
		}
	}

	delete(name: string, syncDir: boolean): number {
		const path = resolve(name);
		try {
			unlinkSync(path);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return SQLITE_IOERR_DELETE_NOENT;
			throw error;
		}
		// SQLite asks for this sync itself: the pager passes syncDir at `synchronous=EXTRA` (pager.c), and at
		// OFF..FULL it doesn't, so a committed journal's removal costs no directory fsync.
		if (syncDir) syncDirectory(dirname(path));
		return SQLITE_OK;
	}

	access(name: string, flags: number): boolean {
		const path = resolve(name);
		if (flags === SQLITE_ACCESS_EXISTS) {
			// As in SQLite's unix VFS: an empty regular file counts as missing (a truncated journal is not hot), and
			// any stat failure counts as missing too — a path inside a directory the process cannot traverse throws
			// EACCES and a symlink loop ELOOP even with throwIfNoEntry, and both mean "not there", not an I/O error.
			// throwIfNoEntry keeps the common miss (the journal is not there) off the exception path: this check
			// runs for every write transaction, and a thrown-and-caught ENOENT costs more than the stat itself.
			try {
				const stats = statSync(path, { throwIfNoEntry: false });
				return stats !== undefined && (!stats.isFile() || stats.size > 0);
			} catch {
				return false;
			}
		}
		try {
			accessSync(path, flags === SQLITE_ACCESS_READWRITE ? constants.R_OK | constants.W_OK : constants.R_OK);
			return true;
		} catch {
			return false;
		}
	}

	fullPathname(name: string): string {
		return resolve(name);
	}

	read(fileId: number, target: Uint8Array, offset: number): number {
		const { fd } = this.#handle(fileId);
		let done = 0;
		while (done < target.length) {
			const count = readSync(fd, target, done, target.length - done, offset + done);
			if (count === 0) break;
			done += count;
		}
		if (done === target.length) return SQLITE_OK;
		target.fill(0, done);
		return SQLITE_IOERR_SHORT_READ;
	}

	write(fileId: number, data: Uint8Array, offset: number): number {
		const { fd } = this.#handle(fileId);
		let done = 0;
		while (done < data.length) {
			let written: number;
			try {
				written = writeSync(fd, data, done, data.length - done, offset + done);
			} catch (error) {
				// A write that fails because the disk is full is not an I/O error: SQLite's unix VFS maps it to
				// SQLITE_FULL (os_unix.c: a write failing with ENOSPC is a full disk, everything else is IOERR_WRITE).
				if ((error as NodeJS.ErrnoException).code === "ENOSPC") return SQLITE_FULL;
				throw error;
			}
			done += written;
		}
		return SQLITE_OK;
	}

	truncate(fileId: number, size: number): number {
		ftruncateSync(this.#handle(fileId).fd, size);
		return SQLITE_OK;
	}

	sync(fileId: number, flags: number): number {
		const entry = this.#handle(fileId);
		if (flags & SQLITE_SYNC_DATAONLY) fdatasyncSync(entry.fd);
		else fsyncSync(entry.fd);
		// A created journal's directory entry becomes durable with the journal's first sync, once — the DIRSYNC of
		// SQLite's unix VFS: from here on the journal (and the database beside it) survives a crash.
		if (entry.dirSync) {
			entry.dirSync = false;
			syncDirectory(dirname(entry.path));
		}
		return SQLITE_OK;
	}

	size(fileId: number): number {
		return fstatSync(this.#handle(fileId).fd).size;
	}

	lock(fileId: number, level: number): number {
		const { key } = this.#handle(fileId);
		const locks = table(key);
		let readers = false;
		for (const [other, held] of locks) {
			if (other === fileId) continue;
			// SHARED waits out a writer that is about to commit; RESERVED allows one writer.
			if (level === SQLITE_LOCK_SHARED ? held >= SQLITE_LOCK_PENDING : held >= SQLITE_LOCK_RESERVED) return SQLITE_BUSY;
			if (held > SQLITE_LOCK_NONE) readers = true;
		}
		// EXCLUSIVE needs every reader gone. Until then the writer sits at PENDING, which keeps new readers out, as in
		// SQLite's own VFSes.
		if (readers && level > SQLITE_LOCK_RESERVED) {
			locks.set(fileId, SQLITE_LOCK_PENDING);
			return SQLITE_BUSY;
		}
		locks.set(fileId, level);
		return SQLITE_OK;
	}

	unlock(fileId: number, level: number): number {
		table(this.#handle(fileId).key).set(fileId, level);
		return SQLITE_OK;
	}

	checkReserved(fileId: number): boolean {
		const { key } = this.#handle(fileId);
		for (const [other, held] of table(key)) if (other !== fileId && held >= SQLITE_LOCK_RESERVED) return true;
		return false;
	}

	close(fileId: number): number {
		const entry = this.#handle(fileId);
		this.#handles.delete(fileId);
		const locks = table(entry.key);
		locks.delete(fileId);
		if (locks.size === 0) levels.delete(entry.key);
		closeSync(entry.fd);
		// A delete-on-close file is scratch space: its directory entry never needs to survive a crash.
		if (entry.deleteOnClose) rmSync(entry.path, { force: true });
		if (entry.lock) release(entry.lock);
		if (entry.identity) release(entry.identity);
		return SQLITE_OK;
	}

	sectorSize(): number {
		return 4096;
	}

	deviceCharacteristics(): number {
		return SQLITE_IOCAP_POWERSAFE_OVERWRITE;
	}
}

/**
 * Creates a driver for real files. One driver can serve any number of connections; locks are tracked per process.
 * @param settings  `wait` (default `timeout`, else 5000): how long an open waits for another process's owner lock (ms)
 */
export function create(settings: options = {}): driver {
	return new driver(settings.wait ?? settings.timeout ?? DEFAULT_TIMEOUT);
}

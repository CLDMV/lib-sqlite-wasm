/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/lock-guard.test.vitest.mjs
 *	@Date: 2026-12-23T06:18:16-08:00 (1798035496)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T06:18:16-08:00 (1798035496)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A lock that is there is read before anything else is decided (#108): in use or unreadable is busy, a
 * leftover is cleared, also where a rename onto it answers "access denied" (Windows, faked here), and only where there is
 * no lock to respect does a folder that can't be written lead to the temporary lock.
 */
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SQLITE_OPEN_CREATE, SQLITE_OPEN_MAIN_DB, SQLITE_OPEN_READWRITE } from "../../src/core/constants.mts";
import { create, hashed, temporaryLocks } from "../../src/vfs/fs.mts";
import { cleanup, plantLock, scratch } from "./fs-helpers.mjs";

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal();
	return {
		...real,
		renameSync: vi.fn(real.renameSync),
		readFileSync: vi.fn(real.readFileSync),
		rmSync: vi.fn(real.rmSync),
		statSync: vi.fn(real.statSync),
		lstatSync: vi.fn(real.lstatSync)
	};
});
const real = await vi.importActual("node:fs");

const BUSY = 5;
const CANTOPEN = 14;
const MAIN_DB = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_MAIN_DB;
const PLAIN = /\(lock folder [^)]*\)$/;
/** A live owner on this host that is not this process. */
const LIVE = { pid: process.ppid, hostname: hostname() };
/** Permission bits don't close a folder to root, nor on Windows: the rows that need that skip in both. */
const ordinary = process.platform !== "win32" && process.geteuid?.() !== 0;

let folder;
let path;
let lock;
beforeEach(() => {
	folder = scratch();
	path = join(folder, "a.db");
	lock = `${path}.lock`;
	writeFileSync(path, "");
});
afterEach(() => {
	for (const [mocked, original] of [
		[renameSync, real.renameSync],
		[readFileSync, real.readFileSync],
		[rmSync, real.rmSync],
		[statSync, real.statSync],
		[lstatSync, real.lstatSync]
	]) {
		vi.mocked(mocked).mockReset().mockImplementation(original);
	}
	chmodSync(folder, 0o755);
	cleanup();
});

const refusal = (code) => Object.assign(new Error(code), { code });

/** Makes renames for which `matches(from, to)` holds answer `code`, the first `times` of them. */
function refuse(matches, code = "EPERM", times = Infinity) {
	let left = times;
	vi.mocked(renameSync).mockImplementation((from, to) => {
		if (matches(from, to) && left-- > 0) throw refusal(code);
		return real.renameSync(from, to);
	});
}

/** One open by each path, sync and async, without waiting; returns the lock kind, or the error. */
async function opens() {
	const seen = [];
	for (const call of ["prepareSync", "prepare"]) {
		const driver = create({ timeout: 0 });
		try {
			await driver[call](path);
			seen.push({ kind: driver.held(path) });
			driver.release(path);
		} catch (error) {
			seen.push({ number: error.number, message: error.message });
		}
	}
	return seen;
}
const twice = (value) => [value, value];
const busy = (message) => twice({ number: BUSY, message: expect.stringMatching(message) });

/** An asynchronous open that may wait; returns the lock kind it got. */
async function waited() {
	const driver = create({ timeout: 2000 });
	await driver.prepare(path);
	const kind = driver.held(path);
	driver.release(path);
	return kind;
}

describe.each(["EPERM", "EACCES"])("where renaming onto an existing folder answers %s, as on Windows", (code) => {
	beforeEach(() => refuse((from, to) => real.existsSync(to), code));

	it("keeps a second open out while the owner runs", async () => {
		plantLock(lock, LIVE);
		expect(await opens()).toEqual(busy(PLAIN));
	});

	it("lets the next open in after a crash", async () => {
		for (const call of ["prepareSync", "prepare"]) {
			plantLock(lock);
			const driver = create({ timeout: 0 });
			await driver[call](path);
			expect(driver.held(path)).toBe("beside");
			driver.release(path);
			expect(existsSync(lock)).toBe(false);
		}
	});
});

describe("a rename refused although nothing is there", () => {
	it("is busy, and no temporary lock is taken, while it lasts, the stray folder held open too", async () => {
		refuse((from, to) => to === lock);
		vi.mocked(rmSync).mockImplementation((target, options) => {
			if (String(target).endsWith(".tmp")) throw refusal("EBUSY");
			return real.rmSync(target, options);
		});
		expect(await opens()).toEqual(busy(PLAIN));
	});

	it("is waited out when it passes (a scanner holding the new record)", async () => {
		refuse((from, to) => to === lock, "EPERM", 2);
		expect(await waited()).toBe("beside");
	});

	it("is waited out when another program clears the same leftover", async () => {
		plantLock(lock);
		vi.mocked(renameSync).mockImplementationOnce(real.renameSync);
		vi.mocked(renameSync).mockImplementationOnce(() => {
			// The other program has removed the leftover just as our marker was going into it.
			real.rmSync(lock, { recursive: true });
			throw refusal("EPERM");
		});
		expect(await waited()).toBe("beside");
	});

	it("is busy when what is at the lock's path can't be looked at (a folder being deleted)", async () => {
		refuse((from, to) => to === lock);
		vi.mocked(lstatSync).mockImplementation((target, options) => {
			if (target === lock) throw refusal("EPERM");
			return real.lstatSync(target, options);
		});
		expect(await opens()).toEqual(busy(PLAIN));
	});
});

describe("removing a lock that is refused for a moment", () => {
	it("is tried again when the lock is released", () => {
		const driver = create({ timeout: 0 });
		driver.prepareSync(path);
		refuse((from) => from === lock, "EPERM", 2);
		driver.release(path);
		expect(existsSync(lock)).toBe(false);
	});

	it("still reaches the caller when it lasts", () => {
		const driver = create({ timeout: 0 });
		driver.prepareSync(path);
		refuse((from) => from === lock);
		expect(() => driver.release(path)).toThrow(/EPERM/);
	});

	it("is busy, with the reason, while a leftover is being cleared", async () => {
		plantLock(lock);
		refuse((from) => from === lock);
		expect(await opens()).toEqual(busy(/\(EPERM\)\. Check that nobody has the database open/));
	});
});

describe("a plain file in the lock's place", () => {
	const stopped = () =>
		expect(() => create({ timeout: 0 }).prepareSync(path)).toThrow(
			expect.objectContaining({ number: CANTOPEN, message: expect.stringMatching(/ENOTDIR/) })
		);

	/** Another tool's file in the lock's place, which has to stay as it is. */
	const theirs = "another tool's";

	it("stops the open with an error", () => {
		writeFileSync(lock, theirs);
		stopped();
		expect(real.readFileSync(lock, "utf8")).toBe(theirs);
	});

	it("is not replaced where renaming a folder onto a file replaces it, as on Windows", () => {
		writeFileSync(lock, theirs);
		vi.mocked(renameSync).mockImplementation((from, to) => {
			if (to === lock && existsSync(to) && !real.statSync(to).isDirectory()) real.rmSync(to);
			return real.renameSync(from, to);
		});
		stopped();
		expect(real.readFileSync(lock, "utf8")).toBe(theirs);
		expect(readdirSync(folder).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
	});

	// Windows refuses such a rename only for a file that is open or read-only, and replaces any other. The check before
	// the rename stops both alike.
	it("stops it where the rename would be refused too, without going round for ever", () => {
		writeFileSync(lock, theirs);
		const inside = (target) => String(target).startsWith(join(lock, "x").slice(0, -1));
		let renames = 0;
		vi.mocked(renameSync).mockImplementation((from, to) => {
			if (++renames > 50) throw new Error("going round for ever");
			if (inside(to)) throw refusal("ENOENT");
			if (real.existsSync(to)) throw refusal("EPERM");
			return real.renameSync(from, to);
		});
		vi.mocked(readFileSync).mockImplementation((target, ...rest) => {
			if (inside(target)) throw refusal("ENOENT");
			return real.readFileSync(target, ...rest);
		});
		stopped();
		expect(real.readFileSync(lock, "utf8")).toBe(theirs);
	});
});

describe("a symbolic link in the lock's place", () => {
	it.each(["a folder", "a file", "nothing"])("to %s stops the open, the target untouched", (to, { skip }) => {
		const target = join(folder, "target");
		if (to === "a folder") mkdirSync(target);
		if (to === "a file") writeFileSync(target, "theirs");
		try {
			symlinkSync(target, lock, to === "a folder" ? "dir" : "file");
		} catch {
			skip("links can't be made here");
		}
		expect(() => create({ timeout: 0 }).prepareSync(path)).toThrow(
			expect.objectContaining({ number: CANTOPEN, message: expect.stringMatching(/ENOTDIR/) })
		);
		expect(lstatSync(lock).isSymbolicLink()).toBe(true);
		if (to === "a folder") expect(readdirSync(target)).toEqual([]);
		if (to === "a file") expect(real.readFileSync(target, "utf8")).toBe("theirs");
		if (to === "nothing") expect(existsSync(target)).toBe(false);
	});
});

it("gives the first lock back when taking the second one throws", () => {
	refuse((from, to) => String(to).includes("inode-"), "EIO");
	expect(() => create({ timeout: 0 }).prepareSync(path, { lock: "temp" })).toThrow(/EIO/);
	expect(existsSync(hashed(temporaryLocks(), path))).toBe(false);
});

it("says the lock is in use when its record is gone before the message is written", () => {
	plantLock(lock, LIVE);
	let reads = 0;
	vi.mocked(readFileSync).mockImplementation((target, ...rest) => {
		if (target === join(lock, "owner.json") && ++reads > 1) throw refusal("ENOENT");
		return real.readFileSync(target, ...rest);
	});
	expect(() => create({ timeout: 0 }).prepareSync(path)).toThrow(PLAIN);
});

it("leaves a lock alone whose record can't be read once the takeover has begun", () => {
	plantLock(lock, "not a record");
	const record = join(lock, "owner.json");
	let reads = 0;
	vi.mocked(readFileSync).mockImplementation((target, ...rest) => {
		if (target === record && ++reads === 2) {
			// Between the two reads another process takes the lock, and this read of its record fails.
			writeFileSync(record, JSON.stringify({ ...LIVE, started: "x" }));
			throw refusal("EIO");
		}
		return real.readFileSync(target, ...rest);
	});
	expect(() => create({ timeout: 0 }).prepareSync(path)).toThrow(expect.objectContaining({ number: BUSY }));
	expect(JSON.parse(real.readFileSync(record, "utf8")).pid).toBe(process.ppid);
});

describe.skipIf(!ordinary)("a folder that can't be written (skipped as root and on Windows: permission bits don't close it)", () => {
	const closed = () => chmodSync(folder, 0o555);

	it("is busy while the lock there belongs to a running process", async () => {
		plantLock(lock, LIVE);
		closed();
		expect(await opens()).toEqual(busy(PLAIN));
	});

	it('is busy for another machine\'s lock, and names lock: "temp" as the way past it', async () => {
		plantLock(lock, { hostname: "other-host.example" });
		closed();
		expect(await opens()).toEqual(busy(/taken on another machine.*open it with lock: "temp"\.$/));
		const driver = create({ timeout: 0 });
		driver.prepareSync(path, { lock: "temp" });
		expect(driver.held(path)).toBe("temp");
		driver.release(path);
	});

	it("is busy, with the reason, when the record there can't be read", async () => {
		plantLock(lock, LIVE);
		closed();
		vi.mocked(readFileSync).mockImplementation((target, ...rest) => {
			if (target === join(lock, "owner.json")) throw refusal("EIO");
			return real.readFileSync(target, ...rest);
		});
		expect(await opens()).toEqual(busy(/\(EIO\)\. Check that nobody has the database open/));
	});

	it("is busy for an open that didn't prepare (a plain ATTACH)", () => {
		plantLock(lock, LIVE);
		closed();
		expect(create({ timeout: 0 }).open(path, 1, MAIN_DB)).toBe(BUSY);
	});

	it("still takes the temporary lock when no lock is there (as before)", async () => {
		closed();
		expect(await opens()).toEqual(twice({ kind: "temp" }));
	});
});

it("keeps a second process out, and lets it in once the first is killed (two real processes, nothing imitated)", async () => {
	const CHILD = fileURLToPath(new URL("./fs-mode-child.mjs", import.meta.url));
	const read = () => {
		const done = spawnSync(process.execPath, [CHILD, "read", path, "022", "300"], { encoding: "utf8", timeout: 20_000 });
		return { status: done.status, out: done.stdout.trim() };
	};
	expect(spawnSync(process.execPath, [CHILD, "make", path, "022", "644"], { timeout: 20_000 }).status).toBe(0);
	const holder = spawn(process.execPath, [CHILD, "hold", path, "022"], { stdio: ["pipe", "pipe", "inherit"] });
	const exited = new Promise((resolve) => holder.on("exit", resolve));
	try {
		await new Promise((resolve, reject) => {
			holder.stdout.on("data", (chunk) => String(chunk).includes("open") && resolve());
			holder.on("exit", () => reject(new Error("holder exited")));
		});
		expect(read()).toEqual({ status: 1, out: expect.stringMatching(/locked by another process/) });
		holder.kill("SIGKILL");
		await exited;
		expect(existsSync(lock)).toBe(true);
		expect(read()).toEqual({ status: 0, out: "1" });
	} finally {
		holder.kill("SIGKILL");
		await exited;
	}
});

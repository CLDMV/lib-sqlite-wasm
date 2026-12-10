/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-identity.test.vitest.mjs
 *	@Date: 2026-12-09T18:46:20-08:00 (1796870780)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T18:46:28-08:00 (1796870788)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The lock named after a database file's identity: its folder name carries the host, dead owners' folders
 * are swept (a few per open), and a file SQLite creates or finds replaced gets it when it opens the file.
 */
import { chmodSync, existsSync, linkSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, plantLock, scratch } from "./fs-helpers.mjs";
import { create, identityFolder, reclaim } from "../../src/vfs/fs.mts";

const READWRITE_CREATE_MAIN = 0x2 | 0x4 | 0x100;
const [OK, BUSY] = [0, 5];
const WORKER = new URL("./fs-worker-locked.mjs", import.meta.url);

afterEach(cleanup);

/** Waits for the next message from a worker. */
const message = (worker) => new Promise((resolve, reject) => (worker.once("message", resolve), worker.once("error", reject)));

/** A database file's device and inode as the driver names them. */
function keyOf(path) {
	const stats = statSync(path, { bigint: true });
	return `${stats.dev}:${stats.ino}`;
}

/** The `inode-` folders in a lock root. */
const identities = (root) => readdirSync(root).filter((name) => name.startsWith("inode-"));

/** An identity folder name for sweep tests: valid shape, never a real file's. */
const fake = (n) => `inode-${String(n).padStart(64, "0")}`;

describe("the identity lock's folder name", () => {
	it("carries the host, so another host's lock for the same device and inode doesn't block", async () => {
		const dir = scratch();
		const locks = join(dir, "locks");
		const path = join(dir, "db");
		writeFileSync(path, "");
		const key = keyOf(path);
		const driver = create({ timeout: 0 });
		// Control: the same record under this host's folder name refuses, so the next check proves something.
		plantLock(identityFolder(locks, key), { hostname: "other-host.example", pid: 1 });
		await expect(driver.prepare(path, { lock: locks })).rejects.toMatchObject({ number: BUSY });
		const again = scratch();
		const second = join(again, "db");
		writeFileSync(second, "");
		plantLock(identityFolder(join(again, "locks"), keyOf(second), "other-host.example"), { hostname: "other-host.example", pid: 1 });
		const name = await driver.prepare(second, { lock: join(again, "locks") });
		expect(driver.open(name, 6_000_001, READWRITE_CREATE_MAIN)).toBe(OK);
		driver.close(6_000_001);
		driver.release(name);
	});
});

describe("sweeping identity-lock folders", () => {
	it("removes the ones a dead process on this host left, and only those", async () => {
		const dir = scratch();
		const locks = join(dir, "locks");
		const path = join(dir, "db");
		writeFileSync(path, "");
		plantLock(join(locks, fake(1)));
		plantLock(join(locks, fake(2)));
		plantLock(join(locks, fake(3)), { hostname: "other-host.example", pid: 1 });
		plantLock(join(locks, fake(4)), { hostname: hostname(), pid: process.pid });
		const driver = create({ timeout: 0 });
		const name = await driver.prepare(path, { lock: locks });
		expect(identities(locks)).toEqual(expect.arrayContaining([fake(3), fake(4)]));
		expect(identities(locks)).not.toContain(fake(1));
		expect(identities(locks)).not.toContain(fake(2));
		driver.release(name);
	});

	it("looks at a bounded number of folders per open", async () => {
		const dir = scratch();
		const locks = join(dir, "locks");
		const path = join(dir, "db");
		writeFileSync(path, "");
		for (let n = 1; n <= 12; n++) plantLock(join(locks, fake(n)));
		const driver = create({ timeout: 0 });
		const name = await driver.prepare(path, { lock: locks });
		const left = identities(locks).filter((entry) => entry.startsWith("inode-0"));
		// Eight folders are looked at, so at most eight go: of twelve dead owners at least four stay, and some are gone.
		expect(left.length).toBeGreaterThanOrEqual(4);
		expect(left.length).toBeLessThan(12);
		driver.release(name);
	});

	it("also sweeps when the file is created by the open", async () => {
		const dir = scratch();
		const locks = join(dir, "locks");
		const path = join(dir, "new.db");
		plantLock(join(locks, fake(1)));
		const driver = create({ timeout: 0 });
		const name = await driver.prepare(path, { lock: locks });
		expect(identities(locks)).toContain(fake(1));
		expect(driver.open(name, 6_000_002, READWRITE_CREATE_MAIN)).toBe(OK);
		expect(identities(locks)).not.toContain(fake(1));
		expect(identities(locks)).toHaveLength(1);
		driver.close(6_000_002);
		driver.release(name);
		expect(identities(locks)).toHaveLength(0);
	});
});

describe("a file that appears between prepare and open", () => {
	it("is refused at open when another thread holds it under another name", async () => {
		const dir = scratch();
		mkdirSync(join(dir, "held"));
		const locks = join(dir, "locks");
		const held = join(dir, "held", "db");
		const worker = new Worker(WORKER, { workerData: { path: held, lock: locks } });
		try {
			expect(await message(worker)).toEqual({ open: OK });
			const other = join(dir, "other.db");
			const driver = create({ timeout: 0 });
			// Nothing at the path yet, so preparing takes only the path-named lock; the hard link appears afterwards.
			const name = await driver.prepare(other, { lock: locks });
			linkSync(held, other);
			expect(driver.open(name, 6_000_003, READWRITE_CREATE_MAIN)).toBe(BUSY);
			driver.release(name);
			worker.postMessage("close");
			await message(worker);
		} finally {
			await worker.terminate();
		}
	});
});

describe("what the sweep leaves alone", () => {
	it("keeps another process's in-progress .tmp and .dead folders", async () => {
		const dir = scratch();
		const locks = join(dir, "locks");
		const path = join(dir, "db");
		writeFileSync(path, "");
		const tmp = join(locks, `${fake(7)}.99999-abcdef123456.tmp`);
		const dead = join(locks, `${fake(8)}.99999-abcdef123456.dead`);
		mkdirSync(tmp, { recursive: true });
		mkdirSync(dead, { recursive: true });
		plantLock(join(locks, fake(9)));
		const driver = create({ timeout: 0 });
		const name = await driver.prepare(path, { lock: locks });
		expect(existsSync(tmp)).toBe(true);
		expect(existsSync(dead)).toBe(true);
		expect(existsSync(join(locks, fake(9)))).toBe(false);
		driver.release(name);
	});

	it("never creates a folder that isn't there, and takes over only a dead owner", () => {
		const dir = scratch();
		const missing = join(dir, "locks", fake(1));
		mkdirSync(join(dir, "locks"));
		reclaim(missing);
		expect(existsSync(missing)).toBe(false);
		const live = join(dir, "locks", fake(2));
		plantLock(live, { hostname: hostname(), pid: process.pid });
		const foreign = join(dir, "locks", fake(3));
		plantLock(foreign, { hostname: "other-host.example", pid: 1 });
		const unreadable = join(dir, "locks", fake(4));
		mkdirSync(unreadable);
		const dead = join(dir, "locks", fake(5));
		plantLock(dead);
		// A dead owner whose takeover somebody else is already doing (a live `reap` inside) is left to them.
		const taking = join(dir, "locks", fake(6));
		plantLock(taking);
		plantLock(join(taking, "reap"), { hostname: hostname(), pid: process.pid });
		for (const each of [live, foreign, unreadable, taking, dead]) reclaim(each);
		expect([live, foreign, unreadable, taking].map((each) => existsSync(each))).toEqual([true, true, true, true]);
		expect(existsSync(dead)).toBe(false);
	});

	it.skipIf(process.getuid?.() === 0)("is skipped when the lock folder can't be read, and the open still works", async () => {
		const dir = scratch();
		const locks = join(dir, "locks");
		mkdirSync(locks);
		const path = join(dir, "db");
		writeFileSync(path, "");
		chmodSync(locks, 0o300);
		const driver = create({ timeout: 0 });
		try {
			const name = await driver.prepare(path, { lock: locks });
			expect(driver.open(name, 6_000_004, READWRITE_CREATE_MAIN)).toBe(OK);
			driver.close(6_000_004);
			driver.release(name);
			chmodSync(locks, 0o700);
			expect(readdirSync(locks)).toEqual([]);
		} finally {
			chmodSync(locks, 0o700);
		}
	});

	it.skipIf(process.getuid?.() === 0)("skips a dead owner's folder it can't take over", async () => {
		const dir = scratch();
		const locks = join(dir, "locks");
		const path = join(dir, "db");
		writeFileSync(path, "");
		const stuck = join(locks, fake(1));
		plantLock(stuck);
		chmodSync(stuck, 0o555);
		const driver = create({ timeout: 0 });
		try {
			const name = await driver.prepare(path, { lock: locks });
			expect(existsSync(stuck)).toBe(true);
			driver.release(name);
		} finally {
			chmodSync(stuck, 0o755);
		}
	});
});

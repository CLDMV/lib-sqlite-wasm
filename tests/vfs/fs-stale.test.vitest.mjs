/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-stale.test.vitest.mjs
 *	@Date: 2026-12-04T22:25:40-08:00 (1796451940)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:17-08:00 (1795642217)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

import { spawn } from "node:child_process";
import { existsSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, plantLock, scratch } from "./fs-helpers.mjs";
import { create } from "../../src/vfs/fs.mts";

const READWRITE_CREATE_MAIN = 0x2 | 0x4 | 0x100;
const [OK, BUSY] = [0, 5];
const WORKER = new URL("./fs-worker.mjs", import.meta.url);

let nextId = 3_000_000;
const id = () => nextId++;

const ownerOf = (path) => JSON.parse(readFileSync(`${path}.lock/owner.json`, "utf8"));

afterEach(cleanup);

/** Waits for the next message from a worker. */
const message = (worker) => new Promise((resolve, reject) => (worker.once("message", resolve), worker.once("error", reject)));

/** Whether this process's start time can be read from /proc (Linux); the takeover of a foreign own-pid record needs it. */
const hasProc = (() => {
	try {
		readFileSync("/proc/self/stat", "utf8");
		return true;
	} catch {
		return false;
	}
})();

describe("owner lock: a lock naming this process's own pid", () => {
	it.skipIf(!hasProc)("is taken over when this process doesn't hold it", () => {
		const dir = scratch();
		const path = join(dir, "db");
		// What a crashed run of this application leaves behind when it comes back with the same pid (pid 1 in a container).
		plantLock(`${path}.lock`, { pid: process.pid, hostname: hostname(), instance: "0123456789abcdef", since: 1, ticks: "1" });
		const driver = create({ timeout: 0 });
		const a = id();
		expect(driver.open(path, a, READWRITE_CREATE_MAIN)).toBe(OK);
		expect(ownerOf(path).instance).not.toBe("0123456789abcdef");
		driver.close(a);
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	it("stays live where the process start can't be read from /proc, even when its recorded start time is old", () => {
		const dir = scratch();
		const path = join(dir, "db");
		plantLock(`${path}.lock`, { pid: process.pid, hostname: hostname(), instance: "0123456789abcdef", since: Date.now() - 3_600_000 });
		expect(create({ timeout: 0 }).open(path, id(), READWRITE_CREATE_MAIN)).toBe(BUSY);
	});

	it("stays busy when the same database is opened a second time through a symlinked folder", () => {
		const dir = scratch();
		const link = `${dir}-link`;
		symlinkSync(dir, link);
		try {
			const first = create({ timeout: 0 });
			const a = id();
			expect(first.open(join(dir, "db"), a, READWRITE_CREATE_MAIN)).toBe(OK);
			// Another path to the same lock directory: the lock is still held by this process, so it is not stale.
			expect(create({ timeout: 0 }).open(join(link, "db"), id(), READWRITE_CREATE_MAIN)).toBe(BUSY);
			expect(ownerOf(join(dir, "db")).pid).toBe(process.pid);
			first.close(a);
			expect(existsSync(`${join(dir, "db")}.lock`)).toBe(false);
		} finally {
			rmSync(link, { force: true });
		}
	});

	it("is judged by the pid alone when the record has no instance id", () => {
		const dir = scratch();
		const path = join(dir, "db");
		plantLock(`${path}.lock`, { pid: process.pid, hostname: hostname() });
		expect(create({ timeout: 0 }).open(path, id(), READWRITE_CREATE_MAIN)).toBe(BUSY);
	});

	it("is busy while another worker thread in this process holds it", async () => {
		const dir = scratch();
		const path = join(dir, "db");
		const worker = new Worker(WORKER, { workerData: { path } });
		try {
			expect(await message(worker)).toEqual({ open: OK });
			expect(ownerOf(path).pid).toBe(process.pid);
			const driver = create({ timeout: 0 });
			expect(driver.open(path, id(), READWRITE_CREATE_MAIN)).toBe(BUSY);
			// Once the worker lets go, this thread can have it.
			worker.postMessage("close");
			expect(await message(worker)).toEqual({ closed: true });
			expect(driver.open(path, id(), READWRITE_CREATE_MAIN)).toBe(OK);
		} finally {
			await worker.terminate();
		}
	});
});

describe.skipIf(!hasProc)("owner lock: process start time (Linux)", () => {
	it("takes over an own-pid lock from another instance whose start ticks match but whose start time differs by more than 500 ms", () => {
		const dir = scratch();
		const path = join(dir, "db");
		const stat = readFileSync("/proc/self/stat", "utf8");
		const ticks = stat
			.slice(stat.lastIndexOf(")") + 1)
			.trim()
			.split(/\s+/)[19];
		const since = Math.round(Date.now() - process.uptime() * 1000);
		// The same ticks and a start time within the tolerance: another thread of this process, so the lock is live.
		plantLock(`${path}.lock`, { pid: process.pid, hostname: hostname(), instance: "0123456789abcdef", since: since + 100, ticks });
		expect(create({ timeout: 0 }).open(path, id(), READWRITE_CREATE_MAIN)).toBe(BUSY);
		// The same ticks but a start time a minute off: an earlier process that held this pid, so the lock is stale.
		plantLock(`${path}.lock`, { pid: process.pid, hostname: hostname(), instance: "0123456789abcdef", since: since - 60_000, ticks });
		const driver = create({ timeout: 0 });
		const a = id();
		expect(driver.open(path, a, READWRITE_CREATE_MAIN)).toBe(OK);
		expect(ownerOf(path).instance).not.toBe("0123456789abcdef");
		driver.close(a);
	});

	it("takes over a lock whose pid is alive but started at a different time", async () => {
		const dir = scratch();
		const path = join(dir, "db");
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
		try {
			const real = readFileSync(`/proc/${sleeper.pid}/stat`, "utf8");
			const ticks = real
				.slice(real.lastIndexOf(")") + 1)
				.trim()
				.split(/\s+/)[19];
			// The same pid with its true start time is live; with another start time the pid was reused, so it is stale.
			plantLock(`${path}.lock`, { pid: sleeper.pid, hostname: hostname(), ticks });
			expect(create({ timeout: 0 }).open(path, id(), READWRITE_CREATE_MAIN)).toBe(BUSY);
			plantLock(`${path}.lock`, { pid: sleeper.pid, hostname: hostname(), ticks: String(Number(ticks) + 12345) });
			const driver = create({ timeout: 0 });
			const a = id();
			expect(driver.open(path, a, READWRITE_CREATE_MAIN)).toBe(OK);
			expect(ownerOf(path).pid).toBe(process.pid);
			driver.close(a);
		} finally {
			sleeper.kill("SIGKILL");
		}
	});

	it("keeps a live pid live when its start time isn't recorded", () => {
		const dir = scratch();
		const path = join(dir, "db");
		plantLock(`${path}.lock`, { pid: process.ppid, hostname: hostname() });
		expect(create({ timeout: 0 }).open(path, id(), READWRITE_CREATE_MAIN)).toBe(BUSY);
	});
});

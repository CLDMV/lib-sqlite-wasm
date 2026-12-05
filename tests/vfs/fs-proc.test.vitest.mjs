/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-proc.test.vitest.mjs
 *	@Date: 2026-12-05T11:14:36-08:00 (1796498076)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-05T11:16:59-08:00 (1796498219)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Owner-lock staleness checks that hinge on `/proc` and on the lock registry: a start time that can't be
 * read keeps a lock live, and a record this module instance wrote but no longer holds is stale.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, plantLock, scratch } from "./fs-helpers.mjs";
import { create } from "../../src/vfs/fs.mts";

/** Whether reads under /proc fail, as they do where /proc has no process table. */
const proc = vi.hoisted(() => ({ blocked: false, stat: undefined, reads: 0, failRead: 0 }));
vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal();
	return {
		...real,
		readFileSync: (path, ...rest) => {
			if (String(path).endsWith("owner.json") && ++proc.reads === proc.failRead)
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			if (proc.stat !== undefined && String(path).startsWith("/proc/")) return proc.stat;
			if (proc.blocked && String(path).startsWith("/proc/")) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			return real.readFileSync(path, ...rest);
		}
	};
});

const READWRITE_CREATE_MAIN = 0x2 | 0x4 | 0x100;
const [OK, BUSY] = [0, 5];

let nextId = 5_000_000;
const id = () => nextId++;

const ownerOf = (path) => JSON.parse(readFileSync(`${path}.lock/owner.json`, "utf8"));

afterEach(() => {
	proc.blocked = false;
	proc.stat = undefined;
	proc.reads = 0;
	proc.failRead = 0;
	cleanup();
});

describe("owner lock staleness", () => {
	it("takes over a record this module instance wrote but no longer holds", () => {
		const path = join(scratch(), "db");
		const driver = create({ timeout: 0 });
		const a = id();
		expect(driver.open(path, a, READWRITE_CREATE_MAIN)).toBe(OK);
		const { instance } = ownerOf(path);
		driver.close(a);
		// The lock was released, so a record carrying this instance's id is a leftover nobody holds.
		plantLock(`${path}.lock`, { pid: process.pid, hostname: hostname(), instance });
		const b = id();
		expect(driver.open(path, b, READWRITE_CREATE_MAIN)).toBe(OK);
		driver.close(b);
	});

	it("keeps another instance's own-pid lock live when /proc can't be read", async () => {
		const path = join(scratch(), "db");
		// A fresh copy of the driver: the start ticks are read once per module instance and an earlier test has read them.
		vi.resetModules();
		const fresh = await import("../../src/vfs/fs.mts");
		proc.blocked = true;
		plantLock(`${path}.lock`, {
			pid: process.pid,
			hostname: hostname(),
			instance: "0123456789abcdef",
			since: 1,
			ticks: "1"
		});
		expect(fresh.create({ timeout: 0 }).open(path, id(), READWRITE_CREATE_MAIN)).toBe(BUSY);
	});

	it("takes over a record this instance wrote while this instance holds a different lock", () => {
		const dir = scratch();
		const first = join(dir, "first");
		const second = join(dir, "second");
		const driver = create({ timeout: 0 });
		const a = id();
		expect(driver.open(first, a, READWRITE_CREATE_MAIN)).toBe(OK);
		const { instance } = ownerOf(first);
		// This instance holds `first`, so a record under `second` that names it but isn't the one it holds is a leftover.
		plantLock(`${second}.lock`, { pid: process.pid, hostname: hostname(), instance, started: new Date(0).toISOString() });
		const b = id();
		expect(driver.open(second, b, READWRITE_CREATE_MAIN)).toBe(OK);
		driver.close(b);
		driver.close(a);
	});

	it.each([
		["a stat line that stops before the start time", "1 (node) S 0 0"],
		["a start time that isn't a number", `1 (node) S ${Array.from({ length: 18 }, () => "0").join(" ")} later 0`]
	])("treats %s as unreadable", async (_label, stat) => {
		const path = join(scratch(), "db");
		vi.resetModules();
		const fresh = await import("../../src/vfs/fs.mts");
		proc.stat = stat;
		plantLock(`${path}.lock`, { pid: process.pid, hostname: hostname(), instance: "0123456789abcdef", since: 1, ticks: "1" });
		expect(fresh.create({ timeout: 0 }).open(path, id(), READWRITE_CREATE_MAIN)).toBe(BUSY);
	});
});

describe("busy error and discarded files", () => {
	it("reports no holder when the lock's owner record disappears before the error is built", async () => {
		const path = join(scratch(), "db");
		const sleeper = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });
		try {
			plantLock(`${path}.lock`, { pid: sleeper.pid, hostname: hostname() });
			// A first attempt counts the owner reads; the second fails the last one, which is the error's own read.
			const first = await create({ timeout: 0 })
				.prepare(path)
				.catch((thrown) => thrown);
			expect(first.owner.pid).toBe(sleeper.pid);
			proc.failRead = proc.reads;
			proc.reads = 0;
			const error = await create({ timeout: 0 })
				.prepare(path)
				.catch((thrown) => thrown);
			expect(error.code).toBe("SQLITE_BUSY");
			expect(error.owner).toBeUndefined();
		} finally {
			sleeper.kill("SIGKILL");
		}
	});

	it("keeps a file it created once the file has content", async () => {
		const path = join(scratch(), "db");
		const driver = create({ timeout: 0 });
		const name = await driver.prepare(path);
		writeFileSync(name, "data");
		driver.release(name, true);
		expect(existsSync(name)).toBe(true);
	});

	it("tolerates a file it created that is already gone", async () => {
		const path = join(scratch(), "db");
		const driver = create({ timeout: 0 });
		const name = await driver.prepare(path);
		expect(() => driver.release(name, true)).not.toThrow();
		expect(existsSync(name)).toBe(false);
	});
});

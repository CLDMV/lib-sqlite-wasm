/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/wait.test.vitest.mjs
 *	@Date: 2026-12-04T22:48:20-08:00 (1796453300)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:17-08:00 (1795642217)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The `wait` option: how long an open (and an attach or backup target) waits for another process's owner
 * lock, separate from `timeout`, which is also SQLite's busy timeout. Without `wait`, `timeout` covers both.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryDriver } from "../../src/vfs/memory.mts";
import { install } from "../../src/vfs/registry.mts";
import { child } from "../vfs/fs-helpers.mjs";
import { rejected, sqlite, unique } from "./helpers.mjs";

const LOCK_CHILD = new URL("./lock-child.mjs", import.meta.url).pathname;
const made = [];
const procs = [];
afterEach(async () => {
	for (const proc of procs.splice(0)) {
		proc.proc.kill("SIGKILL");
		await proc.exited;
	}
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

const folder = () => {
	const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-wait-"));
	made.push(directory);
	return directory;
};

/** Starts a process that holds `path` open until told to close (or `ms` pass); resolves once it does. */
async function holder(path, ms) {
	const proc = child("hold", path, ...(ms === undefined ? [] : [ms]));
	procs.push(proc);
	expect(await proc.next()).toBe("open");
	return proc;
}

/** How long `promise` took to settle, with how it settled. */
async function timed(promise) {
	const start = performance.now();
	const outcome = await promise.then(
		(value) => ({ value }),
		(error) => ({ error })
	);
	return { ...outcome, elapsed: performance.now() - start };
}

describe("wait: the owner lock", () => {
	it("fails at once with wait: 0 even when timeout is long", async () => {
		const path = join(folder(), "a.db");
		await holder(path);
		const { error, elapsed } = await timed(sqlite.open(path, { timeout: 20000, wait: 0, journal: "delete" }));
		expect(error).toMatchObject({ code: "SQLITE_BUSY" });
		expect(elapsed).toBeLessThan(2000);
	});

	it("is covered by timeout when wait is absent", async () => {
		const path = join(folder(), "b.db");
		await holder(path);
		const { error, elapsed } = await timed(sqlite.open(path, { timeout: 400, journal: "delete" }));
		expect(error).toMatchObject({ code: "SQLITE_BUSY" });
		expect(elapsed).toBeGreaterThanOrEqual(350);
		expect(elapsed).toBeLessThan(5000);
	});

	it("waits longer than timeout, which then stays the busy timeout", async () => {
		const path = join(folder(), "c.db");
		const other = await holder(path);
		const opening = sqlite.open(path, { timeout: 0, wait: 20000, journal: "delete" });
		setTimeout(() => other.send("close"), 300);
		const db = await opening;
		expect(db.pragma.get("busy_timeout")).toBe(0);
		db.close();
		const plain = await sqlite.open(join(folder(), "d.db"), { timeout: 1234, wait: 0 });
		expect(plain.pragma.get("busy_timeout")).toBe(1234);
		plain.close();
	});

	it("accepts Infinity and waits for as long as it takes", async () => {
		const path = join(folder(), "e.db");
		await holder(path, 400);
		const db = await sqlite.open(path, { timeout: 0, wait: Infinity, journal: "delete" });
		expect(db.info.open).toBe(true);
		db.close();
	});

	it("rejects a wait that isn't a non-negative integer or Infinity", async () => {
		for (const wait of [-1, 1.5, NaN, "5", null, -Infinity]) {
			expect((await rejected(sqlite.open(unique("wait"), { storage: "memory", wait }))).message).toMatch(/wait must be/);
		}
	});

	it('applies to the "db" lock too', async () => {
		const path = join(folder(), "f.db");
		const proc = spawn(process.execPath, [LOCK_CHILD, path, "db"], { stdio: ["pipe", "pipe", "inherit"] });
		const exited = new Promise((resolve) => proc.on("exit", resolve));
		procs.push({ proc, exited });
		await new Promise((resolve) => proc.stdout.once("data", resolve));
		const { error, elapsed } = await timed(sqlite.open(path, { lock: "db", timeout: 20000, wait: 0, journal: "delete" }));
		expect(error).toMatchObject({ code: "SQLITE_BUSY" });
		expect(elapsed).toBeLessThan(2000);
	});
});

describe("wait: attach and backup claims", () => {
	it("an attach target uses wait, not timeout", async () => {
		const dir = folder();
		const other = join(dir, "other.db");
		await holder(other);
		const db = await sqlite.open(join(dir, "main.db"), { timeout: 20000, wait: 0, journal: "delete" });
		const { error, elapsed } = await timed(db.attach(other, "other"));
		expect(error).toMatchObject({ code: "SQLITE_BUSY" });
		expect(elapsed).toBeLessThan(2000);
		db.close();
	});

	it("a backup target uses wait, not timeout", async () => {
		const dir = folder();
		const target = join(dir, "copy.db");
		await holder(target);
		const db = await sqlite.open(join(dir, "main.db"), { timeout: 20000, wait: 0, journal: "delete" });
		db.execute("create table t(x)");
		const { error, elapsed } = await timed(db.backup(target));
		expect(error).toMatchObject({ code: "SQLITE_BUSY" });
		expect(elapsed).toBeLessThan(2000);
		db.close();
	});

	it("without wait, attach waits for timeout", async () => {
		const dir = folder();
		const other = join(dir, "other.db");
		await holder(other);
		const db = await sqlite.open(join(dir, "main.db"), { timeout: 400, journal: "delete" });
		const { error, elapsed } = await timed(db.attach(other, "other"));
		expect(error).toMatchObject({ code: "SQLITE_BUSY" });
		expect(elapsed).toBeGreaterThanOrEqual(350);
		db.close();
	});
});

describe("wait: reaches the OPFS driver", () => {
	it("passes wait to the driver for the open, an attach and a backup, and nothing when it isn't given", async () => {
		const seen = [];
		const previous = install("opfs", async () => ({
			create: (options) => {
				seen.push(options);
				const driver = new MemoryDriver();
				driver.prepare = async (path) => path;
				return driver;
			}
		}));
		try {
			const db = await sqlite.open(unique("opfs-wait"), { storage: "opfs", timeout: 10, wait: 77, journal: "delete" });
			await db.attach(unique("attached"), "side");
			await db.backup(unique("copy"));
			expect(seen.map((options) => [options.timeout, options.wait])).toEqual([
				[10, 77],
				[10, 77],
				[10, 77]
			]);
			db.close();
			seen.length = 0;
			const plain = await sqlite.open(unique("opfs-plain"), { storage: "opfs", timeout: 10, journal: "delete" });
			expect(seen).toHaveLength(1);
			expect("wait" in seen[0]).toBe(false);
			plain.close();
		} finally {
			install("opfs", previous);
		}
	});
});

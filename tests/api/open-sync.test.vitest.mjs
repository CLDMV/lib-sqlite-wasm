/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/open-sync.test.vitest.mjs
 *	@Date: 2026-12-07T04:48:21-08:00 (1796647701)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-08T23:51:29-08:00 (1796802689)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `sqlite.openSync()` and `sqlite.ready()`: the errors before `ready()`, parity with `open()` for every
 * lock outcome (free, held by a live process, stale from a dead process, an owner-less folder), and the option checks.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { rejected, sqlite, thrown } from "./helpers.mjs";

const CHILD = fileURLToPath(new URL("./lock-child.mjs", import.meta.url));

/** Whether this system has /proc (process start times are read from it). */
const hasProc = existsSync(`/proc/${process.pid}/stat`);

const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A fresh scratch folder, removed after the test. */
function scratch() {
	const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-open-sync-"));
	made.push(directory);
	return directory;
}

/** The pid of a process that has already exited. */
function deadPid() {
	return spawnSync(process.execPath, ["-e", ""]).pid;
}

/** Starts lock-child.mjs, which holds `path` open with `lock` until told to close; resolves once it has it. */
async function holder(path, lock) {
	const proc = spawn(process.execPath, [CHILD, path, lock], { stdio: ["pipe", "pipe", "inherit"] });
	const exited = new Promise((resolve) => proc.on("exit", resolve));
	proc.stdout.setEncoding("utf8");
	await new Promise((resolve) => proc.stdout.once("data", resolve));
	return {
		pid: proc.pid,
		async close() {
			proc.stdin.write("close\n");
			await exited;
		}
	};
}

// This file's first tests run before anything has loaded the runtime, so they see the "not ready" state.
describe("openSync before ready()", () => {
	it("throws until ready() has completed", () => {
		const error = thrown(() => sqlite.openSync(join(scratch(), "early.db")));
		expect(error).toBeInstanceOf(Error);
		expect(error.message).toMatch(/await sqlite\.ready\(\)/);
	});

	it("still throws after an async open() has loaded only the runtime and the driver", async () => {
		const path = join(scratch(), "partial.db");
		(await sqlite.open(path)).close();
		expect(() => sqlite.openSync(path)).toThrow(/await sqlite\.ready\(\)/);
	});
});

describe("ready()", () => {
	it("resolves, and can be awaited again", async () => {
		await expect(sqlite.ready()).resolves.toBeUndefined();
		await expect(sqlite.ready()).resolves.toBeUndefined();
	});

	it("is a named export and on the default export, next to openSync", async () => {
		const entry = await import("../../src/index.mts");
		expect(entry.ready).toBe(sqlite.ready);
		expect(entry.openSync).toBe(sqlite.openSync);
	});
});

describe("openSync after ready()", () => {
	it("opens a file and returns the same database shape as open()", async () => {
		await sqlite.ready();
		const dir = scratch();
		const sync = sqlite.openSync(join(dir, "sync.db"));
		const async = await sqlite.open(join(dir, "async.db"), { timeout: 0 });
		expect(Object.keys(sync.info)).toEqual(Object.keys(async.info));
		expect({ ...sync.info, path: "", file: "" }).toEqual({ ...async.info, path: "", file: "" });
		expect(sync.constructor).toBe(async.constructor);
		for (const db of [sync, async]) {
			db.execute("create table t (a integer, b text)");
			expect(db.prepare("insert into t values (?, ?)").run(1, "x")).toEqual({ changes: 1, rowid: 1 });
			expect(db.prepare("select a, b from t").all()).toEqual([{ a: 1, b: "x" }]);
		}
		sync.close();
		async.close();
		expect(existsSync(join(dir, "sync.db.lock"))).toBe(false);
	});

	it("takes the owner lock beside the file and gives it back on close", async () => {
		await sqlite.ready();
		const path = join(scratch(), "owned.db");
		const db = sqlite.openSync(path);
		expect(db.info.lock).toBe("beside");
		expect(JSON.parse(readFileSync(`${path}.lock/owner.json`, "utf8"))).toMatchObject({ pid: process.pid, hostname: hostname() });
		db.close();
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	it("honours the same options as open(): readonly, create, journal, bigint", async () => {
		await sqlite.ready();
		const path = join(scratch(), "options.db");
		const missing = thrown(() => sqlite.openSync(path, { create: false }));
		expect(missing).toBeInstanceOf(sqlite.error);
		expect(missing.code).toBe((await rejected(sqlite.open(path, { create: false, timeout: 0 }))).code);
		const db = sqlite.openSync(path, { journal: "delete", bigint: true });
		db.execute("create table t (n integer); insert into t values (7)");
		expect(db.prepare("select n from t").pluck.get()).toBe(7n);
		db.close();
		const readonly = sqlite.openSync(path, { readonly: true });
		expect(() => readonly.execute("create table z (a)")).toThrow(sqlite.error);
		readonly.close();
	});

	it("reports a bad path and bad options with the same errors as open()", async () => {
		await sqlite.ready();
		expect(() => sqlite.openSync(42)).toThrow(TypeError);
		expect(() => sqlite.openSync("x.db", null)).toThrow(TypeError);
		expect(() => sqlite.openSync("x.db", { journal: "nope" })).toThrow(/journal must be one of/);
	});
});

describe("openSync lock outcomes match open()", () => {
	for (const lock of ["beside", "temp", "db"]) {
		it(`${lock}: free`, async () => {
			await sqlite.ready();
			const path = join(scratch(), `${lock}-free.db`);
			const db = sqlite.openSync(path, { lock });
			expect(db.info.lock).toBe(lock);
			db.close();
			const again = await sqlite.open(path, { lock, timeout: 0 });
			expect(again.info.lock).toBe(lock);
			again.close();
		});

		it(`${lock}: held by a live process`, async () => {
			await sqlite.ready();
			const path = join(scratch(), `${lock}-held.db`);
			const other = await holder(path, lock);
			const sync = thrown(() => sqlite.openSync(path, { lock }));
			const async = await rejected(sqlite.open(path, { lock, timeout: 0 }));
			await other.close();
			for (const error of [sync, async]) {
				expect(error).toBeInstanceOf(sqlite.error);
				expect(error.code).toBe("SQLITE_BUSY");
			}
			expect(sync.message).toBe(async.message);
			if (lock === "db") expect(sync.owner).toMatchObject({ pid: other.pid, hostname: hostname() });
			// The failed open left nothing behind: the holder has gone, so the file opens now.
			sqlite.openSync(path, { lock }).close();
		});
	}

	for (const lock of ["beside", "temp"]) {
		it(`${lock}: a stale lock from a dead process is taken over`, async () => {
			await sqlite.ready();
			const dir = scratch();
			const path = join(dir, `${lock}-stale.db`);
			// Let the async path create the lock folder for this path, then plant a dead owner in it.
			const probe = await sqlite.open(path, { lock, timeout: 0 });
			const folder = probe.info.lock === "beside" ? `${path}.lock` : undefined;
			probe.close();
			const record = { pid: deadPid(), hostname: hostname(), started: new Date().toISOString() };
			if (folder) {
				mkdirSync(folder);
				writeFileSync(join(folder, "owner.json"), JSON.stringify(record));
			}
			const db = sqlite.openSync(path, { lock });
			if (folder) expect(JSON.parse(readFileSync(join(folder, "owner.json"), "utf8")).pid).toBe(process.pid);
			db.close();
		});
	}

	// The start time comes from /proc, which only Linux has; elsewhere a live pid stays live.
	it.skipIf(!hasProc)("a stale lock is judged by the process start time too: a reused pid with another start time is stale", async () => {
		await sqlite.ready();
		const path = join(scratch(), "reused.db");
		const folder = `${path}.lock`;
		mkdirSync(folder);
		// This very process's pid is alive, but the recorded start time (ticks) is not this process's: the pid was reused.
		writeFileSync(
			join(folder, "owner.json"),
			JSON.stringify({ pid: process.ppid, hostname: hostname(), started: new Date().toISOString(), ticks: "1" })
		);
		const db = sqlite.openSync(path);
		expect(JSON.parse(readFileSync(join(folder, "owner.json"), "utf8")).pid).toBe(process.pid);
		db.close();
	});

	it("a live owner on this host with a matching record keeps the lock", async () => {
		await sqlite.ready();
		const path = join(scratch(), "live-record.db");
		const folder = `${path}.lock`;
		mkdirSync(folder);
		writeFileSync(
			join(folder, "owner.json"),
			JSON.stringify({ pid: process.ppid, hostname: hostname(), started: new Date().toISOString() })
		);
		const error = thrown(() => sqlite.openSync(path));
		expect(error.code).toBe("SQLITE_BUSY");
		expect(error.owner).toMatchObject({ pid: process.ppid });
		expect((await rejected(sqlite.open(path, { timeout: 0 }))).code).toBe("SQLITE_BUSY");
	});

	it("an owner-less lock folder is replaced", async () => {
		await sqlite.ready();
		const path = join(scratch(), "ownerless.db");
		mkdirSync(`${path}.lock`);
		const db = sqlite.openSync(path);
		expect(JSON.parse(readFileSync(`${path}.lock/owner.json`, "utf8")).pid).toBe(process.pid);
		db.close();
		mkdirSync(`${path}.lock`);
		const viaOpen = await sqlite.open(path, { timeout: 0 });
		viaOpen.close();
	});

	it("a second openSync in this process shares the lock like a second open()", async () => {
		await sqlite.ready();
		const path = join(scratch(), "twice.db");
		const first = sqlite.openSync(path, { journal: "delete" });
		const second = sqlite.openSync(path, { journal: "delete" });
		first.close();
		expect(existsSync(`${path}.lock`)).toBe(true);
		second.close();
		expect(existsSync(`${path}.lock`)).toBe(false);
	});

	it("db lock: stale and foreign rows are removed, and the row is deleted on close", async () => {
		await sqlite.ready();
		const path = join(scratch(), "rows.db");
		const setup = sqlite.openSync(path, { lock: "temp", journal: "delete" });
		setup.execute("create table _cldmv_lock (pid integer not null, host text not null, started text not null)");
		setup.prepare("insert into _cldmv_lock values (?, ?, 'x')").run(deadPid(), hostname());
		setup.prepare("insert into _cldmv_lock values (?, ?, 'x')").run(1, "another-host");
		setup.close();
		const db = sqlite.openSync(path, { lock: "db", journal: "delete" });
		expect(db.prepare("select pid from _cldmv_lock").pluck.all()).toEqual([process.pid]);
		db.close();
		const readonly = sqlite.openSync(path, { lock: "db", readonly: true, journal: "delete" });
		expect(readonly.prepare("select count(*) from _cldmv_lock").pluck.get()).toBe(0);
		readonly.close();
	});
});

describe("openSync errors", () => {
	it("refuses a timeout above 0 and a wait above 0", async () => {
		await sqlite.ready();
		const path = join(scratch(), "timeout.db");
		for (const options of [{ timeout: 5000 }, { timeout: 1 }, { wait: 10 }, { timeout: 0, wait: Infinity }]) {
			expect(() => sqlite.openSync(path, options)).toThrow(/timeout \(and wait\) must be 0/);
		}
		expect(existsSync(`${path}.lock`)).toBe(false);
		// timeout defaults to 0, and an explicit 0 is fine for both.
		sqlite.openSync(path).close();
		sqlite.openSync(path, { timeout: 0, wait: 0 }).close();
	});

	it("refuses any storage but the files driver", async () => {
		await sqlite.ready();
		for (const [path, options] of [
			[":memory:", {}],
			["", {}],
			["x.db", { storage: "memory" }],
			["x.db", { storage: "opfs" }]
		]) {
			expect(thrown(() => sqlite.openSync(path, options)).message).toMatch(/only works with the files storage/);
		}
		sqlite.openSync(join(scratch(), "fs.db"), { storage: "fs" }).close();
	});

	it("fails with a plain error, not a leaked lock, when the file can't be opened", async () => {
		await sqlite.ready();
		const dir = scratch();
		const path = join(dir, "missing", "x.db");
		const error = thrown(() => sqlite.openSync(path));
		expect(error).toBeInstanceOf(sqlite.error);
		expect(existsSync(`${path}.lock`)).toBe(false);
	});
});

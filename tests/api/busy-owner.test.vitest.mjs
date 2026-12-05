/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/busy-owner.test.vitest.mjs
 *	@Date: 2026-11-25T01:49:24-08:00 (1795600164)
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
 * @fileoverview What a SQLITE_BUSY from a lock says about the lock: the holder (`owner`: pid, hostname, when it took
 * the lock) and the lock `folder`, for the owner lock and the "db" lock alike.
 */
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { child } from "../vfs/fs-helpers.mjs";
import { rejected, sqlite } from "./helpers.mjs";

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
	const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-busy-"));
	made.push(directory);
	return directory;
};

describe("SQLITE_BUSY from the owner lock", () => {
	it("names the holder and the lock folder", async () => {
		const path = join(folder(), "a.db");
		const holder = child("hold", path);
		procs.push(holder);
		expect(await holder.next()).toBe("open");
		const failure = await rejected(sqlite.open(path, { timeout: 0, journal: "delete" }));
		expect(failure).toMatchObject({ code: "SQLITE_BUSY", folder: `${path}.lock` });
		expect(failure.owner).toEqual({ pid: holder.proc.pid, hostname: hostname(), started: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
		expect(Number.isNaN(Date.parse(failure.owner.started))).toBe(false);
	});

	it('names the lock folder of a "temp" or folder lock too', async () => {
		const dir = folder();
		const path = join(dir, "b.db");
		const holder = child("hold", path);
		procs.push(holder);
		await holder.next();
		// The holder used "beside"; a second opener asking for the same folder sees the same holder.
		const failure = await rejected(sqlite.open(path, { timeout: 0, journal: "delete", lock: "beside" }));
		expect(failure.folder).toBe(`${path}.lock`);
		expect(failure.owner.pid).toBe(holder.proc.pid);
	});

	it("is undefined on errors that aren't a lock", async () => {
		const failure = await rejected(sqlite.open(join(folder(), "missing", "c.db"), { create: false }));
		expect(failure.owner).toBeUndefined();
		expect(failure.folder).toBeUndefined();
	});
});

describe('SQLITE_BUSY from the "db" lock', () => {
	it("gives the holder's pid and host as fields", async () => {
		const path = join(folder(), "d.db");
		const proc = spawn(process.execPath, [LOCK_CHILD, path, "db"], { stdio: ["pipe", "pipe", "inherit"] });
		procs.push({ proc, exited: new Promise((resolve) => proc.on("exit", resolve)) });
		await new Promise((resolve) => proc.stdout.once("data", resolve));
		const failure = await rejected(sqlite.open(path, { lock: "db", timeout: 0, journal: "delete" }));
		expect(failure).toMatchObject({ code: "SQLITE_BUSY" });
		expect(failure.owner).toEqual({ pid: proc.pid, hostname: hostname(), started: expect.any(String) });
		expect(failure.folder).toBeUndefined();
	});
});

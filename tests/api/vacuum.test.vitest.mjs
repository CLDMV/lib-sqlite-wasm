/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/vacuum.test.vitest.mjs
 *	@Date: 2026-12-03T00:00:00-08:00 (1796284800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-03T20:13:28+00:00 (1796328808)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `VACUUM INTO`: the target file is a main database SQLite opens on its own — it internally attaches the
 * target as `vacuum_<random>` — so the file never passes through `sqlite.open()` or `db.attach()` and no connection
 * ever claims it. The router must still send it to real storage instead of the memory fallback it keeps for temporary
 * files, which used to leave the whole operation a silent no-op.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryDriver } from "../../src/vfs/memory.mts";
import { install } from "../../src/vfs/registry.mts";
import { files, memory, sqlite, unique } from "./helpers.mjs";

const restore = [];
afterEach(() => {
	for (const undo of restore.splice(0)) undo();
});

/** Stands `driver` in for the "fs" storage until the test ends. */
function fakeFs(driver) {
	const previous = install("fs", async () => ({ create: () => driver }));
	restore.push(() => install("fs", previous));
}

describe("vacuum into", () => {
	// This test must run first: the router keeps the persistent driver of the first real-storage claim for the whole
	// process, so the refusal is only observable before any test here has opened a database on real storage.
	it("cannot write the target before any database has claimed real storage", async () => {
		const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-vacuum-"));
		restore.push(() => rmSync(directory, { recursive: true, force: true }));
		const db = await memory();
		const target = join(directory, "nowhere.db");
		try {
			db.execute(`vacuum into '${target}'`);
			expect.unreachable("VACUUM INTO wrote a file with nowhere to put it");
		} catch (thrown) {
			// The failure is loud, and says where it comes from.
			expect(thrown).toMatchObject({ code: "SQLITE_CANTOPEN" });
			expect(String(thrown.cause)).toMatch(/no storage driver is registered to hold/);
		}
		expect(existsSync(target)).toBe(false);
		db.close();
	});

	it("writes the target to the storage driver real databases use", async () => {
		const driver = new MemoryDriver();
		fakeFs(driver);
		const source = await sqlite.open(unique("vacuum-source"), { storage: "fs" });
		source.execute("create table t (x); insert into t values ('vacuumed')");
		const target = unique("vacuum");
		source.execute(`vacuum into '${target}'`);
		expect(driver.files()).toContain(target);
		// The target is a real database file: a connection on the same storage reads it back.
		const copy = await sqlite.open(target, { storage: "fs" });
		expect(copy.prepare("select x from t").pluck.get()).toBe("vacuumed");
		copy.close();
		source.close();
		// The target's route went away with its file: nothing of it lingers in the memory fallback.
		expect(files(target)).toEqual([]);
	});

	it("writes the target even when the source is a memory database", async () => {
		const driver = new MemoryDriver();
		fakeFs(driver);
		// One claim on real storage is enough for the whole process: the driver stays the one unclaimed main-database
		// files go to even after the connection that claimed it closes.
		const claim = await sqlite.open(unique("vacuum-fs"), { storage: "fs" });
		await claim.close();
		const db = await memory();
		db.execute("create table t (x); insert into t values ('from memory')");
		const target = unique("vacuum-memory");
		db.execute(`vacuum into '${target}'`);
		expect(driver.files()).toContain(target);
		db.close();
	});

	it("writes a real file on disk, with no journal or lock left beside it", async () => {
		const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-vacuum-"));
		restore.push(() => rmSync(directory, { recursive: true, force: true }));
		const source = join(directory, "source.db");
		const target = join(directory, "backup.db");
		const db = await sqlite.open(source, { journal: "delete" });
		db.execute("create table t (x); insert into t values (7)");
		expect(existsSync(target)).toBe(false);
		db.execute(`vacuum into '${target}'`);
		db.close();
		expect(existsSync(target)).toBe(true);
		expect(statSync(target).size).toBeGreaterThan(0);
		const copy = await sqlite.open(target, { journal: "delete" });
		expect(copy.prepare("select x from t").pluck.get()).toBe(7);
		copy.close();
		// The target's journal was deleted when its pager closed, and both owner locks went with the connections.
		expect(readdirSync(directory).sort()).toEqual(["backup.db", "source.db"]);
	});
});

/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/vacuum-method.test.vitest.mjs
 *	@Date: 2026-12-04T22:37:47-08:00 (1796452667)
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
 * @fileoverview `db.vacuum(target)`: `VACUUM INTO` with the target claimed on real storage first.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { create } from "../../src/vfs/fs.mts";
import { child } from "../vfs/fs-helpers.mjs";
import { memory, rejected, sqlite } from "./helpers.mjs";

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
	const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-vacuum-method-"));
	made.push(directory);
	return directory;
};

describe("db.vacuum()", () => {
	it("writes a compacted copy to a real file and leaves no lock behind", async () => {
		const directory = folder();
		const db = await sqlite.open(join(directory, "source.db"), { journal: "delete" });
		db.execute("create table t(x); insert into t values (1), (2)");
		const target = join(directory, "copy.db");
		await db.vacuum(target);
		expect(existsSync(target)).toBe(true);
		expect(readdirSync(directory).sort()).toEqual(["copy.db", "source.db", "source.db.lock"]);
		const copy = await sqlite.open(target, { journal: "delete" });
		expect(copy.prepare("select count(*) from t").pluck.get()).toBe(2);
		copy.close();
		db.close();
	});

	it("writes a memory database's copy to a file", async () => {
		const directory = folder();
		const db = await memory();
		db.execute("create table t(x); insert into t values ('m')");
		const target = join(directory, "from-memory.db");
		await db.vacuum(target, { storage: "fs" });
		const copy = await sqlite.open(target, { journal: "delete" });
		expect(copy.prepare("select x from t").pluck.get()).toBe("m");
		copy.close();
		db.close();
	});

	it("vacuums an attached schema", async () => {
		const directory = folder();
		const db = await sqlite.open(join(directory, "source.db"), { journal: "delete" });
		await db.attach(join(directory, "side.db"), "side");
		db.execute("create table side.s(b); insert into side.s values (9)");
		const target = join(directory, "side-copy.db");
		await db.vacuum(target, { schema: "side" });
		const copy = await sqlite.open(target, { journal: "delete" });
		expect(copy.prepare("select b from s").pluck.get()).toBe(9);
		copy.close();
		db.close();
	});

	it("checks its arguments and the connection", async () => {
		const db = await memory();
		expect((await rejected(db.vacuum(5))).message).toMatch(/target must be a string/);
		expect((await rejected(db.vacuum("x.db", { schema: 5 }))).message).toMatch(/schema must be a string/);
		db.close();
		expect(await rejected(db.vacuum("x.db"))).toMatchObject({ code: "SQLITE_MISUSE" });
	});

	it("fails when the target already holds data, and releases the claim", async () => {
		const directory = folder();
		const db = await sqlite.open(join(directory, "source.db"), { journal: "delete" });
		db.execute("create table t(x)");
		const target = join(directory, "copy.db");
		await db.vacuum(target);
		expect(await rejected(db.vacuum(target))).toMatchObject({ code: "SQLITE_ERROR" });
		expect(existsSync(`${target}.lock`)).toBe(false);
		db.close();
	});

	it('leaves the copy without the source\'s "db" lock rows', async () => {
		const directory = folder();
		const db = await sqlite.open(join(directory, "source.db"), { journal: "delete", lock: "db" });
		db.execute("create table t(x); insert into t values (1)");
		expect(db.prepare("select count(*) from _cldmv_lock").pluck.get()).toBe(1);
		const target = join(directory, "copy.db");
		await db.vacuum(target);
		// The source keeps its own row; the copy has the table but nobody holds it.
		expect(db.prepare("select count(*) from _cldmv_lock").pluck.get()).toBe(1);
		const copy = await sqlite.open(target, { journal: "delete", lock: "temp" });
		expect(copy.prepare("select count(*) from _cldmv_lock").pluck.get()).toBe(0);
		expect(copy.prepare("select count(*) from t").pluck.get()).toBe(1);
		expect(copy.prepare("select count(*) from pragma_database_list").pluck.get()).toBe(1);
		copy.close();
		db.close();
	});

	it("keeps an empty target file the caller made when VACUUM fails, and keeps one that holds data", async () => {
		const directory = folder();
		const db = await sqlite.open(join(directory, "source.db"), { journal: "delete" });
		db.execute("create table t(x)");
		const empty = join(directory, "empty.db");
		writeFileSync(empty, "");
		expect(await rejected(db.vacuum(empty, { schema: "nosuch" }))).toMatchObject({ code: "SQLITE_ERROR" });
		expect(existsSync(empty)).toBe(true);
		expect(statSync(empty).size).toBe(0);
		const full = join(directory, "full.db");
		await db.vacuum(full);
		const size = statSync(full).size;
		expect(await rejected(db.vacuum(full, { schema: "nosuch" }))).toMatchObject({ code: "SQLITE_ERROR" });
		expect(statSync(full).size).toBe(size);
		expect(existsSync(`${full}.lock`)).toBe(false);
		db.close();
	});

	it("removes an empty target the library created when the claim is discarded, and only on the last claim", async () => {
		const directory = folder();
		const driver = create({ timeout: 0 });
		const made = join(directory, "made.db");
		const name = await driver.prepare(made);
		// What SQLite does on opening the target before the statement fails.
		writeFileSync(name, "");
		driver.release(name, true);
		expect(existsSync(made)).toBe(false);
		expect(existsSync(`${made}.lock`)).toBe(false);

		const shared = join(directory, "shared.db");
		await driver.prepare(shared);
		await driver.prepare(shared);
		writeFileSync(shared, "");
		driver.release(shared, true);
		expect(existsSync(shared)).toBe(true);
		driver.release(shared, true);
		expect(existsSync(shared)).toBe(false);

		const kept = join(directory, "kept.db");
		writeFileSync(kept, "");
		await driver.prepare(kept);
		driver.release(kept, true);
		expect(existsSync(kept)).toBe(true);
	});

	it("waits for another process's lock on the target the way attach() does", async () => {
		const directory = folder();
		const target = join(directory, "busy.db");
		const proc = child("hold", target);
		procs.push(proc);
		expect(await proc.next()).toBe("open");
		const db = await sqlite.open(join(directory, "source.db"), { journal: "delete", timeout: 20000, wait: 0 });
		db.execute("create table t(x)");
		const start = performance.now();
		expect(await rejected(db.vacuum(target))).toMatchObject({ code: "SQLITE_BUSY" });
		expect(performance.now() - start).toBeLessThan(2000);
		db.close();
	});
});

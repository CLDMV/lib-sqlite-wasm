/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/vacuum-method.test.vitest.mjs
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
 * @fileoverview `db.vacuum(target)`: `VACUUM INTO` with the target claimed on real storage first.
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { memory, rejected, sqlite } from "./helpers.mjs";

const made = [];
afterEach(() => {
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
});

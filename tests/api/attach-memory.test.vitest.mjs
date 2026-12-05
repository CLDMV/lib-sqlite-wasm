/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/attach-memory.test.vitest.mjs
 *	@Date: 2026-12-04T23:44:23-08:00 (1796456663)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:14-08:00 (1795642214)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Attaching an in-memory database that already holds data, from an anonymous (`:memory:`) connection and
 * from a named one. The target of a populated database is in WAL mode, which only opens in exclusive locking mode, and a
 * connection that isn't in WAL mode itself runs in normal mode: the attach must not depend on that.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { memory, rejected, sqlite, unique } from "./helpers.mjs";

const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A fresh scratch folder, removed after the test. */
function scratch() {
	const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-attach-"));
	made.push(directory);
	return directory;
}

/** A file database holding one row, closed again. */
async function file(path, journal) {
	const db = await sqlite.open(path, { storage: "fs", journal });
	db.execute("create table t(x); insert into t values (1)");
	await db.close();
}

/** A named memory database holding one row, closed again (its file stays in the memory driver). */
async function populated() {
	const name = unique("populated");
	const db = await memory(name);
	db.execute("create table t(x); insert into t values (1)");
	await db.close();
	return name;
}

/** The ways to open the connection that attaches. */
const connections = {
	"an anonymous :memory: connection": () => sqlite.open(":memory:"),
	"a named memory connection": () => memory(),
	"a named memory connection in rollback-journal mode": () => memory(unique("source"), { journal: "delete" })
};

describe.each(Object.entries(connections))("attach(name, schema, { storage: 'memory' }) from %s", (_label, open) => {
	it("attaches an empty target", async () => {
		const db = await open();
		await db.attach(unique("empty"), "side", { storage: "memory" });
		db.execute("create table side.t(x); insert into side.t values (7)");
		expect(db.prepare("select x from side.t").pluck.get()).toBe(7);
		await db.detach("side");
		db.close();
	});

	it("attaches a target that already holds data", async () => {
		const name = await populated();
		const db = await open();
		const mode = db.pragma.get("locking_mode");
		await db.attach(name, "side", { storage: "memory" });
		expect(db.prepare("select x from side.t").pluck.get()).toBe(1);
		db.execute("insert into side.t values (2)");
		expect(db.prepare("select count(*) from side.t").pluck.get()).toBe(2);
		// The attach doesn't leave the connection in another locking mode.
		expect(db.pragma.get("locking_mode")).toBe(mode);
		await db.detach("side");
		db.close();
		// The data survives the detach, and the file can be opened again.
		const again = await memory(name);
		expect(again.prepare("select count(*) from t").pluck.get()).toBe(2);
		again.close();
	});

	it("attaches the populated target a second time after detaching it", async () => {
		const name = await populated();
		const db = await open();
		await db.attach(name, "one", { storage: "memory" });
		await db.detach("one");
		await db.attach(name, "two", { storage: "memory" });
		expect(db.prepare("select count(*) from two.t").pluck.get()).toBe(1);
		await db.detach("two");
		db.close();
	});
});

describe("attach(path, schema) of a file database from an anonymous :memory: connection", () => {
	it("attaches a file in WAL mode", async () => {
		const path = join(scratch(), "wal.db");
		await file(path, "wal");
		const db = await sqlite.open(":memory:");
		await db.attach(path, "side");
		expect(db.prepare("select x from side.t").pluck.get()).toBe(1);
		db.execute("insert into side.t values (2)");
		expect(db.prepare("select count(*) from side.t").pluck.get()).toBe(2);
		await db.detach("side");
		db.close();
	});

	it("leaves no lock on a file attached in rollback-journal mode", async () => {
		const path = join(scratch(), "delete.db");
		await file(path, "delete");
		const db = await sqlite.open(":memory:", { journal: "delete" });
		await db.attach(path, "side");
		expect(db.prepare("select x from side.t").pluck.get()).toBe(1);
		// Another connection writes to the file while it is still attached.
		const other = await sqlite.open(path, { storage: "fs", journal: "delete", timeout: 0 });
		other.execute("insert into t values (2)");
		other.close();
		expect(db.prepare("select count(*) from side.t").pluck.get()).toBe(2);
		await db.detach("side");
		db.close();
	});

	it("leaves no lock on a file in WAL mode that the connection converts to a rollback journal", async () => {
		const path = join(scratch(), "converted.db");
		await file(path, "wal");
		const db = await sqlite.open(":memory:", { journal: "delete" });
		await db.attach(path, "side");
		expect(db.prepare("pragma side.journal_mode").pluck.get()).toBe("delete");
		expect(db.prepare("pragma side.locking_mode").pluck.get()).toBe("normal");
		const other = await sqlite.open(path, { storage: "fs", journal: "delete", timeout: 0 });
		other.execute("insert into t values (2)");
		other.close();
		await db.detach("side");
		db.close();
	});

	it("keeps another schema's own locking mode through a later attach", async () => {
		const directory = scratch();
		const first = join(directory, "first.db");
		const second = join(directory, "second.db");
		await file(first, "delete");
		await file(second, "wal");
		const db = await sqlite.open(":memory:", { journal: "delete" });
		await db.attach(first, "one");
		db.execute("pragma one.locking_mode = exclusive");
		await db.attach(second, "two");
		expect(db.prepare("pragma one.locking_mode").pluck.get()).toBe("exclusive");
		await db.detach("two");
		await db.detach("one");
		db.close();
	});

	it("releases the lock folder when the connection closes while the attach waits for its claim", async () => {
		const path = join(scratch(), "pending.db");
		await file(path, "wal");
		const db = await sqlite.open(":memory:");
		const pending = db.attach(path, "side");
		db.close();
		await rejected(pending);
		expect(existsSync(`${path}.lock`)).toBe(false);
	});
});

/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/browser/targets.browser.vitest.mjs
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
 * Where the VACUUM INTO, attach and backup targets of a memory connection go, in a real browser worker on OPFS: the
 * defaults the Node suite checks against the fs driver, run against the real OPFS driver and real sync access handles.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import client from "../../src/worker/client.mts";

const script = new URL("./fixtures/db-worker.mjs", import.meta.url);
const open = [];

/** Connects through a new worker; closed after the test. */
async function connect(path, options) {
	const db = await client.connect(script, path, options);
	open.push(db);
	return db;
}

/** Names at the top of the origin's OPFS. */
async function names() {
	const root = await navigator.storage.getDirectory();
	const found = [];
	for await (const name of root.keys()) found.push(name);
	return found.sort();
}

beforeEach(async () => {
	const root = await navigator.storage.getDirectory();
	for (const name of await names()) await root.removeEntry(name, { recursive: true });
});

afterEach(async () => {
	for (const db of open.splice(0)) await db.close();
});

/** A memory connection with one table. */
async function source(name = ":memory:") {
	const db = await connect(name, { storage: "memory" });
	await db.execute("create table t(a); insert into t values (1), (2), (3)");
	return db;
}

describe("targets of a memory connection, on OPFS", () => {
	it("VACUUM INTO: a bare statement can't prepare its target, db.vacuum() writes it to OPFS", async () => {
		const db = await source();
		await expect(db.execute("vacuum into 'bare.db'")).rejects.toMatchObject({ code: "SQLITE_CANTOPEN" });
		expect(await names()).toEqual([]);
		await db.vacuum("vacuumed.db");
		expect(await names()).toEqual(["vacuumed.db"]);
		const copy = await connect("vacuumed.db");
		expect(await copy.prepare("select count(*) from t").pluck.get()).toBe(3);
		expect(await copy.prepare("pragma integrity_check").pluck.get()).toBe("ok");
	});

	it("vacuum: a failed statement leaves no empty file on OPFS", async () => {
		const db = await source();
		await expect(db.vacuum("failed.db", { schema: "nosuch" })).rejects.toMatchObject({ code: "SQLITE_ERROR" });
		expect(await names()).toEqual([]);
	});

	it("vacuum: a failed statement keeps an empty file the caller made", async () => {
		const root = await navigator.storage.getDirectory();
		await root.getFileHandle("mine.db", { create: true });
		const db = await source();
		await expect(db.vacuum("mine.db", { schema: "nosuch" })).rejects.toMatchObject({ code: "SQLITE_ERROR" });
		expect(await names()).toEqual(["mine.db"]);
	});

	it("attach: a file target is a database on OPFS", async () => {
		const db = await source();
		await db.attach("attached.db", "side");
		await db.execute("create table side.s(b); insert into side.s values ('on opfs')");
		await db.detach("side");
		expect(await names()).toContain("attached.db");
		const again = await connect("attached.db");
		expect(await again.prepare("select b from s").pluck.get()).toBe("on opfs");
	});

	it('backup: with no storage the copy is in memory, with storage "opfs" it is on OPFS', async () => {
		// A named memory database: attaching a populated memory file to a ":memory:" connection fails with CANTOPEN.
		const db = await source("source-in-memory.db");
		await db.backup("in-memory.db");
		expect(await names()).toEqual([]);
		// The copy is a memory database under that name: attaching it by name finds the data.
		await db.attach("in-memory.db", "copy", { storage: "memory" });
		expect(await db.prepare("select count(*) from copy.t").pluck.get()).toBe(3);
		await db.detach("copy");

		await db.backup("on-opfs.db", { storage: "opfs" });
		expect(await names()).toEqual(["on-opfs.db"]);
		const copy = await connect("on-opfs.db");
		expect(await copy.prepare("select count(*) from t").pluck.get()).toBe(3);
	});
});

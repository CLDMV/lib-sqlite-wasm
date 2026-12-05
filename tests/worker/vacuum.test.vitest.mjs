/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/worker/vacuum.test.vitest.mjs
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
 * @fileoverview `db.vacuum()` through the worker client on OPFS (the in-memory fake). A bare `VACUUM INTO` statement
 * fails there with SQLITE_CANTOPEN, because OPFS needs a file prepared before SQLite opens it; `vacuum()` prepares it.
 */
import { afterEach, describe, expect, it } from "vitest";
import { connect } from "../../src/worker/client.mts";
import { listen } from "../../src/worker/host.mts";
import { loadSqliteModule } from "../../src/core/loader.mts";
import { fakedirectory, fakelocks } from "../fakes/opfs.mjs";

const module = await loadSqliteModule();
const ports = [];

/** A client-side port connected to a fresh host on `root`. */
function channel(root, locks) {
	const { port1, port2 } = new MessageChannel();
	ports.push(port1, port2);
	listen(port2, { wasm: module, root, locks });
	return port1;
}

function store() {
	const root = new fakedirectory();
	const locks = fakelocks();
	return { root, locks, port: channel(root, locks) };
}

afterEach(() => {
	for (const port of ports.splice(0)) port.close();
});

let counter = 0;
/** A file name no other test uses: hosts in one process share the SQLite instance, and with it the routes of open files. */
const unique = (label) => `${label}-${++counter}.db`;

describe("vacuum() on OPFS", () => {
	it("fails for a bare VACUUM INTO, which OPFS can't prepare in time", async () => {
		const { port } = store();
		const db = await connect(port, unique("source"), { journal: "delete" });
		await db.execute("create table t(a); insert into t values (1)");
		await expect(db.execute(`vacuum into '${unique("bare")}'`)).rejects.toMatchObject({ code: "SQLITE_CANTOPEN" });
		await db.close();
	});

	it("writes the target to OPFS, where the same connection reads it back", async () => {
		const { root, locks, port } = store();
		const db = await connect(port, unique("source"), { journal: "delete" });
		await db.execute("create table t(a); insert into t values (1), (2), (3)");
		const target = unique("copy");
		await db.vacuum(target);
		expect(root.names()).toContain(target);
		// The target's lock went back with the call: only the source's is still held.
		expect(locks.held.size).toBe(1);
		await db.attach(target, "copy");
		expect(await db.prepare("select count(*) from copy.t").pluck.get()).toBe(3);
		expect(await db.prepare("pragma copy.integrity_check").pluck.get()).toBe("ok");
		await db.close();
		expect(locks.held.size).toBe(0);
	});

	it("vacuums an attached schema", async () => {
		const { root, port } = store();
		const db = await connect(port, unique("source"), { journal: "delete" });
		await db.attach(unique("side"), "side");
		await db.execute("create table side.s(b); insert into side.s values (7)");
		const target = unique("side-copy");
		await db.vacuum(target, { schema: "side" });
		expect(root.names()).toContain(target);
		await db.close();
	});

	it("fails like VACUUM INTO when the target already holds data, and gives the file back", async () => {
		const { locks, port } = store();
		const db = await connect(port, unique("source"), { journal: "delete" });
		await db.execute("create table t(a)");
		const target = unique("copy");
		await db.vacuum(target);
		await expect(db.vacuum(target)).rejects.toMatchObject({ code: "SQLITE_ERROR" });
		expect(locks.held.size).toBe(1);
		await db.close();
	});

	it("writes a memory database's copy to OPFS", async () => {
		const { root, port } = store();
		const db = await connect(port, ":memory:");
		await db.execute("create table t(a); insert into t values (1)");
		const target = unique("from-memory");
		await db.vacuum(target, { storage: "opfs" });
		expect(root.names()).toContain(target);
		await db.close();
	});
});

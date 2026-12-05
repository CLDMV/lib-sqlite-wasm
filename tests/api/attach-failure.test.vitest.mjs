/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/attach-failure.test.vitest.mjs
 *	@Date: 2026-12-05T00:19:35-08:00 (1796458775)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-05T11:16:56-08:00 (1796498216)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A failure after the ATTACH itself succeeded leaves nothing attached and no lock folder behind.
 * The failure is injected by making the engine refuse one chosen internal statement.
 */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { connection, rejected, sqlite } from "./helpers.mjs";

const SQLITE_IOERR = 10;
const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A file database holding one row, closed again. */
async function file(journal) {
	const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-attach-failure-"));
	made.push(directory);
	const path = join(directory, "target.db");
	const db = await sqlite.open(path, { storage: "fs", journal });
	db.execute("create table t(x); insert into t values (1)");
	await db.close();
	return path;
}

/**
 * Makes this connection's engine refuse to compile the internal statement `sql`, once. The engine's exports are
 * frozen, so the connection gets its own copy of the runtime with a wrapped `sqlite3_prepare_v3`.
 */
function refuse(db, sql) {
	const state = connection(db);
	const { runtime } = state;
	const { exports, memory } = runtime.instance;
	let pending = true;
	const wrapped = {
		...exports,
		sqlite3_prepare_v3: (handle, text, bytes, flags, out, tail) => {
			if (pending && memory.readCString(text) === sql) {
				pending = false;
				return SQLITE_IOERR;
			}
			return exports.sqlite3_prepare_v3(handle, text, bytes, flags, out, tail);
		}
	};
	state.runtime = { ...runtime, instance: { ...runtime.instance, exports: wrapped } };
}

/** The schemas the connection has attached. */
function schemas(db) {
	return db.prepare("select name from pragma_database_list").pluck.all();
}

describe("attach() when a statement fails after the ATTACH succeeded", () => {
	it("detaches and unlocks when the journal_mode pragma fails", async () => {
		const path = await file("delete");
		const db = await sqlite.open(":memory:", { journal: "delete" });
		refuse(db, 'PRAGMA "side".journal_mode = delete');
		await rejected(db.attach(path, "side"));
		expect(schemas(db)).toEqual(["main"]);
		expect(connection(db).routes.has("side")).toBe(false);
		expect(existsSync(`${path}.lock`)).toBe(false);
		// The same schema name and file attach cleanly afterwards.
		await db.attach(path, "side");
		expect(db.prepare("select x from side.t").pluck.get()).toBe(1);
		await db.detach("side");
		db.close();
	});

	it("detaches and unlocks when a locking-mode restore read fails after an exclusive ATTACH", async () => {
		const path = await file("wal");
		const db = await sqlite.open(":memory:");
		refuse(db, 'SELECT 1 FROM "main".sqlite_schema LIMIT 1');
		await rejected(db.attach(path, "side"));
		expect(schemas(db)).toEqual(["main"]);
		expect(connection(db).routes.has("side")).toBe(false);
		expect(existsSync(`${path}.lock`)).toBe(false);
		await db.attach(path, "side");
		expect(db.prepare("select x from side.t").pluck.get()).toBe(1);
		await db.detach("side");
		db.close();
	});

	it("detaches and unlocks when settling a WAL target fails", async () => {
		const path = await file("wal");
		const db = await sqlite.open(":memory:");
		refuse(db, 'PRAGMA "side".journal_mode');
		await rejected(db.attach(path, "side"));
		expect(schemas(db)).toEqual(["main"]);
		expect(connection(db).routes.has("side")).toBe(false);
		expect(existsSync(`${path}.lock`)).toBe(false);
		db.close();
	});

	it("leaves an earlier attachment under the same name alone when the second ATTACH fails", async () => {
		const first = await file("delete");
		const second = await file("delete");
		const db = await sqlite.open(":memory:", { journal: "delete" });
		await db.attach(first, "side");
		await rejected(db.attach(second, "side"));
		expect(schemas(db)).toEqual(["main", "side"]);
		expect(connection(db).routes.has("side")).toBe(true);
		expect(existsSync(`${first}.lock`)).toBe(true);
		expect(existsSync(`${second}.lock`)).toBe(false);
		await db.detach("side");
		expect(existsSync(`${first}.lock`)).toBe(false);
		db.close();
	});
});

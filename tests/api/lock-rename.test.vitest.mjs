/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/lock-rename.test.vitest.mjs
 *	@Date: 2026-12-09T17:16:39-08:00 (1796865399)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T17:26:49-08:00 (1796866009)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A database whose folder is renamed while it is open: the lock folder moves with it, so the handle
 * releases the folder it really holds and a second open of the new path shares the lock by file identity, not by path.
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { rejected, sqlite } from "./helpers.mjs";

const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A fresh scratch folder holding `<name>.part/`, removed after the test. */
function setup() {
	const root = mkdtempSync(join(tmpdir(), "sqlite-wasm-rename-"));
	made.push(root);
	mkdirSync(join(root, "cells.part"));
	return { before: join(root, "cells.part"), after: join(root, "cells") };
}

describe("lock after the folder is renamed under an open handle", () => {
	// Finding a moved folder to remove needs /proc/self/fd, so only Linux removes it on close (see the next test for the rest).
	it.skipIf(process.platform !== "linux")("removes the lock folder where it now is when the handle closes", async () => {
		const { before, after } = setup();
		const db = await sqlite.open(join(before, "cells.sqlite"), { lock: "beside", journal: "delete" });
		db.execute("create table t (x); insert into t values (1)");
		renameSync(before, after);
		expect(existsSync(join(after, "cells.sqlite.lock"))).toBe(true);
		expect(db.prepare("select x from t").pluck.get()).toBe(1);
		db.close();
		expect(existsSync(join(after, "cells.sqlite.lock"))).toBe(false);
		expect(existsSync(join(before, "cells.sqlite.lock"))).toBe(false);
	});

	it("lets a second open of the new path share the lock, and keeps it until the last handle closes", async () => {
		const { before, after } = setup();
		const writer = await sqlite.open(join(before, "cells.sqlite"), { lock: "beside", journal: "delete" });
		writer.execute("create table t (x); insert into t values (1)");
		renameSync(before, after);
		const reader = await sqlite.open(join(after, "cells.sqlite"), { readonly: true, journal: "delete" });
		expect(reader.info.lock).toBe("beside");
		expect(reader.prepare("select x from t").pluck.get()).toBe(1);
		writer.close();
		expect(existsSync(join(after, "cells.sqlite.lock"))).toBe(true);
		reader.close();
		expect(existsSync(join(after, "cells.sqlite.lock"))).toBe(false);
	});

	it("shares the lock with a synchronous open of the new path too", async () => {
		const { before, after } = setup();
		await sqlite.ready();
		const writer = await sqlite.open(join(before, "cells.sqlite"), { lock: "beside", journal: "delete" });
		writer.execute("create table t (x)");
		renameSync(before, after);
		const reader = sqlite.openSync(join(after, "cells.sqlite"), { readonly: true });
		reader.close();
		writer.close();
		expect(existsSync(join(after, "cells.sqlite.lock"))).toBe(false);
	});

	it("keeps the SQLite lock levels shared across the rename", async () => {
		const { before, after } = setup();
		const writer = await sqlite.open(join(before, "cells.sqlite"), { journal: "delete" });
		writer.execute("create table t (x)");
		renameSync(before, after);
		const other = await sqlite.open(join(after, "cells.sqlite"), { journal: "delete", timeout: 0 });
		writer.execute("begin immediate");
		let blocked;
		try {
			other.execute("begin immediate");
		} catch (caught) {
			blocked = caught;
		}
		expect(blocked?.number).toBeDefined();
		writer.execute("rollback");
		other.close();
		writer.close();
	});

	it("closes quietly when the lock folder was removed under the handle", async () => {
		const { before, after } = setup();
		const db = await sqlite.open(join(before, "cells.sqlite"), { lock: "beside", journal: "delete" });
		renameSync(before, after);
		rmSync(join(after, "cells.sqlite.lock"), { recursive: true });
		expect(() => db.close()).not.toThrow();
	});

	it("still refuses a second path to a lock that hasn't moved", async () => {
		const { before, after } = setup();
		const db = await sqlite.open(join(before, "cells.sqlite"), { lock: "beside", journal: "delete" });
		symlinkSync(before, after);
		const second = await rejected(sqlite.open(join(after, "cells.sqlite"), { timeout: 0, journal: "delete" }));
		expect(second.number).toBe(5);
		db.close();
	});

	it("leaves the moved folder behind where no descriptor can find it, and the next open takes it over as stale", async () => {
		const { before, after } = setup();
		const real = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "darwin" });
		try {
			const db = await sqlite.open(join(before, "cells.sqlite"), { lock: "beside", journal: "delete" });
			db.execute("create table t (x)");
			renameSync(before, after);
			db.close();
			expect(existsSync(join(after, "cells.sqlite.lock"))).toBe(true);
			const next = await sqlite.open(join(after, "cells.sqlite"), { lock: "beside", journal: "delete", timeout: 0 });
			expect(next.info.lock).toBe("beside");
			next.close();
			expect(existsSync(join(after, "cells.sqlite.lock"))).toBe(false);
		} finally {
			Object.defineProperty(process, "platform", real);
		}
	});
});

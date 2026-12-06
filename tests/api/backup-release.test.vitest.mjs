/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/backup-release.test.vitest.mjs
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
 * @fileoverview `backup()` resolves only after the target's files are released: a driver whose `release` hook finishes
 * late (the OPFS driver removes its empty `-wal` there) must not still be working when the call returns.
 */
import { afterEach, describe, expect, it } from "vitest";
import { MemoryDriver } from "../../src/vfs/memory.mts";
import { install } from "../../src/vfs/registry.mts";
import { memory, unique } from "./helpers.mjs";

const restore = [];
afterEach(() => {
	for (const undo of restore.splice(0)) undo();
});

describe("backup release", () => {
	it("does not resolve before the target's driver has finished releasing", async () => {
		const driver = new MemoryDriver();
		const events = [];
		driver.release = async () => {
			events.push("release started");
			await new Promise((resolve) => setTimeout(resolve, 50));
			events.push("release finished");
		};
		const previous = install("fs", async () => ({ create: () => driver }));
		restore.push(() => install("fs", previous));
		const db = await memory();
		db.execute("create table t (x); insert into t values (1)");
		await db.backup(unique("backup-release"), { storage: "fs" });
		expect(events).toEqual(["release started", "release finished"]);
		db.close();
	});
});

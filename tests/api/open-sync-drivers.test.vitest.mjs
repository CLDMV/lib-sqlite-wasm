/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/open-sync-drivers.test.vitest.mjs
 *	@Date: 2026-12-07T20:00:00-08:00 (1796702400)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-07T20:00:00-08:00 (1796702400)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The driver-side failures of `openSync()` and `ready()` that the real files driver never produces: a
 * driver that can only prepare asynchronously, one whose factory is asynchronous, a driver module that fails to load,
 * and `connectSync()` called before the runtime is loaded.
 */
import { afterEach, describe, expect, it } from "vitest";
import { connectSync } from "../../src/api/open.mts";
import { MemoryDriver } from "../../src/vfs/memory.mts";
import { install, loadSync, preload } from "../../src/vfs/registry.mts";
import { rejected, sqlite, thrown } from "./helpers.mjs";

const restore = [];
afterEach(() => {
	for (const undo of restore.splice(0)) undo();
});

/** Stands in a loader for the `kind` storage for one test. */
function stub(kind, loader) {
	const previous = install(kind, loader);
	restore.push(() => install(kind, previous));
}

// Runs first, before any test in this file has loaded the runtime.
describe("connectSync before the runtime is loaded", () => {
	it("throws the ready() error", () => {
		expect(thrown(() => connectSync("x.db", { storage: "fs" })).message).toMatch(/needs the runtime loaded first/);
	});
});

describe("openSync with a driver that can't open synchronously", () => {
	it("refuses a driver that only has an asynchronous prepare()", async () => {
		await sqlite.ready();
		const driver = Object.assign(new MemoryDriver(), { prepare: async (path) => path });
		stub("fs", async () => ({ create: () => driver }));
		await preload("fs");
		const error = thrown(() => sqlite.openSync("async-prepare.db"));
		expect(error).toBeInstanceOf(sqlite.error);
		expect(error.message).toMatch(/can't be opened with openSync\(\)/);
	});

	it("uses the path as it is when the driver has no prepare() at all", async () => {
		await sqlite.ready();
		stub("fs", async () => ({ create: () => new MemoryDriver() }));
		await preload("fs");
		const db = sqlite.openSync("no-prepare.db");
		expect(db.info.open).toBe(true);
		db.close();
	});

	it("refuses a driver module whose factory is asynchronous", async () => {
		stub("fs", async () => ({ create: async () => new MemoryDriver() }));
		await preload("fs");
		expect(thrown(() => loadSync("fs", {})).message).toMatch(/opens asynchronously/);
	});
});

describe("preload", () => {
	it("reports a driver module that fails to load", async () => {
		stub("opfs", async () => {
			throw new Error("no such module");
		});
		const error = await rejected(preload("opfs"));
		expect(error).toBeInstanceOf(sqlite.error);
		expect(error.message).toMatch(/storage "opfs" is not available here: no such module/);
	});

	it("passes on an error the loader already raised as an sqlite error", async () => {
		const raised = new sqlite.error("already reported", 14);
		stub("opfs", async () => {
			throw raised;
		});
		expect(await rejected(preload("opfs"))).toBe(raised);
	});
});

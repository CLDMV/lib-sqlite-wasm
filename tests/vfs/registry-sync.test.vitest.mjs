/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/registry-sync.test.vitest.mjs
 *	@Date: 2026-11-25T01:50:53-08:00 (1795600253)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:18-08:00 (1795642218)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview `loadSync()` before its driver module has been loaded. This is its own file so no earlier test has loaded
 * the module into the registry's cache.
 */
import { describe, expect, it } from "vitest";
import { error } from "../../src/api/error.mts";
import { loadSync } from "../../src/vfs/registry.mts";

describe("loadSync with a driver module that isn't loaded", () => {
	it("tells the caller to await ready() first", () => {
		const options = { path: "x.db", readonly: false, create: true, timeout: 0 };
		let caught;
		try {
			loadSync("opfs", options);
		} catch (thrown) {
			caught = thrown;
		}
		expect(caught).toBeInstanceOf(error);
		expect(caught).toMatchObject({ code: "SQLITE_CANTOPEN", message: 'storage "opfs" is not loaded yet: await sqlite.ready() first' });
	});
});

/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-displaced.test.vitest.mjs
 *	@Date: 2026-12-09T17:40:10-08:00 (1796866810)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T17:58:09-08:00 (1796867889)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A claim that was displaced from its database name (a new database now sits at the path a renamed one used
 * to have) gives back only what it made: a discarding release must not delete the new database's empty file.
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, scratch } from "./fs-helpers.mjs";
import { create } from "../../src/vfs/fs.mts";

const READWRITE_CREATE_MAIN = 0x2 | 0x4 | 0x100;

afterEach(cleanup);

describe("release with discard after the name was taken over", () => {
	it("leaves the new database's empty file alone", async () => {
		const dir = scratch();
		const before = join(dir, "a.part");
		mkdirSync(before);
		const path = join(before, "db");
		const driver = create({ timeout: 0 });
		const old = {};
		await driver.prepare(path, old);
		expect(driver.open(path, 4_000_001, READWRITE_CREATE_MAIN)).toBe(0);
		driver.close(4_000_001);
		renameSync(before, join(dir, "a"));
		mkdirSync(before);
		writeFileSync(path, "");
		const fresh = {};
		await driver.prepare(path, fresh);
		driver.release(path, true, old);
		expect(existsSync(path)).toBe(true);
		driver.release(path, false, fresh);
	});
});

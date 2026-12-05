/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/opfs-companion.test.vitest.mjs
 *	@Date: 2026-12-05T11:14:36-08:00 (1796498076)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-05T11:16:59-08:00 (1796498219)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A companion file (journal or WAL) that can't be opened as a file is reported as it is, and the
 * handles opened so far are released.
 */
import { describe, expect, it } from "vitest";
import { create } from "../../src/vfs/opfs.mts";
import { fakedirectory, fakelocks } from "../fakes/opfs.mjs";

describe("opfs driver: companion lookups", () => {
	it("rethrows a lookup error on a companion file (a folder where the journal should be)", async () => {
		const root = new fakedirectory();
		const locks = fakelocks();
		const driver = create({ root, locks });
		await root.getDirectoryHandle("app.db-journal", { create: true });
		await expect(driver.prepare("app.db")).rejects.toMatchObject({ name: "TypeMismatchError" });
		expect(locks.held.size).toBe(0);
	});
});

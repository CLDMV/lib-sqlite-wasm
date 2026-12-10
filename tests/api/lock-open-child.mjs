/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/lock-open-child.mjs
 *	@Date: 2026-12-09T17:40:10-08:00 (1796866810)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T17:58:05-08:00 (1796867885)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Child process for the moved-database lock tests: opens a database with a given lock and no waiting, prints
 * "open" or "busy <code>", and closes after a delay.
 *
 *   node lock-open-child.mjs <db> <lock> [ms]
 */
import sqlite from "../../src/index.mts";

const [path, lock, after] = process.argv.slice(2);

try {
	const db = await sqlite.open(path, { lock, journal: "delete", timeout: 0 });
	console.log("open");
	setTimeout(
		() => {
			db.close();
			process.exit(0);
		},
		Number(after ?? 0)
	);
} catch (thrown) {
	console.log(`busy ${thrown.number}`);
	process.exit(0);
}

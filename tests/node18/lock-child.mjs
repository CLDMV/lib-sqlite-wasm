/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/node18/lock-child.mjs
 *	@Date: 2026-12-04T23:37:25-08:00 (1796456245)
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
 * @fileoverview Child process of the Node 18 smoke test: tries to open the database in `argv[2]` without waiting and
 * prints what happened as one JSON line. Run it under the same Node as the smoke test.
 */
import sqlite from "../../dist/index.mjs";

try {
	await sqlite.open(process.argv[2], { timeout: 0 });
	console.log(JSON.stringify({ opened: true }));
} catch (thrown) {
	console.log(JSON.stringify({ code: thrown.code, message: thrown.message }));
}
process.exit(0);

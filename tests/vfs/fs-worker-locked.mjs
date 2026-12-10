/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-worker-locked.mjs
 *	@Date: 2026-12-09T18:06:29-08:00 (1796868389)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T18:06:36-08:00 (1796868396)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Worker thread for the moved-database lock tests: prepares a database with a given lock kind on its own
 * copy of the fs driver (its own instance id and lock table, this process's pid), opens it, reports "open", and closes on
 * a "close" message.
 */
import { parentPort, workerData } from "node:worker_threads";
import { provide } from "../../src/core/platform.mts";
import { capabilities } from "../../src/node.mts";
import { create } from "../../src/vfs/fs.mts";

provide(capabilities);

const READWRITE_CREATE_MAIN = 0x2 | 0x4 | 0x100;
const driver = create({ timeout: 0 });
const name = await driver.prepare(workerData.path, { lock: workerData.lock });
const result = driver.open(name, 1, READWRITE_CREATE_MAIN);
parentPort.postMessage({ open: result });
parentPort.on("message", (message) => {
	if (message === "close") {
		driver.close(1);
		driver.release(name);
		parentPort.postMessage({ closed: true });
	}
});

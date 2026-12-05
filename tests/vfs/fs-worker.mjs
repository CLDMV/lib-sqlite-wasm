/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-worker.mjs
 *	@Date: 2026-12-04T22:25:40-08:00 (1796451940)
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
 * @fileoverview Worker thread for the owner-lock tests: opens a database on its own copy of the fs driver (so it has
 * its own instance id and lock table but shares this process's pid), reports "open", and closes on a "close" message.
 */
import { parentPort, workerData } from "node:worker_threads";
import { provide } from "../../src/core/platform.mts";
import { capabilities } from "../../src/node.mts";
import { create } from "../../src/vfs/fs.mts";

provide(capabilities);

const READWRITE_CREATE_MAIN = 0x2 | 0x4 | 0x100;
const driver = create({ timeout: 0 });
const result = driver.open(workerData.path, 1, READWRITE_CREATE_MAIN);
parentPort.postMessage({ open: result });
parentPort.on("message", (message) => {
	if (message === "close") {
		driver.close(1);
		parentPort.postMessage({ closed: true });
	}
});

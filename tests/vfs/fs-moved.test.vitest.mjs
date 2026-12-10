/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-moved.test.vitest.mjs
 *	@Date: 2026-12-09T18:06:29-08:00 (1796868389)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T18:46:28-08:00 (1796870788)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A database with a "temp" or custom-folder lock, renamed while another thread of the process holds it, is
 * still refused to a second owner: the lock named after the file's identity moved with it.
 */
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, scratch } from "./fs-helpers.mjs";
import { create } from "../../src/vfs/fs.mts";

const READWRITE_CREATE_MAIN = 0x2 | 0x4 | 0x100;
const [OK, BUSY] = [0, 5];
const WORKER = new URL("./fs-worker-locked.mjs", import.meta.url);

afterEach(cleanup);

/** Waits for the next message from a worker. */
const message = (worker) => new Promise((resolve, reject) => (worker.once("message", resolve), worker.once("error", reject)));

describe.each(["temp", "custom"])("lock folder kind: %s", (kind) => {
	it("is busy at the new path while another thread holds the moved database, and free once it lets go", async () => {
		const dir = scratch();
		const lock = kind === "temp" ? "temp" : join(dir, "locks");
		const before = join(dir, "cells.part");
		mkdirSync(before);
		const worker = new Worker(WORKER, { workerData: { path: join(before, "db"), lock } });
		try {
			expect(await message(worker)).toEqual({ open: OK });
			renameSync(before, join(dir, "cells"));
			const path = join(dir, "cells", "db");
			const driver = create({ timeout: 0 });
			// The file exists, so the lock named after it is taken (and refused) while preparing.
			await expect(driver.prepare(path, { lock })).rejects.toMatchObject({ number: BUSY });
			worker.postMessage("close");
			expect(await message(worker)).toEqual({ closed: true });
			const again = await driver.prepare(path, { lock });
			expect(driver.open(again, 5_000_002, READWRITE_CREATE_MAIN)).toBe(OK);
			driver.close(5_000_002);
			driver.release(again);
		} finally {
			await worker.terminate();
		}
	});
});

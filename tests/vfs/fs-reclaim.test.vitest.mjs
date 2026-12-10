/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-reclaim.test.vitest.mjs
 *	@Date: 2026-12-09T19:37:10-08:00 (1796873830)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T19:37:19-08:00 (1796873839)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview reclaim() re-checks the owner after claiming the reap lock: when another process took the lock over in
 * between, the folder is left alone. A node:fs stub makes the second read of owner.json return a different record.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, scratch } from "./fs-helpers.mjs";

let swap;
vi.mock("node:fs", async (original) => {
	const real = await original();
	let reads = 0;
	return {
		...real,
		readFileSync: (path, ...rest) => {
			if (swap && String(path) === swap.file && ++reads === 2) return swap.second;
			return real.readFileSync(path, ...rest);
		}
	};
});

const { reclaim } = await import("../../src/vfs/fs.mts");
afterEach(cleanup);

describe("reclaim when the owner changes between the read and the claim", () => {
	it("leaves a folder whose owner changed between the read and the reap claim", () => {
		const dir = scratch();
		const lock = join(dir, "inode-" + "c".repeat(64));
		mkdirSync(lock, { recursive: true });
		const dead = { pid: 999999, hostname: hostname(), started: "2026-01-01T00:00:00.000Z" };
		writeFileSync(join(lock, "owner.json"), JSON.stringify(dead));
		swap = { file: join(lock, "owner.json"), second: JSON.stringify({ ...dead, started: "2026-01-02T00:00:00.000Z" }) };
		reclaim(lock);
		swap = undefined;
		expect(existsSync(lock)).toBe(true);
		expect(existsSync(join(lock, "reap"))).toBe(false);
	});
});

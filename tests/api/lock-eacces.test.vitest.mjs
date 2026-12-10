/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/lock-eacces.test.vitest.mjs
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
 * @fileoverview A database whose folder can no longer be searched: reopening it falls back to a temp lock, and the
 * attempt that then fails gives that lock back instead of keeping it (and its descriptor) until the process exits.
 */
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { hashed } from "../../src/vfs/fs.mts";
import { rejected, sqlite } from "./helpers.mjs";

const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) {
		chmodSync(directory, 0o755);
		rmSync(directory, { recursive: true, force: true });
	}
});

describe("a reopen in a folder that can't be searched", () => {
	it.skipIf(process.getuid?.() === 0)("fails without leaving its temp lock behind", async () => {
		const dir = mkdtempSync(join(tmpdir(), "sqlite-wasm-eacces-"));
		made.push(dir);
		const path = join(dir, "c.sqlite");
		const first = await sqlite.open(path, { journal: "delete" });
		first.execute("create table t (x)");
		const temp = join(tmpdir(), `cldmv-sqlite-locks-${process.getuid()}`);
		chmodSync(dir, 0o600);
		try {
			await rejected(sqlite.open(path, { journal: "delete", timeout: 0 }));
			expect(existsSync(hashed(temp, path))).toBe(false);
		} finally {
			chmodSync(dir, 0o755);
		}
		first.close();
		expect(existsSync(`${path}.lock`)).toBe(false);
	});
});

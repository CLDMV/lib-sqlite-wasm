/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/lock-record-id.test.vitest.mjs
 *	@Date: 2026-12-09T18:06:29-08:00 (1796868389)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T18:06:33-08:00 (1796868393)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Two locks taken in the same millisecond are still told apart: closing the handle of a renamed database
 * must not remove the lock of a new database opened at its old path, even when both owner records carry the same time.
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sqlite } from "./helpers.mjs";

const made = [];
afterEach(() => {
	vi.useRealTimers();
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe("owner records written in the same millisecond", () => {
	it("don't stand in for each other", async () => {
		const root = mkdtempSync(join(tmpdir(), "sqlite-wasm-record-"));
		made.push(root);
		const before = join(root, "cells.part");
		mkdirSync(before);
		vi.useFakeTimers({ toFake: ["Date"] });
		const moved = await sqlite.open(join(before, "cells.sqlite"), { lock: "beside", journal: "delete" });
		renameSync(before, join(root, "cells"));
		mkdirSync(before);
		const fresh = await sqlite.open(join(before, "cells.sqlite"), { lock: "beside", journal: "delete" });
		moved.close();
		expect(existsSync(join(before, "cells.sqlite.lock"))).toBe(true);
		fresh.close();
		expect(existsSync(join(before, "cells.sqlite.lock"))).toBe(false);
	});
});

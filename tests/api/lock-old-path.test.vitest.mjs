/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/lock-old-path.test.vitest.mjs
 *	@Date: 2026-12-09T17:28:47-08:00 (1796866127)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T17:30:05-08:00 (1796866205)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A new database opened at the path a renamed (and still open) database used to have takes its own lock
 * instead of inheriting the old one's, and each close gives back its own.
 */
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sqlite } from "./helpers.mjs";

const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A fresh scratch folder with `cells.part/`; `after` is where it gets renamed to. */
function setup() {
	const root = mkdtempSync(join(tmpdir(), "sqlite-wasm-oldpath-"));
	made.push(root);
	mkdirSync(join(root, "cells.part"));
	return { before: join(root, "cells.part"), after: join(root, "cells") };
}

const OPTIONS = { lock: "beside", journal: "delete" };

describe("a new database at a renamed folder's old path", () => {
	it("takes its own lock folder there", async () => {
		const { before, after } = setup();
		const moved = await sqlite.open(join(before, "cells.sqlite"), OPTIONS);
		moved.execute("create table t (x)");
		renameSync(before, after);
		mkdirSync(before);
		const fresh = await sqlite.open(join(before, "cells.sqlite"), OPTIONS);
		fresh.execute("create table u (y)");
		expect(existsSync(join(before, "cells.sqlite.lock"))).toBe(true);
		expect(existsSync(join(after, "cells.sqlite.lock"))).toBe(true);
		fresh.close();
		expect(existsSync(join(before, "cells.sqlite.lock"))).toBe(false);
		expect(existsSync(join(after, "cells.sqlite.lock"))).toBe(true);
		moved.close();
	});

	it("keeps each lock until its own handle closes, whichever closes first", async () => {
		const { before, after } = setup();
		const moved = await sqlite.open(join(before, "cells.sqlite"), OPTIONS);
		renameSync(before, after);
		mkdirSync(before);
		const fresh = await sqlite.open(join(before, "cells.sqlite"), OPTIONS);
		moved.close();
		expect(existsSync(join(before, "cells.sqlite.lock"))).toBe(true);
		fresh.close();
		expect(existsSync(join(before, "cells.sqlite.lock"))).toBe(false);
	});

	it("doesn't count a file that was replaced at the same path as the one still open", async () => {
		const { before } = setup();
		const path = join(before, "cells.sqlite");
		const first = await sqlite.open(path, OPTIONS);
		first.execute("create table t (x)");
		renameSync(path, join(before, "old.sqlite"));
		const second = await sqlite.open(path, OPTIONS);
		second.execute("create table u (y)");
		first.close();
		expect(existsSync(`${path}.lock`)).toBe(true);
		second.close();
		expect(existsSync(`${path}.lock`)).toBe(false);
	});
});

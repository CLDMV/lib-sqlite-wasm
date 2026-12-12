/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/lock-moved.test.vitest.mjs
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
 * @fileoverview A database with a "temp" or custom-folder lock whose folder is renamed while it is open: the lock is
 * found again by the file's identity, so another handle shares it and another process is refused.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { sqlite } from "./helpers.mjs";

const CHILD = fileURLToPath(new URL("./lock-open-child.mjs", import.meta.url));

const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

/** A scratch folder with `cells.part/`, `after` to rename it to and a folder for custom locks. */
function setup() {
	const root = mkdtempSync(join(tmpdir(), "sqlite-wasm-moved-"));
	made.push(root);
	mkdirSync(join(root, "cells.part"));
	return { before: join(root, "cells.part"), after: join(root, "cells"), locks: join(root, "locks") };
}

/** What another process makes of opening `path`: "open" or "busy <code>". */
function elsewhere(path, lock) {
	const run = spawnSync(process.execPath, [CHILD, path, lock], { encoding: "utf8" });
	return run.stdout.trim();
}

describe.each(["temp", "custom"])("lock folder kind: %s", (kind) => {
	it("refuses another process at the new path while the moved database is open", async () => {
		const { before, after, locks } = setup();
		const lock = kind === "temp" ? "temp" : locks;
		const db = await sqlite.open(join(before, "cells.sqlite"), { lock, journal: "delete" });
		db.execute("create table t (x)");
		renameSync(before, after);
		expect(elsewhere(join(after, "cells.sqlite"), lock)).toBe("busy 5");
		db.close();
		expect(elsewhere(join(after, "cells.sqlite"), lock)).toBe("open");
	});

	it("lets this process open the new path too, and keeps the lock until the last handle closes", async () => {
		const { before, after, locks } = setup();
		const lock = kind === "temp" ? "temp" : locks;
		const first = await sqlite.open(join(before, "cells.sqlite"), { lock, journal: "delete" });
		first.execute("create table t (x); insert into t values (1)");
		renameSync(before, after);
		const second = await sqlite.open(join(after, "cells.sqlite"), { lock, journal: "delete", readonly: true });
		expect(second.prepare("select x from t").pluck.get()).toBe(1);
		first.close();
		expect(elsewhere(join(after, "cells.sqlite"), lock)).toBe("busy 5");
		second.close();
		expect(elsewhere(join(after, "cells.sqlite"), lock)).toBe("open");
	});
});

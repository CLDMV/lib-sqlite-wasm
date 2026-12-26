/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-dangling.test.vitest.mjs
 *	@Date: 2026-12-23T20:30:00-08:00 (1798086600)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T20:30:00-08:00 (1798086600)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview Opening a symbolic link that points at a missing file fails with SQLITE_CANTOPEN instead of looping forever
 * (#112): creating it says "exists" (the link does) and opening it says "missing" (the target is).
 *
 * The rows that would hang run in a child process with a deadline.
 */
import { spawnSync } from "node:child_process";
import { existsSync, openSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import sqlite from "../../src/index.mts";
import { create } from "../../src/vfs/fs.mts";
import { cleanup, scratch } from "./fs-helpers.mjs";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal();
	return { ...actual, openSync: vi.fn(actual.openSync) };
});

const actual = await vi.importActual("node:fs");
const INDEX = new URL("../../src/index.mts", import.meta.url).href;
const DRIVER = new URL("../../src/vfs/fs.mts", import.meta.url).href;
const CANTOPEN = 14;
const MAIN_DB = 0x2 | 0x4 | 0x100;
const JOURNAL = 0x2 | 0x4 | 0x800;

let folder;
beforeEach(() => {
	folder = scratch();
});
afterEach(() => {
	vi.mocked(openSync).mockReset().mockImplementation(actual.openSync);
	cleanup();
});

/** Runs `script` in a child stopped after 10 seconds; returns the JSON it printed, or says that it timed out. */
function child(script) {
	const done = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
	if (done.error?.code === "ETIMEDOUT") return { timedOut: true };
	return done.stdout.trim() ? JSON.parse(done.stdout.trim()) : { stderr: done.stderr };
}

/** What `sqlite.open()` (or `openSync()`) of `path` does in a child. */
const opening = (path, call = "open") =>
	child(`import sqlite from ${JSON.stringify(INDEX)};
try {
	await sqlite.ready();
	const db = await sqlite.${call}(${JSON.stringify(path)});
	db.close();
	console.log(JSON.stringify({ opened: true }));
} catch (error) {
	console.log(JSON.stringify({ code: error.code, number: error.number, message: error.message }));
}`);

const refused = { code: "SQLITE_CANTOPEN", number: CANTOPEN, message: expect.stringMatching(/unable to open database file/) };

describe("a symbolic link to a missing file, opened read-write", () => {
	/** Each case makes its links in `folder` and returns the one to open. */
	const cases = {
		"an absolute link": () => {
			symlinkSync(join(folder, "missing.db"), join(folder, "link.db"));
			return join(folder, "link.db");
		},
		"a relative link": () => {
			symlinkSync("missing.db", join(folder, "link.db"));
			return join(folder, "link.db");
		},
		"a link to a link": () => {
			symlinkSync("missing.db", join(folder, "inner.db"));
			symlinkSync("inner.db", join(folder, "link.db"));
			return join(folder, "link.db");
		},
		"a link into a missing folder": () => {
			symlinkSync(join(folder, "nowhere", "missing.db"), join(folder, "link.db"));
			return join(folder, "link.db");
		}
	};

	for (const [name, make] of Object.entries(cases)) {
		for (const call of ["open", "openSync"]) {
			it(`${name} fails with SQLITE_CANTOPEN through ${call}(), leaving no file and no lock`, () => {
				const link = make();
				expect(opening(link, call)).toEqual(refused);
				expect(existsSync(join(folder, "missing.db"))).toBe(false);
				expect(existsSync(`${link}.lock`)).toBe(false);
			}, 20_000);
		}
	}

	it("a journal that is such a link is refused by the driver too", () => {
		const path = join(folder, "a.db-journal");
		symlinkSync(join(folder, "missing"), path);
		// Refused either way: with SQLITE_CANTOPEN, or by a throw (ELOOP) from a driver that never follows a journal link.
		const script = `import { create } from ${JSON.stringify(DRIVER)};
try {
	console.log(JSON.stringify({ refused: create().open(${JSON.stringify(path)}, 1, ${JOURNAL}) === ${CANTOPEN} }));
} catch (error) {
	console.log(JSON.stringify({ refused: error.code === "ELOOP" }));
}`;
		expect(child(script)).toEqual({ refused: true });
		expect(existsSync(join(folder, "missing"))).toBe(false);
	}, 20_000);
});

describe("the driver itself, in this process", () => {
	it("refuses a main database that is a link to a missing file", () => {
		const link = join(folder, "link.db");
		symlinkSync(join(folder, "missing.db"), link);
		let calls = 0;
		vi.mocked(openSync).mockImplementation((target, flags, mode) => {
			// Stops an unbounded loop, so that the row fails instead of hanging.
			if (target === link && ++calls > 10_000) throw new Error("still trying");
			return actual.openSync(target, flags, mode);
		});
		expect(create().open(link, 1, MAIN_DB)).toBe(CANTOPEN);
		expect(calls).toBe(2);
		expect(existsSync(join(folder, "missing.db"))).toBe(false);
	});
});

describe("a file that others create and delete in turn", () => {
	it("is given up on after a bounded number of tries", () => {
		const path = join(folder, "a.db-journal");
		let calls = 0;
		vi.mocked(openSync).mockImplementation((target, flags, mode) => {
			if (target !== path) return actual.openSync(target, flags, mode);
			// Stops an unbounded loop, so that the row fails instead of hanging.
			if (++calls > 10_000) throw new Error("still trying");
			const code = flags & actual.constants.O_EXCL ? "EEXIST" : "ENOENT";
			throw Object.assign(new Error(code), { code });
		});
		expect(create().open(path, 1, JOURNAL)).toBe(CANTOPEN);
		expect(calls).toBeLessThanOrEqual(200);
	});
});

describe("what opens as before", () => {
	it("makes a new file", async () => {
		const path = join(folder, "new.db");
		(await sqlite.open(path)).close();
		expect(existsSync(path)).toBe(true);
	});

	it("opens a link to an existing database, read-write and read-only", async () => {
		const path = join(folder, "real.db");
		const made = await sqlite.open(path, { journal: "delete" });
		made.execute("CREATE TABLE t (x); INSERT INTO t VALUES (1)");
		made.close();
		symlinkSync(path, join(folder, "link.db"));
		for (const readonly of [false, true]) {
			const db = await sqlite.open(join(folder, "link.db"), { journal: "delete", readonly });
			expect(db.prepare("select count(*) from t").pluck.get()).toBe(1);
			db.close();
		}
	});

	it("refuses a read-only open of a link to a missing file, as before", async () => {
		symlinkSync(join(folder, "missing.db"), join(folder, "link.db"));
		await expect(sqlite.open(join(folder, "link.db"), { readonly: true })).rejects.toMatchObject({ number: CANTOPEN });
	});
});

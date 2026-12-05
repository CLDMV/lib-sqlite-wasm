/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-full.test.vitest.mjs
 *	@Date: 2026-12-03T00:00:00-08:00 (1796284800)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-03T00:00:00-08:00 (1796284800)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview A write the disk refused because it is full is not an I/O error: SQLite's unix VFS maps a write
 * failing with ENOSPC to SQLITE_FULL (os_unix.c, unixWrite) and leaves every other errno as SQLITE_IOERR_WRITE.
 * The spies wrap the real functions, so everything not failing still works.
 */
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal();
	return { ...actual, fsyncSync: vi.fn(actual.fsyncSync), writeSync: vi.fn(actual.writeSync) };
});

import { fsyncSync, writeSync } from "node:fs";
import { create } from "../../src/vfs/fs.mts";
import { cleanup, open, scratch } from "./fs-helpers.mjs";

const READWRITE = 0x2;
const CREATE = 0x4;
const MAIN_DB = 0x100;
const [OK, FULL] = [0, 13];

const real = await vi.importActual("node:fs");

let nextId = 5_000_000;
const id = () => nextId++;

/** An errno failure like node:fs throws. */
const refused = (code, message) => Object.assign(new Error(message), { code });

afterEach(() => {
	vi.mocked(fsyncSync).mockReset().mockImplementation(real.fsyncSync);
	vi.mocked(writeSync).mockReset().mockImplementation(real.writeSync);
	cleanup();
});

/** The database whose writes fail once the journal is synced (then every write is a database page). */
async function fullDiskDb() {
	const db = await open(join(scratch(), "full.db"), { journal: "delete" });
	db.exec("create table t (x)");
	// After the journal's first sync the only writes left in the commit are the database's pages.
	vi.mocked(fsyncSync).mockImplementation(() => {
		vi.mocked(fsyncSync).mockImplementation(real.fsyncSync);
		vi.mocked(writeSync).mockImplementation((fd, data, offset, length, position) => {
			if (length >= 4096) throw refused("ENOSPC", "ENOSPC: no space left on device, write");
			return real.writeSync(fd, data, offset, length, position);
		});
	});
	return db;
}

describe("fs driver: a full disk", () => {
	it("maps a write refused with ENOSPC to SQLITE_FULL", () => {
		const driver = create();
		const file = id();
		expect(driver.open(join(scratch(), "full.db"), file, READWRITE | CREATE | MAIN_DB)).toBe(OK);
		vi.mocked(writeSync).mockImplementation(() => {
			throw refused("ENOSPC", "ENOSPC: no space left on device, write");
		});
		expect(driver.write(file, new Uint8Array(4096), 0)).toBe(FULL);
	});

	it("leaves every other errno alone (the unix VFS maps only ENOSPC to FULL)", () => {
		const driver = create();
		const file = id();
		expect(driver.open(join(scratch(), "limited.db"), file, READWRITE | CREATE | MAIN_DB)).toBe(OK);
		vi.mocked(writeSync).mockImplementation(() => {
			throw refused("EFBIG", "EFBIG: file too large, write");
		});
		expect(() => driver.write(file, new Uint8Array(4096), 0)).toThrow(/EFBIG/);
	});

	it("fails a commit on a full disk with SQLITE_FULL, and the connection still closes", async () => {
		const db = await fullDiskDb(true);
		let failure;
		try {
			db.exec("insert into t values ('payload')");
			expect.unreachable("the commit went through on a full disk");
		} catch (thrown) {
			failure = thrown;
		}
		expect(failure).toMatchObject({ errcode: FULL, message: "database or disk is full" });
		expect(() => db.close()).not.toThrow();
	});
});

/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-sync.test.vitest.mjs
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
 * @fileoverview The fs driver follows SQLite's sync requests for directory syncing: a newly created journal's
 * directory entry becomes durable with the journal's first sync (the one-time DIRSYNC of SQLite's unix VFS,
 * os_unix.c), a deletion's directory is synced only when SQLite asks for it (pager.c passes that at
 * `synchronous=EXTRA`), and nothing syncs a directory on its own — at `synchronous=OFF` no fsync of any kind is
 * made. The spies wrap the real functions, so every call still does its job.
 */
import { join } from "node:path";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		fsyncSync: vi.fn(actual.fsyncSync),
		openSync: vi.fn((...args) => actual.openSync(...args))
	};
});

import { fsyncSync, openSync } from "node:fs";
import { create } from "../../src/vfs/fs.mts";
import { cleanup, open } from "./fs-helpers.mjs";

const CREATE = 0x4;
const READWRITE = 0x2;
const MAIN_JOURNAL = 0x800;

/** The directory opens: `syncDirectory` is the only caller that passes a string flags argument. */
function directoryOpens() {
	return openSync.mock.calls.filter((call) => typeof call[1] === "string");
}

/** The fsync calls made with a directory's file descriptor: the fd one of those opens returned. */
function directorySyncs() {
	const fds = openSync.mock.calls
		.flatMap((call, at) => (typeof call[1] === "string" ? [openSync.mock.results[at].value] : []))
		.filter((fd) => typeof fd === "number");
	return fsyncSync.mock.calls.filter((call) => fds.includes(call[0]));
}

let directory;

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-sync-"));
});

afterEach(() => {
	cleanup();
	rmSync(directory, { recursive: true, force: true });
	vi.mocked(fsyncSync).mockClear();
	vi.mocked(openSync).mockClear();
});

describe("fs driver: directory syncing", () => {
	it("makes no fsync of any kind when SQLite never asks for a sync", async () => {
		const db = await open(join(directory, "off.db"), { journal: "delete" });
		db.exec("PRAGMA synchronous = OFF");
		// An autocommit insert creates the journal, commits and deletes it.
		db.exec("create table t (x)");
		fsyncSync.mockClear();
		openSync.mockClear();
		db.exec("insert into t values (1)");
		// No file syncs (the pager never syncs at OFF) and no directory opens to fsync.
		expect(fsyncSync).not.toHaveBeenCalled();
		expect(directoryOpens()).toEqual([]);
		db.close();
	});

	it("syncs a created journal's directory once, with the journal's first sync", async () => {
		const db = await open(join(directory, "full.db"), { journal: "delete" });
		db.exec("create table t (x)");
		fsyncSync.mockClear();
		openSync.mockClear();
		db.exec("insert into t values (1)");
		// The journal is synced before the database is; the directory once, with the journal's first sync.
		expect(fsyncSync.mock.calls.length).toBeGreaterThanOrEqual(2);
		expect(directoryOpens().length).toBe(1);
		expect(directorySyncs().length).toBe(1);
		db.close();
	});

	it("syncs the directory on a delete only when SQLite asks for it", () => {
		const driver = create();
		const path = join(directory, "journal");
		expect(driver.open(path, 1, READWRITE | CREATE | MAIN_JOURNAL)).toBe(0);
		// A created journal waits for its first sync; creating it syncs nothing.
		expect(directoryOpens().length).toBe(0);
		expect(driver.close(1)).toBe(0);
		openSync.mockClear();
		fsyncSync.mockClear();
		expect(driver.open(path, 2, READWRITE | CREATE | MAIN_JOURNAL)).toBe(0);
		expect(driver.close(2)).toBe(0);
		expect(driver.delete(path, false)).toBe(0);
		expect(directoryOpens().length).toBe(0);
		expect(driver.delete(path, false)).not.toBe(0);
		expect(driver.open(path, 3, READWRITE | CREATE | MAIN_JOURNAL)).toBe(0);
		expect(driver.close(3)).toBe(0);
		expect(driver.delete(path, true)).toBe(0);
		expect(directoryOpens().length).toBe(1);
		expect(directorySyncs().length).toBe(1);
	});
});

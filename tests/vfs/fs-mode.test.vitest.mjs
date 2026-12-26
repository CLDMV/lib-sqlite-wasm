/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/fs-mode.test.vitest.mjs
 *	@Date: 2026-12-23T06:18:55-08:00 (1798035535)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T06:18:55-08:00 (1798035535)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The files SQLite keeps beside a database (journal, WAL, super-journal) follow the database's mode, never
 * wider than 0644, and are never opened through a link; an owner lock whose record can't be read counts as in use.
 *
 * The rows marked "same as 0.6.0" pass without the fix too: they pin behaviour that must stay.
 */
import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	chownSync,
	existsSync,
	lstatSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	statSync,
	symlinkSync,
	writeFileSync
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	SQLITE_OPEN_CREATE,
	SQLITE_OPEN_MAIN_DB,
	SQLITE_OPEN_MAIN_JOURNAL,
	SQLITE_OPEN_READWRITE,
	SQLITE_OPEN_SUPER_JOURNAL,
	SQLITE_OPEN_WAL
} from "../../src/core/constants.mts";
import sqlite from "../../src/index.mts";
import { create, hashed, identityFolder, temporaryLocks } from "../../src/vfs/fs.mts";
import { cleanup, open, plantLock, scratch } from "./fs-helpers.mjs";

vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal();
	return {
		...actual,
		fchmodSync: vi.fn(actual.fchmodSync),
		readFileSync: vi.fn(actual.readFileSync),
		unlinkSync: vi.fn(actual.unlinkSync)
	};
});

const { fchmodSync, readFileSync: readFile, unlinkSync } = await import("node:fs");
const actual = await vi.importActual("node:fs");

const CHILD = fileURLToPath(new URL("./fs-mode-child.mjs", import.meta.url));
const DRIVER = new URL("../../src/vfs/fs.mts", import.meta.url).href;
const BASE = SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE;
const MAIN_DB = BASE | SQLITE_OPEN_MAIN_DB;
const JOURNAL = BASE | SQLITE_OPEN_MAIN_JOURNAL;
const WAL = BASE | SQLITE_OPEN_WAL;
const SUPER_JOURNAL = BASE | SQLITE_OPEN_SUPER_JOURNAL;
const OK = 0;
const BUSY = 5;
/** The whole file is about permission bits, links and user ids, which Windows doesn't have in this form: it skips there. */
const windows = process.platform === "win32";
const CANTOPEN = 14;

let nextId = 5_000_000;
let folder;
let umask;

/** Sets the process umask for one row; a thread that can't (a worker) skips the row. */
function masked(context, mask) {
	try {
		umask = process.umask(mask);
	} catch {
		context.skip();
	}
}

beforeEach(() => {
	folder = scratch();
	umask = undefined;
});

afterEach(() => {
	if (umask !== undefined) process.umask(umask);
	vi.restoreAllMocks();
	vi.mocked(fchmodSync).mockReset().mockImplementation(actual.fchmodSync);
	vi.mocked(readFile).mockReset().mockImplementation(actual.readFileSync);
	vi.mocked(unlinkSync).mockReset().mockImplementation(actual.unlinkSync);
	cleanup();
});

/** A database file with permission bits `mode` (octal string). */
function database(mode, name = `a${mode}.db`) {
	const path = join(folder, name);
	writeFileSync(path, "");
	chmodSync(path, parseInt(mode, 8));
	return path;
}

const bitsOf = (path) => statSync(path).mode & 0o777;

describe.skipIf(windows)("the files beside a database follow its mode", () => {
	// A new file gets 0644 when the database is readable by its group and by everyone, otherwise 0600, less the umask.
	const target = (mode) => ((parseInt(mode, 8) & 0o044) === 0o044 ? 0o644 : 0o600);
	const MODES = ["600", "640", "660", "644", "664", "666"];
	const MASKS = ["022", "077", "000", "027"];
	const files = [
		["-journal", JOURNAL],
		["-wal", WAL],
		["-mj123456989", SUPER_JOURNAL]
	];

	/** The mode each file gets for a database of `mode` under umask `mask`. */
	function made(mode) {
		// A name of its own: files left by an earlier call would keep the mode they were made with.
		const path = database(mode, `a${mode}-${nextId}.db`);
		const driver = create();
		const main = nextId++;
		expect(driver.open(path, main, MAIN_DB)).toBe(OK);
		const seen = {};
		for (const [suffix, flags] of files) {
			const id = nextId++;
			expect(driver.open(`${path}${suffix}`, id, flags)).toBe(OK);
			seen[suffix] = bitsOf(`${path}${suffix}`);
			driver.close(id);
		}
		driver.close(main);
		return seen;
	}

	for (const [mode, mask] of [
		["600", "022"],
		["640", "022"],
		["660", "022"],
		["644", "022"],
		["664", "022"],
		["666", "022"],
		["600", "077"],
		["644", "077"],
		["640", "000"],
		["644", "000"]
	]) {
		const expected = target(mode) & ~parseInt(mask, 8);
		it(`gives the journal, WAL and super-journal of a ${mode} database ${expected.toString(8)} under umask ${mask}`, (context) => {
			masked(context, parseInt(mask, 8));
			for (const [suffix, bits] of Object.entries(made(mode))) expect({ suffix, bits }).toEqual({ suffix, bits: expected });
		});
	}

	it("never gives a new file a bit that 0.6.0's 0644 less the umask didn't", (context) => {
		for (const mask of MASKS) {
			masked(context, parseInt(mask, 8));
			for (const mode of MODES) {
				for (const [suffix, bits] of Object.entries(made(mode))) {
					const wider = bits & ~(0o644 & ~parseInt(mask, 8));
					expect({ mode, mask, suffix, wider }).toEqual({ mode, mask, suffix, wider: 0 });
				}
			}
			process.umask(umask);
			umask = undefined;
		}
	});

	it("gives a super-journal made by a real commit across two databases the database's mode", async (context) => {
		masked(context, 0o022);
		const main = database("600", "main.db");
		const seen = [];
		vi.mocked(unlinkSync).mockImplementation((path) => {
			if (/-mj[0-9A-F]{9}$/.test(String(path))) seen.push(bitsOf(String(path)));
			return actual.unlinkSync(path);
		});
		const db = await open(main, { journal: "delete" });
		db.exec("CREATE TABLE a (x)");
		db.exec(`ATTACH DATABASE '${join(folder, "other.db")}' AS other`);
		db.exec("CREATE TABLE other.b (x)");
		db.exec("BEGIN; INSERT INTO a VALUES (1); INSERT INTO other.b VALUES (2); COMMIT");
		db.close();
		expect(seen).toEqual([0o600]);
	});

	it("gives a journal the default 0644 less the umask when no database sits beside it (same as 0.6.0)", (context) => {
		masked(context, 0o027);
		const path = join(folder, "none.db");
		expect(create().open(`${path}-journal`, nextId++, JOURNAL)).toBe(OK);
		expect(bitsOf(`${path}-journal`)).toBe(0o640);
	});

	it("gives a journal the mode of the database that is open, even after the database was moved away", (context) => {
		masked(context, 0o022);
		const path = database("600");
		const driver = create();
		expect(driver.open(path, nextId++, MAIN_DB)).toBe(OK);
		renameSync(path, `${path}.moved`);
		expect(driver.open(`${path}-journal`, nextId++, JOURNAL)).toBe(OK);
		expect(bitsOf(`${path}-journal`)).toBe(0o600);
	});

	it("narrows a journal that already has content to the database's mode", () => {
		const path = database("600");
		writeFileSync(`${path}-journal`, "x");
		chmodSync(`${path}-journal`, 0o644);
		expect(create().open(`${path}-journal`, nextId++, JOURNAL)).toBe(OK);
		expect(bitsOf(`${path}-journal`)).toBe(0o600);
		expect(readFileSync(`${path}-journal`, "utf8")).toBe("x");
	});

	it("never widens a WAL that already has content and is narrower than the database's mode", () => {
		const path = database("644");
		writeFileSync(`${path}-wal`, "x");
		chmodSync(`${path}-wal`, 0o600);
		expect(create().open(`${path}-wal`, nextId++, WAL)).toBe(OK);
		expect(bitsOf(`${path}-wal`)).toBe(0o600);
	});

	it("gives a journal only the bits every handle on the database has", () => {
		const path = database("644");
		const driver = create();
		expect(driver.open(path, nextId++, MAIN_DB)).toBe(OK);
		// The path now names another, private file; a second open takes that one.
		const replacement = `${path}.new`;
		writeFileSync(replacement, "");
		chmodSync(replacement, 0o600);
		renameSync(replacement, path);
		expect(driver.open(path, nextId++, MAIN_DB)).toBe(OK);
		expect(driver.open(`${path}-journal`, nextId++, JOURNAL)).toBe(OK);
		expect(bitsOf(`${path}-journal`)).toBe(0o600);
	});

	it("narrows an empty journal that is already there to the database's mode", () => {
		const path = database("600");
		writeFileSync(`${path}-journal`, "");
		chmodSync(`${path}-journal`, 0o644);
		expect(create().open(`${path}-journal`, nextId++, JOURNAL)).toBe(OK);
		expect(bitsOf(`${path}-journal`)).toBe(0o600);
	});

	it("never widens an empty journal that is already there and narrower than the database's mode", () => {
		const path = database("644");
		writeFileSync(`${path}-journal`, "");
		chmodSync(`${path}-journal`, 0o600);
		expect(create().open(`${path}-journal`, nextId++, JOURNAL)).toBe(OK);
		expect(bitsOf(`${path}-journal`)).toBe(0o600);
	});

	it("leaves an empty journal that isn't ours alone", () => {
		const path = database("600");
		writeFileSync(`${path}-journal`, "");
		chmodSync(`${path}-journal`, 0o644);
		vi.spyOn(process, "geteuid").mockReturnValue((process.geteuid?.() ?? 0) + 1);
		expect(create().open(`${path}-journal`, nextId++, JOURNAL)).toBe(OK);
		expect(bitsOf(`${path}-journal`)).toBe(0o644);
	});

	it("goes on when the file system refuses to narrow an empty journal, leaving it as it was", () => {
		const path = database("600");
		writeFileSync(`${path}-journal`, "");
		chmodSync(`${path}-journal`, 0o644);
		vi.mocked(fchmodSync).mockImplementation(() => {
			throw Object.assign(new Error("not permitted"), { code: "EPERM" });
		});
		expect(create().open(`${path}-journal`, nextId++, JOURNAL)).toBe(OK);
		expect(bitsOf(`${path}-journal`)).toBe(0o644);
	});

	it("keeps a new database at 0644 less the umask (same as 0.6.0)", (context) => {
		masked(context, 0o027);
		const path = join(folder, "new.db");
		expect(create().open(path, nextId++, MAIN_DB)).toBe(OK);
		expect(bitsOf(path)).toBe(0o640);
	});
});

describe.skipIf(windows)("a journal, WAL or super-journal is never opened through a link", () => {
	for (const [suffix, flags] of [
		["-journal", JOURNAL],
		["-wal", WAL],
		["-mj123456989", SUPER_JOURNAL]
	]) {
		it(`refuses a ${suffix} that is a link to another file`, () => {
			const path = database("600");
			const target = join(folder, "elsewhere");
			writeFileSync(target, "keep");
			symlinkSync(target, `${path}${suffix}`);
			expect(() => create().open(`${path}${suffix}`, nextId++, flags)).toThrow(/ELOOP|symbolic link/);
			expect(readFileSync(target, "utf8")).toBe("keep");
		});

		it(`refuses a ${suffix} that is a dangling link and creates nothing through it (deadline 10 s: 0.6.0 loops forever)`, () => {
			const path = database("600");
			const target = join(folder, "nowhere");
			symlinkSync(target, `${path}${suffix}`);
			const script = `import { create } from ${JSON.stringify(DRIVER)}; try { create().open(${JSON.stringify(`${path}${suffix}`)}, 1, ${flags}); console.log("opened"); } catch (error) { console.log(error.code); }`;
			const done = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 10_000 });
			expect({ timedOut: done.error?.code === "ETIMEDOUT", out: done.stdout.trim() }).toEqual({ timedOut: false, out: "ELOOP" });
			expect(existsSync(target)).toBe(false);
		}, 20_000);
	}

	it("reaches the user of sqlite.open() as SQLITE_CANTOPEN with the ELOOP as its cause", async () => {
		const path = join(folder, "a.db");
		// A real hot journal, copied while a transaction too big for the cache has spilled into the database. SQLite only
		// looks for one beside a database that has pages: next to an empty one it removes what is there.
		const writer = await sqlite.open(path, { journal: "delete" });
		writer.execute("create table t(a)");
		writer.execute(
			"with recursive n(i) as (values(1) union all select i + 1 from n where i < 200) insert into t select randomblob(1000) from n"
		);
		writer.execute("pragma cache_size = 1; begin; update t set a = randomblob(1000)");
		const hot = readFileSync(`${path}-journal`);
		writer.execute("rollback");
		writer.close();
		expect(hot.subarray(0, 8).toString("hex")).toBe("d9d505f920a163d7");
		const before = readFileSync(path);
		const target = join(folder, "elsewhere");
		writeFileSync(target, hot);
		symlinkSync(target, `${path}-journal`);
		await expect(sqlite.open(path, { journal: "delete" })).rejects.toMatchObject({
			number: CANTOPEN,
			code: "SQLITE_CANTOPEN",
			cause: expect.objectContaining({ code: "ELOOP", message: expect.stringContaining(`${path}-journal`) })
		});
		expect(lstatSync(`${path}-journal`).isSymbolicLink()).toBe(true);
		expect(readFileSync(target).equals(hot)).toBe(true);
		expect(readFileSync(path).equals(before)).toBe(true);
	});

	it("still opens a database that is a link (same as 0.6.0)", () => {
		const path = database("600");
		const link = join(folder, "link.db");
		symlinkSync(path, link);
		expect(create().open(link, nextId++, MAIN_DB)).toBe(OK);
	});
});

describe.skipIf(windows)("an owner lock that can't be judged counts as in use", () => {
	const ordinary = process.geteuid?.() !== 0;
	/** A lock folder beside `path` left by a dead process. */
	const leftover = (path) => plantLock(`${path}.lock`);

	it.skipIf(!ordinary)("is not taken over when its record can't be read (not as root: skipped when run as root)", () => {
		const path = database("600");
		const lock = `${path}.lock`;
		leftover(path);
		chmodSync(join(lock, "owner.json"), 0);
		expect(() => create().prepareSync(path)).toThrow(
			expect.objectContaining({ number: BUSY, code: "SQLITE_BUSY", message: expect.stringMatching(/locked by another process/) })
		);
		chmodSync(join(lock, "owner.json"), 0o644);
		expect(readdirSync(lock)).toEqual(["owner.json"]);
	});

	it.skipIf(!ordinary)(
		"is not taken over, nor replaced by a temporary lock, when its folder can't be searched (not as root: skipped when run as root)",
		() => {
			const path = database("600");
			const lock = `${path}.lock`;
			leftover(path);
			chmodSync(lock, 0);
			try {
				expect(() => create().prepareSync(path)).toThrow(expect.objectContaining({ number: BUSY, code: "SQLITE_BUSY" }));
				expect(create().open(path, nextId++, MAIN_DB)).toBe(BUSY);
			} finally {
				chmodSync(lock, 0o755);
			}
			expect(existsSync(join(lock, "owner.json"))).toBe(true);
		}
	);

	it.skipIf(!ordinary)(
		"is not replaced by a temporary lock when it is dead but can't be removed from a folder we can write (not as root: skipped when run as root)",
		() => {
			const path = database("600");
			const lock = `${path}.lock`;
			leftover(path);
			chmodSync(lock, 0o555);
			try {
				expect(() => create().prepareSync(path)).toThrow(expect.objectContaining({ number: BUSY, code: "SQLITE_BUSY" }));
			} finally {
				chmodSync(lock, 0o755);
			}
			expect(existsSync(join(lock, "owner.json"))).toBe(true);
		}
	);

	it.skipIf(!ordinary)(
		"opens on a temporary lock past a dead lock in a folder we can't write (same as 0.6.0) (not as root: skipped when run as root)",
		() => {
			const path = database("600");
			const { dev, ino } = statSync(path, { bigint: true });
			// A temporary lock is two folders, one named after the path and one after the file. A new file can be given this
			// file's number, so neither may outlive the row.
			const locks = [hashed(temporaryLocks(), path), identityFolder(temporaryLocks(), `${dev}:${ino}`)];
			leftover(path);
			chmodSync(`${path}.lock`, 0o555);
			chmodSync(folder, 0o555);
			const driver = create();
			try {
				expect(driver.prepareSync(path)).toBe(path);
				expect(driver.held(path)).toBe("temp");
				expect(locks.map((lock) => existsSync(lock))).toEqual([true, true]);
			} finally {
				driver.release(path);
				chmodSync(folder, 0o755);
				chmodSync(`${path}.lock`, 0o755);
			}
			expect(locks.map((lock) => existsSync(lock))).toEqual([false, false]);
		}
	);

	it("is not taken over after an I/O error reading its record", () => {
		const path = database("600");
		leftover(path);
		vi.mocked(readFile).mockImplementation((target, ...rest) => {
			if (String(target).endsWith("owner.json")) throw Object.assign(new Error("input/output error"), { code: "EIO" });
			return actual.readFileSync(target, ...rest);
		});
		expect(() => create().prepareSync(path)).toThrow(expect.objectContaining({ number: BUSY, code: "SQLITE_BUSY" }));
		vi.mocked(readFile).mockImplementation(actual.readFileSync);
		expect(existsSync(join(`${path}.lock`, "owner.json"))).toBe(true);
	});

	it("names the reason and tells what to do when the record can't be read", () => {
		const path = database("600");
		leftover(path);
		vi.mocked(readFile).mockImplementation((target, ...rest) => {
			if (String(target).endsWith("owner.json")) throw Object.assign(new Error("input/output error"), { code: "EIO" });
			return actual.readFileSync(target, ...rest);
		});
		expect(() => create().prepareSync(path)).toThrow(
			/locked by another process \(lock folder [^)]*\)\. The lock can't be read or removed \(EIO\)\. Check that nobody has the database open, then open it once as the lock's owner, or remove the lock folder\./
		);
	});

	it("says what to do where 0.6.0 also refused: an unreadable record with a takeover already under way", () => {
		const path = database("600");
		leftover(path);
		plantLock(join(`${path}.lock`, "reap"), { pid: process.ppid });
		vi.mocked(readFile).mockImplementation((target, ...rest) => {
			if (target === join(`${path}.lock`, "owner.json")) throw Object.assign(new Error("input/output error"), { code: "EIO" });
			return actual.readFileSync(target, ...rest);
		});
		expect(() => create().prepareSync(path)).toThrow(/\(EIO\)\. Check that nobody has the database open/);
	});

	it.skipIf(!ordinary)("names the reason when a dead lock can't be removed (not as root: skipped when run as root)", () => {
		const path = database("600");
		leftover(path);
		chmodSync(`${path}.lock`, 0o555);
		try {
			expect(() => create().prepareSync(path)).toThrow(/\(EACCES\)\. Check that nobody has the database open/);
		} finally {
			chmodSync(`${path}.lock`, 0o755);
		}
	});

	it("keeps 0.6.0's text for a lock that is simply in use (same as 0.6.0)", async () => {
		const path = database("600");
		expect(spawnSync(process.execPath, [CHILD, "make", path, "022", "600"]).status).toBe(0);
		const holder = spawn(process.execPath, [CHILD, "hold", path, "022"], { stdio: ["pipe", "pipe", "inherit"] });
		try {
			await new Promise((resolve, reject) => {
				holder.stdout.on("data", (chunk) => String(chunk).includes("open") && resolve());
				holder.on("exit", () => reject(new Error("holder exited")));
			});
			let message;
			try {
				create().prepareSync(path);
			} catch (thrown) {
				message = thrown.message;
			}
			expect(message).toBe(`database "${path}" is locked by another process (lock folder ${path}.lock)`);
		} finally {
			holder.kill("SIGKILL");
		}
	});

	it("takes over a lock whose record is missing (same as 0.6.0)", () => {
		const path = database("600");
		mkdirSync(`${path}.lock`);
		expect(create().prepareSync(path)).toBe(path);
	});

	it("takes over a lock whose record is not a valid one (same as 0.6.0)", () => {
		const path = database("600");
		plantLock(`${path}.lock`, "not json");
		expect(create().prepareSync(path)).toBe(path);
	});

	it("takes over a lock whose owner is dead (same as 0.6.0)", () => {
		const path = database("600");
		leftover(path);
		expect(create().prepareSync(path)).toBe(path);
	});
});

// Rows with a second user need root in a user namespace with extra ids (k3s-test --multi-user: `unshare -U
// --map-users=auto --map-groups=auto -r`). Set LSW_REQUIRE_USERS=1 to fail where they would be skipped.
const mapped = (file) =>
	readFileSync(file, "utf8")
		.trim()
		.split("\n")
		.flatMap((line) => {
			const [inside, , count] = line.trim().split(/\s+/).map(Number);
			return Array.from({ length: Math.min(count, 4) }, (_, at) => inside + at);
		})
		.filter((id) => id > 0);
const root = process.geteuid?.() === 0;
const users = root ? mapped("/proc/self/uid_map") : [];
const available = users.length >= 2;

it.runIf(process.env.LSW_REQUIRE_USERS === "1" && !available)("has the user namespace the second-user rows need", () => {
	expect(users.length).toBeGreaterThanOrEqual(2);
});

describe.skipIf(!available)(
	"a second user next to a lock the first one holds (needs a user namespace: skipped in CI and in a plain run)",
	() => {
		/** The environment that makes a child run as user `uid`. */
		const as = (uid) => ({ ...process.env, LSW_DROP: `${uid}:${uid}` });

		/** Runs a child to completion and returns its status and the JSON it printed. */
		function run(args, uid) {
			const done = spawnSync(process.execPath, [CHILD, ...args], { encoding: "utf8", env: as(uid) });
			return { status: done.status, out: done.stdout.trim(), error: done.stderr };
		}

		/** Starts a child that holds the database open; resolves with it once it has it. */
		function hold(path, mask, uid) {
			const proc = spawn(process.execPath, [CHILD, "hold", path, mask], { env: as(uid), stdio: ["pipe", "pipe", "pipe"] });
			let out = "";
			let err = "";
			proc.stderr.on("data", (chunk) => (err += chunk));
			const ready = new Promise((resolve, reject) => {
				proc.stdout.on("data", (chunk) => {
					out += chunk;
					if (out.includes("open\n")) resolve();
				});
				proc.on("exit", () => reject(new Error(`holder exited before it had the database: ${err}`)));
			});
			const exited = new Promise((resolve) => proc.on("exit", (code, signal) => resolve({ code, signal })));
			return { proc, ready, exited };
		}

		/** A folder `first` may write (and `second` too unless `closed`), with a database in it both can open. */
		function shared(closed) {
			const [first] = users;
			chmodSync(folder, 0o755);
			const dir = join(folder, "shared");
			mkdirSync(dir);
			chownSync(dir, first, first);
			chmodSync(dir, closed ? 0o755 : 0o777);
			const path = join(dir, "a.db");
			expect(run(["make", path, "022", "666"], first).status).toBe(0);
			return path;
		}

		const [first, second] = users;

		it("is kept out by a live lock whose record it can't read, and the lock stays", async () => {
			const path = shared(false);
			const holder = hold(path, "077", first);
			await holder.ready;
			const before = readFileSync(`${path}.lock/owner.json`, "utf8");
			const other = run(["read", path, "022", "300"], second);
			expect({ status: other.status, error: JSON.parse(other.out).error }).toEqual({
				status: 1,
				error: expect.stringMatching(/locked by another process/)
			});
			expect(readFileSync(`${path}.lock/owner.json`, "utf8")).toBe(before);
			holder.proc.stdin.write("close\n");
			expect((await holder.exited).code).toBe(0);
		});

		it("is kept out by a live lock whose record it can read (same as 0.6.0)", async () => {
			const path = shared(false);
			const holder = hold(path, "022", first);
			await holder.ready;
			const other = run(["read", path, "022", "300"], second);
			expect({ status: other.status, error: JSON.parse(other.out).error }).toEqual({
				status: 1,
				error: expect.stringMatching(/locked by another process/)
			});
			holder.proc.stdin.write("close\n");
			expect((await holder.exited).code).toBe(0);
		});

		it("is kept out by a live lock in a folder it can't write, not sent to a temporary lock", async () => {
			const path = shared(true);
			const holder = hold(path, "022", first);
			await holder.ready;
			const other = run(["read", path, "022", "300"], second);
			expect({ status: other.status, error: JSON.parse(other.out).error }).toEqual({
				status: 1,
				error: expect.stringMatching(/locked by another process/)
			});
			holder.proc.stdin.write("close\n");
			expect((await holder.exited).code).toBe(0);
		});

		it("is kept out by a dead lock it can't remove from a folder it can write, not sent to a temporary lock", async () => {
			const path = shared(false);
			const holder = hold(path, "022", first);
			await holder.ready;
			holder.proc.kill("SIGKILL");
			await holder.exited;
			const other = run(["read", path, "022", "300"], second);
			expect({ status: other.status, error: JSON.parse(other.out).error }).toEqual({
				status: 1,
				error: expect.stringMatching(/locked by another process/)
			});
			expect(existsSync(`${path}.lock`)).toBe(true);
		});

		it("opens on a temporary lock past a dead lock in a folder it can't write (same as 0.6.0)", async () => {
			const path = shared(true);
			const holder = hold(path, "022", first);
			await holder.ready;
			holder.proc.kill("SIGKILL");
			await holder.exited;
			const other = run(["read", path, "022", "300"], second);
			expect({ status: other.status, out: other.out, error: other.error }).toEqual({ status: 0, out: "1", error: "" });
		});
	}
);

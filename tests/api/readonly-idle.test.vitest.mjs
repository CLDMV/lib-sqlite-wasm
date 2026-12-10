/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/api/readonly-idle.test.vitest.mjs
 *	@Date: 2026-12-09T17:16:20-08:00 (1796865380)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-09T17:26:50-08:00 (1796866010)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview An idle connection holds no SQLite lock between statements: a freshly opened read-only connection that
 * shares the owner lock must not block the writer's COMMIT or schema change before it has run anything.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { sqlite } from "./helpers.mjs";

const made = [];
afterEach(() => {
	for (const directory of made.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function scratch() {
	const directory = mkdtempSync(join(tmpdir(), "sqlite-wasm-idle-"));
	made.push(directory);
	return join(directory, "cells.sqlite");
}

describe.each(["delete", "truncate"])("idle read-only connection (journal %s)", (journal) => {
	it("doesn't block the writer's COMMIT before its first statement", async () => {
		const path = scratch();
		const writer = await sqlite.open(path, { lock: "beside", journal });
		writer.execute("create table t (x)");
		const reader = await sqlite.open(path, { readonly: true });
		expect(reader.info.lock).toBe("beside");
		writer.execute("begin");
		writer.execute("insert into t values (1)");
		writer.execute("commit");
		expect(reader.prepare("select count(*) from t").pluck.get()).toBe(1);
		reader.close();
		writer.close();
	});

	it("doesn't block the writer's CREATE TABLE before its first statement", async () => {
		const path = scratch();
		const writer = await sqlite.open(path, { lock: "beside", journal });
		writer.execute("create table t (x)");
		const reader = await sqlite.open(path, { readonly: true });
		writer.execute("create table u (y)");
		expect(reader.prepare("select count(*) from u").pluck.get()).toBe(0);
		reader.close();
		writer.close();
	});

	it("doesn't block a second writable connection's commit either", async () => {
		const path = scratch();
		const first = await sqlite.open(path, { journal });
		first.execute("create table t (x)");
		const second = await sqlite.open(path, { journal });
		first.execute("insert into t values (1)");
		second.close();
		first.close();
	});
});

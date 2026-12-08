/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/drizzle/v045.test.vitest.mjs
 *	@Date: 2026-12-07T18:47:53-08:00 (1796698073)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-07T18:55:52-08:00 (1796698552)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The checks both drizzle-orm lines run (./lines.mjs), on drizzle-orm 0.45: the line the rest of the
 * Drizzle tests use, installed as the `drizzle-orm` devDependency.
 */
import * as orm from "drizzle-orm";
import * as core from "drizzle-orm/sqlite-core";
import { describe, expect, it } from "vitest";
import { defineLine } from "./lines.mjs";

describe("the installed drizzle-orm", () => {
	it("is the 0.45 line (peer.test.vitest.mjs checks the version in the lockfile)", () => {
		expect(core.BaseSQLiteDatabase).toBeTypeOf("function");
		expect(core.SQLiteAsyncDatabase).toBeUndefined();
	});
});

defineLine({ name: "drizzle-orm 0.45", orm, core, options: (schema) => ({ schema }) });

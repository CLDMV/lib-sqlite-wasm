/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/worker/busy-owner.test.vitest.mjs
 *	@Date: 2026-12-04T22:52:46-08:00 (1796453566)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-11-25T13:30:17-08:00 (1795642217)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/**
 * @fileoverview The lock's `owner` and `folder` on a SQLITE_BUSY survive the trip from the worker to the client.
 */
import { expect, it } from "vitest";
import { error, revive, serialize } from "../../src/worker/protocol.mts";

it("carries owner and folder across postMessage", () => {
	const owner = { pid: 42, hostname: "builder", started: "2026-12-04T22:00:00.000Z" };
	const busy = new error("database is locked by another process", 5, undefined, { owner, folder: "/data/app.db.lock" });
	const back = revive(structuredClone(serialize(busy)));
	expect(back).toBeInstanceOf(error);
	expect(back).toMatchObject({ code: "SQLITE_BUSY", owner, folder: "/data/app.db.lock" });
});

it("leaves them out of errors that don't have them", () => {
	const wire = serialize(new error("nope", 1));
	expect(wire).not.toHaveProperty("owner");
	expect(wire).not.toHaveProperty("folder");
	expect(revive(wire)).toMatchObject({ owner: undefined, folder: undefined });
});

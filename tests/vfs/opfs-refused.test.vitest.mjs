/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/vfs/opfs-refused.test.vitest.mjs
 *	@Date: 2026-12-23T21:19:13-08:00 (1798089553)
 *	@Author: Nate Corcoran <CLDMV>
 *	@Email: <Shinrai@users.noreply.github.com>
 *	-----
 *	@Last modified by: Nate Corcoran <CLDMV> (Shinrai@users.noreply.github.com)
 *	@Last modified time: 2026-12-23T21:19:13-08:00 (1798089553)
 *	-----
 *	@Copyright: Copyright (c) 2013-2026 Catalyzed Motivation Inc. All rights reserved.
 *
 */

/** A browser that has `navigator.storage.getDirectory()` and refuses it, and one that has none. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { open } from "../../src/index.mts";
import { connect } from "../../src/worker/client.mts";
import { listen } from "../../src/worker/host.mts";
import { loadSqliteModule } from "../../src/core/loader.mts";
import { fakedirectory } from "../fakes/opfs.mjs";

const module = await loadSqliteModule();
const ports = [];
const refusals = [
	["SecurityError", "The operation is insecure."],
	["UnknownError", "The operation failed for an unknown transient reason (e.g. out of memory)."]
];

/** Opens through the worker client, with a fresh host on the other end of a MessageChannel. */
function remote(path) {
	const { port1, port2 } = new MessageChannel();
	ports.push(port1, port2);
	listen(port2, { wasm: module });
	return connect(port1, path);
}

const ways = [
	["open()", (path) => open(path, { storage: "opfs" })],
	["the worker client", remote]
];

afterEach(() => {
	for (const port of ports.splice(0)) port.close();
	vi.unstubAllGlobals();
});

describe.each(ways)("OPFS through %s", (_, start) => {
	it.each(refusals)("says the browser refused it: %s", async (name, text) => {
		const refusal = new DOMException(text, name);
		vi.stubGlobal("navigator", { storage: { getDirectory: () => Promise.reject(refusal) } });
		const failure = await start("refused.db").catch((thrown) => thrown);
		expect(failure).toMatchObject({ code: "SQLITE_CANTOPEN", number: 14 });
		expect(failure.message).toContain(`OPFS is not available here: the browser refused it (${name}: ${text})`);
		expect(failure.message).toContain('storage: "memory" works without it');
	});

	it("asks the browser again on the next open after a refusal", async () => {
		const refusal = new DOMException("The operation is insecure.", "SecurityError");
		const getDirectory = vi.fn().mockRejectedValueOnce(refusal).mockResolvedValue(new fakedirectory());
		vi.stubGlobal("navigator", { storage: { getDirectory } });
		await expect(start("again.db")).rejects.toMatchObject({ code: "SQLITE_CANTOPEN" });
		const db = await start("again.db");
		expect(getDirectory).toHaveBeenCalledTimes(2);
		await db.close();
	});

	it.each([
		["storage", {}],
		["getDirectory", { storage: {} }]
	])("says it is missing without navigator.%s", async (_, navigator) => {
		vi.stubGlobal("navigator", navigator);
		await expect(start("missing.db")).rejects.toMatchObject({
			code: "SQLITE_CANTOPEN",
			message: expect.stringContaining("OPFS is not available here (no navigator.storage.getDirectory)")
		});
	});
});

describe("a refusal and the cause", () => {
	it("keeps the browser's error as the cause where no worker boundary is in between", async () => {
		const refusal = new DOMException("The operation is insecure.", "SecurityError");
		vi.stubGlobal("navigator", { storage: { getDirectory: () => Promise.reject(refusal) } });
		await expect(open("cause.db", { storage: "opfs" })).rejects.toHaveProperty("cause", refusal);
	});
});

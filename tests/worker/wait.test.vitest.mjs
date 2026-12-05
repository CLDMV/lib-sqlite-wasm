/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/worker/wait.test.vitest.mjs
 *	@Date: 2026-11-25T01:49:24-08:00 (1795600164)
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
 * @fileoverview `wait` through the worker client: the option travels with the open call to the host, which hands it
 * to the engine's `connect` with the rest of the settings.
 */
import { afterEach, expect, it } from "vitest";
import { connect } from "../../src/worker/client.mts";
import { serve } from "../../src/worker/host.mts";

const ports = [];
afterEach(() => {
	for (const port of ports.splice(0)) port.close();
});

it("sends wait with the open settings, Infinity included", async () => {
	const seen = [];
	const engine = {
		db: { info: { path: "x.db", storage: "opfs", lock: "web" } },
		execute: () => undefined,
		autocommit: () => true,
		close: () => undefined
	};
	for (const wait of [250, Infinity, undefined]) {
		const { port1, port2 } = new MessageChannel();
		ports.push(port1, port2);
		serve(port2, {
			connect: async (path, settings) => {
				seen.push(settings);
				return engine;
			}
		});
		const db = await connect(port1, "x.db", { timeout: 5, wait });
		expect(db.info.open).toBe(true);
	}
	expect(seen.map((settings) => [settings.timeout, settings.wait])).toEqual([
		[5, 250],
		[5, Infinity],
		[5, undefined]
	]);
});

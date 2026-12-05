/**
 *
 *	@Project: @cldmv/sqlite-wasm
 *	@Filename: tests/core/random.test.vitest.mjs
 *	@Date: 2026-12-04T23:12:19-08:00 (1796454739)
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
 * @fileoverview Random bytes where there is no global `crypto` (Node 18): the Node entry's `randomFill` stands in.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fillRandom, provideRandom } from "../../src/core/random.mts";
import { randomFill } from "../../src/node.mts";
import { createWasiImports } from "../../src/core/wasi.mts";

afterEach(() => {
	vi.unstubAllGlobals();
});

describe("fillRandom", () => {
	it("uses the global crypto when there is one", () => {
		const spy = vi.spyOn(globalThis.crypto, "getRandomValues");
		const bytes = new Uint8Array(16);
		fillRandom(bytes);
		expect(spy).toHaveBeenCalledWith(bytes);
		spy.mockRestore();
	});

	it("takes the provided source without a global crypto, and fills real bytes with Node's", () => {
		vi.stubGlobal("crypto", undefined);
		const bytes = new Uint8Array(64);
		const previous = provideRandom(randomFill);
		try {
			fillRandom(bytes);
			expect(bytes.some((byte) => byte !== 0)).toBe(true);
			const calls = [];
			provideRandom((target) => calls.push(target.length));
			fillRandom(new Uint8Array(5));
			expect(calls).toEqual([5]);
		} finally {
			provideRandom(previous);
		}
	});

	it("says what is missing when there is neither", () => {
		vi.stubGlobal("crypto", undefined);
		const previous = provideRandom(undefined);
		try {
			expect(() => fillRandom(new Uint8Array(4))).toThrow(/no global crypto\.getRandomValues/);
		} finally {
			provideRandom(previous);
		}
	});

	it("serves libc's random_get through the same path", () => {
		vi.stubGlobal("crypto", undefined);
		const memory = new WebAssembly.Memory({ initial: 1 });
		const wasm = { bytes: () => new Uint8Array(memory.buffer) };
		const previous = provideRandom(randomFill);
		try {
			const wasi = createWasiImports(() => wasm);
			expect(wasi.random_get(128, 32)).toBe(0);
			expect(
				wasm
					.bytes()
					.subarray(128, 160)
					.some((byte) => byte !== 0)
			).toBe(true);
		} finally {
			provideRandom(previous);
		}
	});
});

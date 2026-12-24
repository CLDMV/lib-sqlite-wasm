/**
 * @fileoverview Throwaway (#114): fails on Windows only, to see that a failing test fails the run. Not to be merged.
 */
import { expect, it } from "vitest";

it("fails on Windows on purpose", () => {
	expect(process.platform).not.toBe("win32");
});

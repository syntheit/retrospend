import { describe, expect, it } from "vitest";
import { inOurWords } from "~/features/project/errors";
import { failureWords, isBusy } from "./busy";

const busy = Object.assign(new Error("The server is busy. Try again."), {
	data: { code: "INTERNAL_SERVER_ERROR", problem: "busy" },
});
const other = Object.assign(new Error("Cannot read properties of null"), {
	data: { code: "INTERNAL_SERVER_ERROR", problem: null },
});
const words = { failed: "Couldn't save", busy: "Try in a moment" };

describe("a server that was too busy", () => {
	it("is told by its code, also under one of our own sentences", async () => {
		expect([busy, other, null, "busy", undefined].map(isBusy)).toEqual([
			true,
			false,
			false,
			false,
			false,
		]);
		const ours = await inOurWords(
			() => Promise.reject(busy),
			"Couldn't save the dates",
		).catch((e: unknown) => e);
		expect((ours as Error).message).toBe("Couldn't save the dates");
		expect(isBusy(ours)).toBe(true);
	});

	it("is also a preview that lost to another write twice", () => {
		const preview = Object.assign(new Error("Something changed."), {
			data: { code: "SERVICE_UNAVAILABLE", problem: "preview_busy" },
		});
		expect(isBusy(preview)).toBe(true);
		expect(failureWords(preview, words)).toEqual({ text: "Try in a moment" });
	});

	it("is what a sheet says, and nothing of the server's under it", () => {
		expect(failureWords(busy, words)).toEqual({ text: "Try in a moment" });
		expect(failureWords(other, words)).toEqual({
			text: "Couldn't save",
			detail: "Cannot read properties of null",
		});
		expect(failureWords("x", words)).toEqual({ text: "Couldn't save" });
	});
});

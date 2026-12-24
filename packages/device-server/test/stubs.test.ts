import * as node from "node:crypto";
import { describe, expect, it } from "vitest";
import { AsyncLocalStorage } from "../src/stubs/async-hooks";
import { Buffer as DeviceBuffer } from "../src/stubs/buffer";
import * as device from "../src/stubs/crypto";
import { drawBytes, inWorld } from "../src/world";

const AT = "2026-10-15T15:00:00.000Z";

describe("the stand-ins give Node's answers", () => {
	it.each([
		["short", "key"],
		["exactly a block", "k".repeat(64)],
		["longer than a block", "k".repeat(65)],
		["not ASCII", "llave ñ 漢"],
	])("HMAC and hash, key %s", (_name, key) => {
		const text = "Café 1.500,25 €";
		for (const encoding of ["hex", "base64url"] as const) {
			expect(
				device.createHmac("sha256", key).update(text).digest(encoding),
			).toBe(node.createHmac("sha256", key).update(text).digest(encoding));
			expect(device.createHash("sha256").update(text).digest(encoding)).toBe(
				node.createHash("sha256").update(text).digest(encoding),
			);
		}
	});

	it("an HMAC under a derived key, as keyed-hash.ts makes one", () => {
		const twice = (crypto: typeof device | typeof node) =>
			(crypto as typeof node)
				.createHmac(
					"sha256",
					(crypto as typeof node)
						.createHmac("sha256", "a")
						.update("b")
						.digest(),
				)
				.update("c")
				.digest("hex");
		expect(twice(device)).toBe(twice(node));
	});

	it("text to base64url and hex and back", () => {
		const text = '{"title":"Café ñ 漢"}';
		for (const encoding of ["base64url", "hex"] as const) {
			const there = DeviceBuffer.from(text, "utf8").toString(encoding);
			expect(there).toBe(Buffer.from(text, "utf8").toString(encoding));
			expect(DeviceBuffer.from(there, encoding).toString("utf8")).toBe(text);
		}
	});

	it("refuses what it does not have", () => {
		expect(() => device.createHash("md5")).toThrow("md5 is not on a device");
		expect(() => DeviceBuffer.from("x", "latin1")).toThrow("latin1");
	});
});

describe("the world of a run", () => {
	it("draws nothing outside one, and refuses two at once", async () => {
		expect(() => drawBytes(1)).toThrow("outside a run");
		await inWorld(AT, "s", async () => {
			await expect(inWorld(AT, "t", async () => 1)).rejects.toThrow(
				"Two runs at once",
			);
		});
		expect(() => drawBytes(1)).toThrow("outside a run");
	});

	it("never repeats a stretch of the seed's bytes", async () => {
		const drawn = await inWorld(AT, "s", async () =>
			Array.from({ length: 50 }, () => drawBytes(16).join()),
		);
		expect(new Set(drawn).size).toBe(50);
	});

	it("ends when the work fails", async () => {
		await expect(
			inWorld(AT, "s", () => Promise.reject(new Error("no"))),
		).rejects.toThrow("no");
		await expect(inWorld(AT, "s", async () => 1)).resolves.toBe(1);
	});
});

describe("the transaction scope", () => {
	it("holds through the work and is put back after it, and after a failure", async () => {
		const scope = new AsyncLocalStorage<number>();
		await scope.run(1, async () => {
			await Promise.resolve();
			expect(scope.getStore()).toBe(1);
			await expect(
				scope.run(2, () => Promise.reject(new Error("no"))),
			).rejects.toThrow("no");
			expect(scope.getStore()).toBe(1);
			expect(scope.exit(() => scope.getStore())).toBeUndefined();
		});
		expect(scope.getStore()).toBeUndefined();
	});
});

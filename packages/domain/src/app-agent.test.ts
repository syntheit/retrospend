import { describe, expect, it } from "vitest";
import { appAgent, modelOfAgent } from "./app-agent";

describe("the app's name at a sign-in", () => {
	it.each([
		["iPhone 15", "iPhone 15"],
		["Pixel 9 Pro", "Pixel 9 Pro"],
		["iPad Air (5th generation)", "iPad Air 5th generation"],
		// A header takes plain text only, and one part cannot end another.
		["Redmi 小米; x\r\ny", "Redmi  xy"],
		["m".repeat(500), "m".repeat(64)],
	])("carries the model %s", (model, read) => {
		const agent = appAgent({ version: "0.5.0", model, system: "iOS 26.1" });
		expect(agent).toMatch(/^[\x20-\x7e]+$/);
		expect(agent.length).toBeLessThan(200);
		expect(modelOfAgent(agent)).toBe(read);
	});

	it("reads no more than the app writes, whoever sent it", () => {
		const long = `Retrospend/1 (${"m".repeat(5_800)}; x)`;
		expect(modelOfAgent(long)).toBe("m".repeat(64));
		expect(modelOfAgent("Retrospend/1 (a\u202e\nb; x)")).toBe("ab");
		expect(modelOfAgent("Retrospend/1 (\u202e; x)")).toBeNull();
	});

	it("reads none where there is none", () => {
		const none = appAgent({
			version: undefined,
			model: undefined,
			system: "Android 16",
		});
		expect(none).toBe("Retrospend/0 (; Android 16)");
		for (const agent of [
			none,
			null,
			"okhttp/4.12.0",
			"Retrospend/2202 CFNetwork/3826 Darwin/24.0.0",
			"Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)",
		])
			expect(modelOfAgent(agent)).toBeNull();
	});
});

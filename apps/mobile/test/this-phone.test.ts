/**
 * @jest-environment node
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

const at = (file: string) =>
	readFileSync(join(__dirname, "../modules/this-phone", file), "utf8");

// A build on a real phone shows whether iOS keeps to it; this holds the source.
// Android needs no module: app-config.test.ts holds that no backup has a store.
describe("what an iPhone keeps out of its backups", () => {
	const swift = at("ios/ThisPhoneModule.swift");
	const folder = swift.slice(swift.indexOf("private static func folder()"));

	it("lies in a folder that is marked each time it is asked for", () => {
		const made = folder.indexOf("files.createDirectory(at: folder");
		const flag = folder.indexOf("values.isExcludedFromBackup = true");
		const set = folder.indexOf("try folder.setResourceValues(values)");
		const given = folder.indexOf("return folder");
		expect(made).toBeGreaterThan(0);
		expect([made, flag, set, given]).toEqual(
			[made, flag, set, given].sort((a, b) => a - b),
		);
		expect(folder).toContain(".applicationSupportDirectory");
		// The system empties the caches folder when it likes, and each time costs a name.
		expect(swift).not.toContain("cachesDirectory");
	});

	it("is reached in no other way: every call asks for that folder", () => {
		const calls = swift.split("AsyncFunction(").slice(1);
		expect(calls.map((call) => /^"(\w+)"/.exec(call)?.[1])).toEqual([
			"get",
			"set",
			"clear",
		]);
		for (const call of calls) expect(call).toContain("try Self.folder()");
		// One place names Application Support, so none goes around it.
		expect(swift.split(".applicationSupportDirectory")).toHaveLength(2);
	});

	it("is built in on iOS under the name the app asks for", () => {
		const { platforms, apple } = JSON.parse(at("expo-module.config.json"));
		expect(platforms).toEqual(["apple"]);
		expect(apple.modules).toEqual(["ThisPhoneModule"]);
		expect(swift).toContain("class ThisPhoneModule: Module");
		const [, name] = /\(\s*"(\w+)",?\s*\)/.exec(at("index.ts")) ?? [];
		expect(swift).toContain(`Name("${name}")`);
		expect(at("ios/ThisPhone.podspec")).toContain(
			"s.name           = 'ThisPhone'",
		);
	});
});

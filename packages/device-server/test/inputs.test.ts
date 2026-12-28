import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { inputs } from "../inputs";

const root = path.resolve(import.meta.dirname, "../../..");

describe("the files the phone's server is made of", () => {
	let files: string[] = [];
	beforeAll(async () => {
		files = await inputs();
	}, 60_000);

	it("names the entry, the server's own code, a twin in place of its original and a module that never runs", () => {
		expect(files).toContain("packages/device-server/src/entry.ts");
		expect(files).toContain("src/server/services/exchange-rate.service.ts");
		expect(files).toContain("src/server/db.device.ts");
		expect(files).not.toContain("src/server/db.ts");
		expect(files).toContain("src/server/services/notifications.ts");
	});

	it("names files of this repository only, from its root", () => {
		expect(files.filter((f) => !existsSync(path.join(root, f)))).toEqual([]);
		expect(files.filter((f) => f.includes("node_modules"))).toEqual([]);
	});

	it("leaves out a page of the web app", () => {
		const web = execFileSync("git", ["ls-files", "src/app", "src/components"], {
			cwd: root,
			encoding: "utf8",
		}).split("\n");
		expect(files.filter((f) => web.includes(f))).toEqual([]);
	});
});

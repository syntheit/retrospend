// Catches: a notice about something personal. A protected account may read its
// notices (V1_ALLOWED) only because each is about a shared cost or project.
import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { sealedFieldsIn } from "@retrospend/api-contract/protection-outgoing";
import { describe, expect, it, vi } from "vitest";
import { scanSources, withoutComments } from "~/test/source-scan";
import { REPO_ROOT } from "~/test/uiRules/paths";

vi.mock("~/env", () => ({ env: {} }));

/** Every file that makes a notice, by search, and what it is about. */
const CALLERS: Record<string, string> = {
	"src/server/api/routers/billingPeriod.ts": "a project's period closed",
	"src/server/api/routers/claim.ts": "a guest took a project profile",
	"src/server/services/corrections/notices.ts": "a fix of a shared expense",
	"src/server/services/project/members.service.ts": "added to a project",
	"src/server/services/shared-expenses/restore-notice.ts": "a shared expense",
	"src/server/services/shared-expenses/settlement-notices.ts": "a payment",
	"src/server/services/shared-expenses/settlement-square-up.ts": "a payment",
	"src/server/services/shared-expenses/settlement.service.ts": "a reminder",
	"src/server/services/shared-expenses/transaction-notices.ts":
		"a shared expense",
};

describe("in-app notices", () => {
	it("are made only where something shared happens, and never of the recurring kind", async () => {
		const callers = scanSources({ roots: ["src"], include: /\.tsx?$/ })
			.map((path) => relative(REPO_ROOT, path))
			.filter((file) => !/test|services\/notifications\.ts$/.test(file))
			.map(
				(file) =>
					[
						file,
						withoutComments(readFileSync(join(REPO_ROOT, file), "utf8")),
					] as const,
			)
			.filter(([, text]) => /\bcreateNotification\(/.test(text));
		expect(callers.map(([file]) => file).sort()).toEqual(
			Object.keys(CALLERS).sort(),
		);
		for (const [file, text] of callers)
			expect([file, /RECURRING_DUE/.test(text)]).toEqual([file, false]);
	});

	it("keep only ids of shared rows", async () => {
		const { NOTICE_DATA_KEYS } = await import("../notification-text");
		const data = Object.fromEntries([...NOTICE_DATA_KEYS].map((k) => [k, "x"]));
		expect(Object.keys(data).length).toBeGreaterThan(10);
		expect(sealedFieldsIn(data)).toEqual([]);
	});
});

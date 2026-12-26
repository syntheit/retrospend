import { beforeAll, describe, expect, it } from "vitest";
import { bundle } from "../build";
import { ledger, NOW, USER, ZONE } from "./ledger";
import { loadOnPhone } from "./phone";
import { wholeRow } from "./whole-row";

let code: string;
beforeAll(async () => {
	code = await bundle();
}, 60_000);

const BOOK = "cbook0000000000000000000a";
const FUN = "cenv00000000000000000000a";
const book = () => [
	wholeRow("BudgetBook", {
		id: BOOK,
		createdById: USER,
		currency: "ARS",
		timeZone: ZONE,
		startDate: "2026-09-30T15:00:00.000Z",
		startMonth: 202610,
		defaultEnvelopeId: FUN,
	}),
	wholeRow("BookPeriod", {
		id: "cper00000000000000000000a",
		bookId: BOOK,
		fromMonth: 202610,
		startDay: 1,
		rateType: "blue",
	}),
	wholeRow("Envelope", { id: FUN, bookId: BOOK, name: "Fun", sortOrder: 0 }),
];

describe("what a kept budget change moves", () => {
	it.each([
		[202610, undefined],
		[202611, 202611],
	])(
		"names the month of %i only when it is not this one",
		async (month, named) => {
			const { bundle: device } = loadOnPhone(code);
			const db = device.createDeviceDb();
			db.load([...ledger(), ...book()]);
			const who = { at: NOW, userId: USER, timeZone: ZONE };
			const outcome = await device.handlers.preview(db, {
				...who,
				write: () =>
					device.handlers.run(db, {
						...who,
						seed: "s",
						route: ["budget", "assign"],
						input: {
							batchId: "5f8b0c1e-2a3d-4c5b-9e7f-1a2b3c4d5e6f",
							month,
							mode: "add",
							items: [
								{
									id: "6a9c1d2f-3b4e-4d6c-8f80-2b3c4d5e6f70",
									envelopeId: FUN,
									amount: "400",
								},
							],
						},
					}),
			});
			expect(outcome).toMatchObject({ ok: true });
			const { detail, unavailable } = (
				outcome as {
					value: { detail: { result: object }; unavailable: { id: string }[] };
				}
			).value;
			// This budget has no limits, so nothing is said of what is left in them.
			expect(unavailable.map(({ id }) => id)).not.toContain(
				"budget.leftInLimits",
			);
			const { envelopes } = detail.result as {
				envelopes: { month?: number }[];
			};
			expect(envelopes).toHaveLength(1);
			expect(envelopes[0]?.month).toBe(named);
		},
	);
});

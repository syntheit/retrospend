import { loadMessages } from "@/lib/i18n";
import type { ScheduledReminder } from "@/push/platform";
import { raiseReminders, remindersOf } from "./reminders";

let mockSupported = true;
const mockScheduled: ScheduledReminder[][] = [];
jest.mock("@/push/apns", () => ({
	apns: {
		get supported() {
			return mockSupported;
		},
		schedule: async (reminders: ScheduledReminder[]) =>
			void mockScheduled.push(reminders),
	},
}));
let mockEnabled: string | null;
jest.mock("@/lib/language-pref", () => ({ getLanguagePref: () => "en" }));

const NOW = new Date(2026, 11, 24, 10, 0);
const item = (over: object) => ({
	id: "rent",
	title: "Secret rent",
	next: "2026-12-26",
	paused: false,
	autoPay: false,
	amountMode: "fixed" as const,
	direction: "out" as const,
	...over,
});
const BASE = "https://money.example.test";
let isCurrent = true;
/** Between the read and the answer. */
let meanwhile = () => {};
const raise = (items: object[], push = true) =>
	raiseReminders(
		{
			baseUrl: BASE,
			userId: "u1",
			store: { durable: { get: async () => mockEnabled } } as never,
			isCurrent: async () => isCurrent,
			api: {
				notifications: {
					getPreferences: async () => ({
						preferences: [{ type: "RECURRING_DUE", push }],
					}),
				},
			} as never,
		},
		{
			read: async () => {
				meanwhile();
				return { ok: true, value: { items, nextCursor: null } };
			},
		},
		NOW,
	);

beforeEach(() => {
	mockSupported = true;
	isCurrent = true;
	meanwhile = () => {};
	mockScheduled.length = 0;
	mockEnabled = JSON.stringify({ baseUrl: BASE, meId: "u1" });
});

it("reminds in the morning of the due day of what waits for the person, soonest first", () => {
	const of = remindersOf(
		[
			item({ id: "later", next: "2027-01-02" }),
			item({ id: "soon" }),
			// It posts by itself, is paused, or its morning is over.
			item({ id: "auto", autoPay: true }),
			item({ id: "paused", paused: true }),
			item({ id: "today", next: "2026-12-24" }),
			// It asks for the amount, so it waits also with auto pay on.
			item({ id: "ask", next: "2026-12-27", autoPay: true, amountMode: "ask" }),
		],
		NOW,
	);
	expect(of.map((r) => [r.key, r.at])).toEqual([
		["recurring:soon:2026-12-26", new Date(2026, 11, 26, 9)],
		["recurring:ask:2026-12-27", new Date(2026, 11, 27, 9)],
		["recurring:later:2027-01-02", new Date(2027, 0, 2, 9)],
	]);
	const many = Array.from({ length: 80 }, (_, i) => item({ id: `r${i}` }));
	expect(remindersOf(many, NOW)).toHaveLength(50);
});

it("P46: on iOS they are scheduled ahead, with the words of the server's push, and no title or amount", async () => {
	await raise([item({ direction: "in" })]);
	expect(mockScheduled).toHaveLength(1);
	expect(mockScheduled[0]).toMatchObject([
		{
			key: "recurring:rent:2026-12-26",
			channel: "recurring",
			payload: {
				v: 1,
				type: "recurring.due",
				entity: { type: "recurring", id: "rent" },
				direction: "in",
			},
		},
	]);
	const { title, body } = loadMessages("en").push.recurringDueIn;
	expect(mockScheduled[0]?.[0]).toMatchObject({ title, body });
	expect(JSON.stringify(mockScheduled)).not.toContain("Secret");
});

it("clears them when Push or this kind is off, or Push is on for someone else", async () => {
	await raise([item({})], false);
	mockEnabled = null;
	await raise([item({})]);
	mockEnabled = JSON.stringify({ baseUrl: BASE, meId: "u2" });
	await raise([item({})]);
	expect(mockScheduled).toEqual([[], [], []]);
	mockSupported = false;
	await raise([item({})]);
	expect(mockScheduled).toHaveLength(3);
});

it("sets nothing once the account left, or somebody else is signed in, while it was reading", async () => {
	meanwhile = () => {
		mockEnabled = null;
	};
	await raise([item({})]);
	mockEnabled = JSON.stringify({ baseUrl: BASE, meId: "u1" });
	meanwhile = () => {
		isCurrent = false;
	};
	await raise([item({})]);
	expect(mockScheduled).toEqual([]);
});

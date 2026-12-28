// The Security row's view states, server-rendered (the repo has no DOM test
// setup): hidden until the server says it offers protection, then loading,
// could not load, on, and where to turn it on, with or without keys.
import protection from "@retrospend/i18n/messages/en/protection.json";
import { createElement as h } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "~/components/ui/__tests__/render";

type Flags = { data?: { advancedProtection: boolean } };
type Status = {
	isPending: boolean;
	isError: boolean;
	data?: "none" | "keyed";
	refetch: () => void;
};

const state = vi.hoisted(() => ({
	flags: {} as { data?: { advancedProtection: boolean } },
	status: {} as {
		isPending: boolean;
		isError: boolean;
		data?: "none" | "keyed";
		refetch: () => void;
	},
	user: undefined as
		| {
				id: string;
				email: string;
				emailVerified: boolean;
				twoFactorEnabled: boolean;
		  }
		| undefined,
}));

vi.mock("~/trpc/react", () => ({
	api: { system: { getFeatureFlags: { useQuery: () => state.flags } } },
}));
vi.mock("@tanstack/react-query", () => ({
	useQuery: () => state.status,
}));
vi.mock("~/hooks/use-session", () => ({
	useSession: () => ({ data: state.user ? { user: state.user } : null }),
}));
vi.mock("~/components/ui/toast", () => ({
	useToast: () => ({ saved: vi.fn() }),
}));
vi.mock("~/features/recovery/new-key-sheet", () => ({
	NewKeySheet: () => h("div", { "data-new-key-sheet": "" }),
}));

const { ProtectionRow } = await import("./protection-row");
const { ProtectedAccountContext } = await import(
	"~/features/protection/protected-account"
);
const row = protection.row;

const user = {
	id: "u1",
	email: "ana@example.com",
	emailVerified: true,
	twoFactorEnabled: false,
};
const setup = (flags: Flags, status: Partial<Status>, who = user) => {
	state.flags = flags;
	state.status = {
		isPending: false,
		isError: false,
		refetch: vi.fn(),
		...status,
	};
	state.user = who;
};
const html = (isOn = false) =>
	render(
		h(
			"ul",
			null,
			h(ProtectedAccountContext, { value: isOn }, h(ProtectionRow)),
		),
	);
const words = (s: string) => s.replaceAll("&#x27;", "'");

beforeEach(() =>
	setup({ data: { advancedProtection: true } }, { data: "none" }),
);

describe("ProtectionRow", () => {
	it("draws nothing until the flags have loaded, and nothing when protection is not offered", () => {
		setup({}, { data: "none" });
		expect(html()).toBe("<ul></ul>");
		setup({ data: { advancedProtection: false } }, { data: "none" });
		expect(html()).toBe("<ul></ul>");
	});

	it("draws nothing without a signed-in account", () => {
		state.user = undefined;
		expect(html()).toBe("<ul></ul>");
	});

	it("shows a skeleton while the keys status loads, with no button", () => {
		setup({ data: { advancedProtection: true } }, { isPending: true });
		const out = words(html());
		expect(out).toContain(row.title);
		expect(out).toContain("animate-pulse");
		expect(out).not.toContain(row.inApp);
	});

	it("says it could not load and offers Try again", () => {
		setup({ data: { advancedProtection: true } }, { isError: true });
		const out = words(html());
		expect(out).toContain(row.loadFailed);
		expect(out).toContain(row.retry);
		expect(out).not.toContain(row.inApp);
	});

	it("says to turn it on in the phone app, with nothing to press, for an account without keys", () => {
		for (const emailVerified of [true, false]) {
			setup(
				{ data: { advancedProtection: true } },
				{ data: "none" },
				{ ...user, emailVerified },
			);
			const out = words(html());
			expect(out).toContain(row.title);
			expect(out).toContain("Turn it on in the phone app");
			expect(out).not.toMatch(/<(button|a|input)\b/);
		}
	});

	it("ties the buttons to the words that explain them for assistive tech", () => {
		const describedBy = (out: string) =>
			out.match(/<button[^>]*aria-describedby="([^"]+)"/)?.[1];
		const target = (out: string, id: string | undefined) =>
			out.match(new RegExp(`id="${id}"[^>]*>([^<]*)<`))?.[1];
		setup({ data: { advancedProtection: true } }, { data: "keyed" });
		const ready = words(html());
		expect(target(ready, describedBy(ready))).toBe(row.inApp);
		setup({ data: { advancedProtection: true } }, { isError: true });
		const failed = words(html());
		expect(target(failed, describedBy(failed))).toBe(row.loadFailed);
	});

	it("says On and not where to turn it on once the server says it is on, with Make new key", () => {
		setup({ data: { advancedProtection: true } }, { data: "keyed" });
		const out = words(html(true));
		expect(out).toContain(`>${row.on}<`);
		expect(out).not.toContain(row.inApp);
		expect(out).toContain(`>${row.makeNewKey}</button>`);
	});

	it("says On also where the server no longer offers it, or names no keys", () => {
		setup({ data: { advancedProtection: false } }, { data: "keyed" });
		const off = words(html(true));
		expect(off).toContain(`>${row.on}<`);
		// The route that takes a new key is off with the flag.
		expect(off).not.toContain(row.makeNewKey);
		expect(off).not.toContain("data-new-key-sheet");
		setup({ data: { advancedProtection: true } }, { data: "none" });
		const out = words(html(true));
		expect(out).toContain(`>${row.on}<`);
		expect(out).not.toContain(row.inApp);
		expect(out).not.toContain(row.makeNewKey);
	});

	it("says where to turn it on, with Make new key, for an account with keys and protection off", () => {
		setup({ data: { advancedProtection: true } }, { data: "keyed" });
		const out = words(html());
		expect(out).toContain(row.inApp);
		expect(out).not.toContain(`>${row.on}<`);
		expect(out).toContain(`>${row.makeNewKey}</button>`);
		expect(out).not.toMatch(
			new RegExp(`<button[^>]*disabled=""[^>]*>${row.makeNewKey}`),
		);
		expect(out).toContain("data-new-key-sheet");
	});

	it("does not draw Make new key for an account without keys", () => {
		const out = words(html());
		expect(out).not.toContain(row.makeNewKey);
		expect(out).not.toContain("data-new-key-sheet");
	});
});

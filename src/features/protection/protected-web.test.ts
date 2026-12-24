// A protected account on the web, server-rendered (the repo has no DOM test
// setup). The tRPC hooks and the v1 queries are stand-ins that note what would
// be asked for on load, and the server's own allowlists say whether it may be.
import protection from "@retrospend/i18n/messages/en/protection.json";
import settingsV2 from "@retrospend/i18n/messages/en/settingsV2.json";
import { createElement as h, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "~/components/ui/__tests__/render";
import { TRPC_ALLOWED, V1_ALLOWED } from "~/server/api/protection/allowed";

const state = vi.hoisted(() => ({
	path: "/home",
	role: "USER",
	protectionState: "ON" as string,
	trpc: [] as string[],
	v1: [] as string[],
	prefetch: vi.fn(),
	feedback: false,
	member: true,
}));

const user = () => ({
	id: "u1",
	name: "Ana",
	username: "ana",
	email: "ana@example.com",
	emailVerified: true,
	twoFactorEnabled: false,
	isActive: true,
	role: state.role,
	protectionState: state.protectionState,
});

vi.mock("~/trpc/react", () => {
	const idle = {
		data: undefined,
		isLoading: true,
		isPending: true,
		isError: false,
		refetch: vi.fn(),
		mutateAsync: vi.fn(),
	};
	const node = (path: string[]): unknown =>
		new Proxy(() => undefined, {
			get: (_, key) => node([...path, String(key)]),
			apply: (_, __, args: unknown[]) => {
				const hook = path.at(-1) ?? "";
				if (hook === "useUtils") return node([]);
				if (/Query$/.test(hook)) {
					const opts = args[1] as { enabled?: boolean } | undefined;
					if (opts?.enabled !== false)
						state.trpc.push(path.slice(0, -1).join("."));
				}
				if (path.join(".") === "system.getFeatureFlags.useQuery")
					return { ...idle, data: { feedbackEnabled: state.feedback } };
				return idle;
			},
		});
	return { api: node([]) };
});
vi.mock("@retrospend/api-client/react", () => {
	const node = (path: string[]): unknown =>
		new Proxy(() => undefined, {
			get: (_, key) => node([...path, String(key)]),
			apply: () => ({ v1: path.slice(0, -1).join(".") }),
		});
	return { useApi: () => ({ utils: node([]), client: node([]) }) };
});
vi.mock("@tanstack/react-query", () => {
	const query = (opts: { v1?: string; enabled?: boolean }) => {
		if (opts.v1 && opts.enabled !== false) state.v1.push(opts.v1);
		return { isLoading: true, isPending: true, isError: false };
	};
	return {
		useQuery: query,
		useInfiniteQuery: query,
		useMutation: () => ({ mutateAsync: vi.fn() }),
		useQueryClient: () => ({ invalidateQueries: vi.fn() }),
	};
});
vi.mock("~/env", () => ({ env: {} }));
vi.mock("next/navigation", () => ({
	redirect: vi.fn(),
	usePathname: () => state.path,
	useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
	useSearchParams: () => new URLSearchParams(),
}));
vi.mock("next/headers", () => ({
	headers: async () => new Headers(),
	cookies: async () => ({ get: () => undefined }),
}));
vi.mock("~/server/better-auth/web-session", () => ({
	getWebSession: async () => ({ user: user() }),
}));
vi.mock("~/server/db", () => ({
	db: { user: { findUnique: async () => ({ language: "en" }) } },
}));
vi.mock("~/server/services/project/page-view", () => ({
	isProjectMember: async () => state.member,
}));
vi.mock("~/trpc/server", () => ({
	api: { settings: { getGeneral: { prefetch: state.prefetch } } },
	HydrateClient: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("~/hooks/use-session", () => ({
	useSession: () => ({ data: { user: user() }, refetch: vi.fn() }),
}));
vi.mock("~/lib/auth-client", () => ({
	authClient: {
		useSession: () => ({ data: { user: user() } }),
		signOut: vi.fn(),
	},
}));
vi.mock("~/components/ui/toast", async (actual) => ({
	...(await actual<typeof import("~/components/ui/toast")>()),
	useToast: () => ({ saved: vi.fn(), failed: vi.fn(), info: vi.fn() }),
}));
vi.mock("~/components/theme-provider", () => ({
	useThemeContext: () => ({ preference: "dark", setTheme: vi.fn() }),
}));
vi.mock("~/i18n/locale-sync", () => ({ LocaleSync: () => null }));
vi.mock("~/i18n/actions", () => ({ setLocaleCookie: vi.fn() }));
vi.mock("~/lib/device-engine/react", () => ({
	DeviceEngineLifecycle: () => h("i", { "data-engine": "" }),
	useDeviceCompare: () => undefined,
}));
vi.mock("~/components/shell/app-shell", () => ({
	AppShell: ({ children }: { children: ReactNode }) =>
		h("div", { "data-app-shell": "" }, children),
}));
vi.mock("~/components/money/use-money-locale", () => ({
	MoneyPrefsProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("~/features/entry/provider", () => ({
	EntrySheetsProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("~/components/recurring-modal-provider", () => ({
	RecurringModalProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("~/components/revision-history-provider", () => ({
	RevisionHistoryProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("~/features/project/project-page", () => ({
	ProjectPage: () => h("div", { "data-project": "" }),
}));
vi.mock("~/features/project/shared/shared-page", () => ({
	SharedProjectPage: () => h("div", { "data-shared": "" }),
}));

const { default: Layout } = await import("~/app/(dashboard)/layout");
const { default: ProjectRoute } = await import("~/app/projects/[id]/page");
const { ProtectedShell } = await import("./protected-shell");
const { SettingsPage } = await import("~/features/settings/settings-page");
const { ProfilePage } = await import("~/features/profile/profile-page");
const { AdminPanel } = await import("~/components/admin/admin-panel");
const { AdminOverviewStats } = await import(
	"~/components/admin/admin-overview-stats"
);

const PAGE = "THE-PAGE";
const notice = protection.web;
const preferences = settingsV2.preferences;
const page = () => h("p", null, PAGE);
const shell = (child: ReactNode, isAdmin = false) =>
	render(h(ProtectedShell, { isAdmin, children: child }));
const layout = async () => render(await Layout({ children: page() }));
const section = (html: string, id: string) =>
	html.split(`data-section="${id}"`)[1]?.split("</section>")[0] ?? "";
const notAllowed = () => state.trpc.filter((path) => !TRPC_ALLOWED[path]);

beforeEach(() => {
	state.path = "/home";
	state.role = "USER";
	state.protectionState = "ON";
	state.trpc = [];
	state.v1 = [];
	state.prefetch.mockClear();
	state.feedback = false;
	state.member = true;
});

describe("P43: a protected account gets one notice, not broken pages", () => {
	it("P43: shows the notice for the page, with one link to Security, and prefetches nothing", async () => {
		const html = await layout();
		expect(html).toContain(notice.title);
		expect(html).toContain(notice.body);
		expect(html).toContain('href="/settings#security"');
		expect(html).not.toContain(PAGE);
		expect(html).not.toContain("data-app-shell");
		expect(html).toContain("data-engine");
		expect(html).toContain("Sign out");
		expect(state.prefetch).not.toHaveBeenCalled();
		expect(state.trpc).toEqual([]);
	});

	it("P43: leaves an account that is not protected as it was", async () => {
		state.protectionState = "OFF";
		const html = await layout();
		expect(html).toContain("data-app-shell");
		expect(html).toContain(PAGE);
		expect(html).not.toContain(notice.title);
		expect(state.prefetch).toHaveBeenCalled();
	});

	it("P43: keeps Settings and Profile, and Admin for admins only", () => {
		for (const path of ["/settings", "/settings/terms", "/profile"]) {
			state.path = path;
			expect(shell(page()), path).toContain(PAGE);
		}
		for (const path of [
			"/home",
			"/activity",
			"/budget",
			"/people/p1",
			"/projects",
			"/wealth",
			"/import",
			"/currencies",
			"/invite-codes",
			"/feedback",
			"/admin",
			"/settingsx",
		]) {
			state.path = path;
			expect(shell(page()), path).not.toContain(PAGE);
			expect(shell(page()), path).toContain(notice.title);
		}
		for (const path of ["/admin", "/feedback"]) {
			state.path = path;
			expect(shell(page(), true), path).toContain(PAGE);
		}
	});

	it("P43: links the feedback inbox for an admin when feedback is on, and never Send feedback", () => {
		state.feedback = true;
		const admin = shell(page(), true);
		expect(admin).toContain('href="/feedback"');
		expect(admin).not.toContain("Send feedback");
		expect(shell(page())).not.toContain('href="/feedback"');
		expect(state.trpc).toEqual(["system.getFeatureFlags"]);
		expect(notAllowed()).toEqual([]);
		state.feedback = false;
		expect(shell(page(), true)).not.toContain('href="/feedback"');
	});

	it("P43: a protected member of a project gets the notice, and nothing is prefetched", async () => {
		state.path = "/projects/x";
		const route = async (search: Record<string, string> = {}) =>
			render(
				await ProjectRoute({
					params: Promise.resolve({ id: "x" }),
					searchParams: Promise.resolve(search),
				}),
			);
		const html = await route();
		expect(html).toContain(notice.title);
		expect(html).not.toContain("data-project");
		expect(state.prefetch).not.toHaveBeenCalled();
		// Invite and resume links too: the shared page would join by account.
		const links: Record<string, string>[] = [
			{ invite: "t" },
			{ guestResume: "t" },
		];
		for (const search of links) {
			const linked = await route(search);
			expect(linked).toContain(notice.title);
			expect(linked).not.toContain("data-shared");
		}
		// An invite to a project the account is not in; other visits are public.
		state.member = false;
		expect(await route({ invite: "t" })).toContain(notice.title);
		expect(await route()).toContain("data-shared");
		state.member = true;
		state.protectionState = "OFF";
		expect(await route()).toContain("data-project");
		expect(await route({ invite: "t" })).toContain("data-shared");
	});

	it("P43: Settings and Profile ask only for allowed routes on load", () => {
		state.path = "/settings";
		const settings = shell(h(SettingsPage));
		expect(settings).toContain('data-section="security"');
		state.path = "/profile";
		shell(h(ProfilePage));
		expect(state.trpc).toContain("deviceSession.list");
		expect(state.trpc).toContain("profile.getPendingEmail");
		expect(notAllowed()).toEqual([]);
		expect(state.v1).toEqual(["tokens.list"]);
		expect(V1_ALLOWED["GET /tokens"]).toBeDefined();
	});

	it("P43: Admin asks only for allowed routes on load", () => {
		state.path = "/admin";
		state.role = "ADMIN";
		shell(h(AdminPanel), true);
		const stats = shell(h(AdminOverviewStats), true);
		expect(stats).toContain(notice.locked);
		expect(state.trpc).toContain("admin.getBackupStatus");
		expect(notAllowed()).toEqual([]);
	});
});

describe("P44: settings the server refuses are locked, with the reason", () => {
	it("P44: General, Categories, Payment methods, Export and Webhooks keep a control and say why", () => {
		state.path = "/settings";
		const html = shell(h(SettingsPage));
		for (const id of [
			"preferences",
			"categories",
			"payment",
			"data",
			"developer",
		])
			expect(section(html, id), id).toContain(notice.locked);
		// The phone has no screen for these, so no section sends people there.
		expect(html).not.toContain(notice.body);
		for (const id of ["categories", "payment"])
			expect(section(html, id), id).toMatch(/<button[^>]*disabled=""/);
		const data = section(html, "data").match(/<button[^>]*>/g) ?? [];
		// Four downloads and Open import.
		expect(data).toHaveLength(5);
		expect(section(html, "data")).not.toContain('href="/import"');
		for (const button of data) expect(button).toContain('disabled=""');
		expect(section(html, "developer")).toMatch(
			/<button[^>]*disabled=""[^>]*>(?:(?!<\/button>).)*New webhook/,
		);
		const rows = section(html, "preferences").split("<li").slice(1);
		const rowOf = (label: string) =>
			rows.find((r) => r.includes(`>${label}</`)) ?? "";
		const controls = (row: string) => row.match(/<button[^>]*>/g) ?? [];
		for (const key of [
			"homeCurrency",
			"defaultCurrency",
			"numberFormat",
			"smart",
			"monthStart",
			"language",
			"timeZone",
			"hideBalances",
			"chartTap",
			"expenseDate",
			"aiImport",
			"import",
		] as const) {
			const found = controls(rowOf(preferences[key]));
			expect(found.length, key).toBeGreaterThan(0);
			for (const control of found)
				expect(control, key).toContain('disabled=""');
		}
		// Unread switches show their defaults.
		expect(rowOf(preferences.smart)).toContain('aria-checked="true"');
		expect(rowOf(preferences.hideBalances)).toContain('aria-checked="false"');
		expect(rowOf(preferences.aiImport)).toContain('aria-checked="false"');
		// The theme is this browser's own, so it stays usable.
		const theme = controls(rowOf(preferences.theme));
		expect(theme).toHaveLength(3);
		for (const control of theme) expect(control).not.toContain('disabled=""');
		expect(state.trpc).not.toContain("settings.getAiStatus");
		expect(state.trpc).not.toContain("settings.getGeneral");
		expect(state.trpc).not.toContain("categories.getAll");
		expect(state.trpc).not.toContain("paymentMethod.list");
		expect(state.v1).not.toContain("webhooks.list");
	});

	it("P44: the same page asks for them when the account is not protected", () => {
		state.protectionState = "OFF";
		const html = render(h(SettingsPage));
		expect(html).not.toContain(notice.locked);
		expect(state.trpc).toEqual(
			expect.arrayContaining([
				"settings.getGeneral",
				"categories.getAll",
				"paymentMethod.list",
			]),
		);
		expect(state.v1).toContain("webhooks.list");
	});
});

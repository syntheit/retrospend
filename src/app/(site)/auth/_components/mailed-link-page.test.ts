// @vitest-environment jsdom
// The three pages a mailed link opens: opening one asks, the button acts.
import emailChange from "@retrospend/i18n/messages/en/emailChange.json";
import { TRPCClientError } from "@trpc/client";
import { NextIntlClientProvider } from "next-intl";
import { act, type ComponentType, createElement as h } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ConfirmEmailPage from "../confirm-email/page";
import RevertEmailPage from "../revert-email/page";
import VerifyEmailPage from "../verify/page";

const world = vi.hoisted(() => ({
	token: "the-token" as string | null,
	sent: [] as [string, unknown][],
	answer: async (): Promise<unknown> => ({ success: true }),
}));
vi.mock("next/navigation", () => ({
	useSearchParams: () => ({ get: () => world.token }),
}));
vi.mock("~/trpc/react", () => ({
	api: {
		auth: new Proxy(
			{},
			{
				get: (_, name: string) => ({
					useMutation: () => ({
						mutateAsync: async (input: unknown) => {
							world.sent.push([name, input]);
							return world.answer();
						},
					}),
				}),
			},
		),
	},
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
beforeEach(() => {
	world.token = "the-token";
	world.sent.length = 0;
	world.answer = async () => ({ success: true });
	document.body.innerHTML = '<div id="root"></div>';
	root = createRoot(document.getElementById("root") as HTMLElement);
});
afterEach(() => act(async () => root.unmount()));

const open = (page: ComponentType) =>
	act(async () =>
		root.render(
			h(
				NextIntlClientProvider,
				{ locale: "en", messages: { emailChange } } as never,
				h(page),
			),
		),
	);
const text = () => document.body.textContent ?? "";
const press = () => act(async () => document.querySelector("button")?.click());
const refusal = (code: string) => async () => {
	throw Object.assign(new TRPCClientError("no"), { data: { code } });
};

const PAGES = {
	verify: {
		page: VerifyEmailPage,
		procedure: "verifyEmail",
		done: emailChange.verify.doneTitle,
		dead: emailChange.verify.dead,
	},
	"confirm-email": {
		page: ConfirmEmailPage,
		procedure: "confirmEmailChange",
		done: emailChange.confirm.doneTitle,
		dead: emailChange.confirm.dead,
	},
	"revert-email": {
		page: RevertEmailPage,
		procedure: "revertEmailChange",
		done: emailChange.undone.title,
		dead: emailChange.failed.dead,
	},
};

describe.each(Object.entries(PAGES))(
	"/auth/%s",
	(_path, { page, procedure, done, dead }) => {
		it("does nothing until the button is pressed, and then acts once", async () => {
			world.answer = async () => ({
				outcome: "undone",
				needsRecoveryKey: false,
			});
			await open(page);
			expect(world.sent).toEqual([]);
			await press();
			expect(world.sent).toEqual([[procedure, { token: "the-token" }]]);
			expect(text()).toContain(done);
			expect(document.querySelector("button")).toBeNull();
		});

		it("says a link that is over, and one without a token, before anything is sent", async () => {
			world.answer = refusal("NOT_FOUND");
			await open(page);
			await press();
			expect(text()).toContain(dead);
			world.token = null;
			world.sent.length = 0;
			await act(async () => root.unmount());
			root = createRoot(document.getElementById("root") as HTMLElement);
			await open(page);
			expect(text()).toContain(dead);
			expect(world.sent).toEqual([]);
		});

		it("keeps the button after a failure that may pass", async () => {
			world.answer = refusal("TOO_MANY_REQUESTS");
			await open(page);
			await press();
			expect(text()).toContain(emailChange.failed.other);
			world.answer = async () => ({ outcome: "undone" });
			await press();
			expect(text()).toContain(done);
		});
	},
);

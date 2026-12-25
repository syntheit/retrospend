/**
 * The e2e `test` that fails on any Trusted Types violation. Every page of every
 * context listens for `securitypolicyviolation` from before the app's first
 * script, and the browser's console report is read too. A violation fails the
 * test with the sink and sample, and the URL, unless it is a known blocker
 * (helpers/trusted-types-known.ts).
 *
 * Specs get it through fixtures/sealed-guard.ts, which extends this `test`;
 * trusted-types.test.ts fails on a spec that imports another one.
 */
import {
	type Browser,
	type BrowserContext,
	test as base,
	type Page,
} from "@playwright/test";
import {
	isKnownBlocker,
	trustedTypeOf,
	type Violation,
} from "../helpers/trusted-types-known";

export * from "@playwright/test";

/** A console report: it names the type a sink wants, and nothing about the sink. */
const CONSOLE_TYPE = /requires '(Trusted\w+)' assignment/;
const CONSOLE_POLICY = /TrustedTypePolicy|trusted-types/;

// One worker runs one test at a time, so module state is the current test's.
const violations: string[] = [];
/** `page type` of every violation event, known or not. */
let reported = new WeakMap<Page, Set<string>>();
const consoleReports: { page: Page | null; type: string; text: string }[] = [];
const contexts = new Set<BrowserContext>();

/** Hands over the violations seen so far; a test that causes one on purpose calls this. */
export function takeTrustedTypesViolations(): string[] {
	// A console report with no event behind it is a violation the listener missed.
	for (const { page, type, text } of consoleReports.splice(0))
		if (!page || !reported.get(page)?.has(type)) violations.push(text);
	reported = new WeakMap();
	return violations.splice(0);
}

type Report = Violation & {
	disposition: string;
	at: string;
	url: string;
};

/** Runs in every page, before the app. */
function listen(): void {
	document.addEventListener("securitypolicyviolation", (event) => {
		const directive = event.effectiveDirective;
		if (
			directive !== "require-trusted-types-for" &&
			directive !== "trusted-types"
		)
			return;
		const report = (
			window as unknown as { __trustedTypes?: (report: Report) => void }
		).__trustedTypes;
		report?.({
			directive,
			sample: event.sample,
			sourceFile: event.sourceFile,
			disposition: event.disposition,
			at: `${event.lineNumber}:${event.columnNumber}`,
			url: event.documentURI,
		});
	});
}

async function watch(context: BrowserContext): Promise<BrowserContext> {
	if (contexts.has(context)) return context;
	contexts.add(context);
	context.on("close", () => contexts.delete(context));
	await context.exposeBinding("__trustedTypes", (source, v: Report) => {
		const types = reported.get(source.page) ?? new Set<string>();
		reported.set(source.page, types.add(trustedTypeOf(v)));
		if (isKnownBlocker(v)) return;
		violations.push(
			`${v.directive} (${v.disposition}) sample=${JSON.stringify(v.sample)} at ${v.sourceFile}:${v.at} on ${v.url}`,
		);
	});
	await context.addInitScript(listen);
	context.on("console", (message) => {
		const text = message.text();
		const page = message.page();
		const url = page?.url() ?? "";
		const type = CONSOLE_TYPE.exec(text)?.[1];
		if (type)
			consoleReports.push({
				page,
				type,
				text: `console: ${text} on ${url}`,
			});
		else if (CONSOLE_POLICY.test(text))
			violations.push(`console: ${text} on ${url}`);
	});
	return context;
}

/** A browser whose own contexts and pages are watched too. */
function watchBrowser(browser: Browser): Browser {
	const newContext = browser.newContext.bind(browser);
	const newPage = browser.newPage.bind(browser);
	browser.newContext = async (options) => watch(await newContext(options));
	browser.newPage = async (options) => {
		const page = await newPage(options);
		await watch(page.context());
		return page;
	};
	return browser;
}

/** A violation is reported from a queued task, so each open page gets one more turn. */
async function settle(): Promise<void> {
	const pages = [...contexts].flatMap((context) => context.pages());
	await Promise.race([
		Promise.all(
			pages.map((page) =>
				page
					.evaluate(() => new Promise((done) => setTimeout(done, 0)))
					// Navigating or closed.
					.catch(() => undefined),
			),
		),
		new Promise((done) => setTimeout(done, 2000)),
	]);
}

export const test = base.extend<{ trustedTypesGuard: void }>({
	browser: [
		async ({ browser }, use) => {
			await use(watchBrowser(browser));
		},
		{ scope: "worker" },
	],
	context: async ({ context }, use) => {
		await watch(context);
		await use(context);
		// Before the context closes with its pages.
		await settle();
	},
	trustedTypesGuard: [
		// Playwright wants a destructured first argument; browserName costs nothing.
		async ({ browserName }, use) => {
			void browserName;
			await use();
			await settle();
			const seen = [...new Set(takeTrustedTypesViolations())];
			if (seen.length > 0)
				throw new Error(`Trusted Types violation(s):\n${seen.join("\n")}`);
		},
		{ auto: true },
	],
});

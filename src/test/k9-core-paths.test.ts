/**
 * TRIPWIRE for docs/roadmap/slice-k9-core.md ("Paths"). It finds, by searching
 * the source tree, every non-test file that reads the vault feed, opens a
 * sealed record, reads the account's protection state or asks `transportFor`
 * where a write goes, and compares the files with the list below. It proves no
 * behavior: it fails when a file starts reaching one of these, so a person
 * decides on purpose whether the new path belongs to K9-core's one owner
 * (the puller, the opener, the protection state owner, the transport) before
 * it ships. It is honest about its reach: a text search of comment-stripped
 * source, so a path built from a computed string or reached through a re-export
 * under another name is not found.
 *
 * A failure here means: add the file to EXPECTED with the reason, update the
 * plan's Paths list, and check the K9-core owners cover the new path. Renaming
 * or moving a listed file trips it too, on purpose: the list is keyed by file.
 *
 * What is searched, by file (comments are stripped first, so a mention in a
 * comment is not a path):
 * - "vault-feed": the path `/vault/changes`, a `.vault.changes` client call,
 *   `pullVaultChanges` or `readVaultChanges`.
 * - "open-record": any use of the identifier `openRecord` (a call, an import,
 *   a re-export or a reference passed on), so a file that opens a record under
 *   a key is found whether it calls it or hands it on.
 * - "protection-state": `protectionState`, `readProtected`, `isProtected`,
 *   `/me/protection`, a `.protection.keys|status|state` client call, or the
 *   refusal code `protected_account` (how the engine, the host and the sender
 *   learn of a protected account today: they read no state, they react to a
 *   403).
 * - "transport-for": `transportFor`, the one place a phone's write chooses its
 *   transport.
 * The protection-state search leaves out src/server, src/app/api, prisma and
 * scripts: the server owns the state and writes it; the plan's readers are the
 * clients (web, phone, engine). The other three searches cover every root the
 * walk reads: src, packages, apps and scripts. It does not read the Go sidecar,
 * e2e, or the native directories (ios, android, Pods): none holds an app reader
 * of these paths today (the sidecar names neither vault nor protection, e2e
 * holds only specs, the native directories hold no TypeScript app code), so a
 * reader added there would not be found.
 *
 * Where the plan's lists differ from the code (found while writing this, so
 * PR1 to PR5 start from what is true):
 * - The plan's lines for engine.ts are 18 too low (pullAll is at :502, not
 *   :484; startOver :463-475; the refused flag :397-398 and :1175, :1192-1194),
 *   and self-test.ts calls openRecord at :162, not :155. The other files
 *   named there match.
 * - openRecord: the plan names self-test.ts and bench.ts as the callers. That
 *   is right for calls. By identifier the search also finds format.ts (the
 *   definition) and index.ts (the re-export). Four more files name it only in
 *   a comment (crypto frozen-values.ts, engine frozen-sealed.ts, close-sealed.ts
 *   and month-close-records.ts) and are not paths.
 * - Protection state readers: the plan lists wiring.ts:11, engine.ts, host.ts:52,
 *   send.ts:159 and :311, posterTask.android.ts:31-45 and poster.ts. By the
 *   four names the search finds only wiring.ts (web) and poster.ts
 *   (readProtected). engine.ts, host.ts and send.ts react to the
 *   `protected_account` refusal and read no state. posterTask.android.ts names
 *   no protection word: it reaches readProtected through runPosterTask and
 *   runPoster (poster.ts), so it is not listed by file below. A new reader that
 *   uses another word (a tRPC `protection.status` hook in a web component, a
 *   store field) is not found: that is the limit of a text search.
 *   Since the phone has one state owner (apps/mobile/src/protection/state.ts),
 *   poster.ts asks it instead, and the files that hand its answer on are listed.
 * - transportFor: the plan says about 30 call sites. The search finds 26 calls
 *   in 13 files plus the transport.ts definition; queue.ts names it in two
 *   comments only. Every call passes an api (api, app.api or device.api).
 */
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { describe, expect, it } from "vitest";

const ROOTS = ["src", "packages", "apps", "scripts"];
const SKIP_DIRS = new Set([
	"node_modules",
	".next",
	"generated",
	"dist",
	"build",
	"Pods",
	".expo",
	"ios",
	"android",
	"test",
	"__tests__",
]);
const SOURCE = /\.(ts|tsx)$/;
const TEST_FILE = /\.test\.tsx?$|test-support\.ts$|\.d\.ts$/;

type Tag = "vault-feed" | "open-record" | "protection-state" | "transport-for";

/** `skip` is a path prefix the tag's search does not cover. */
const PATTERNS: ReadonlyArray<{
	tag: Tag;
	re: RegExp;
	skip?: readonly string[];
}> = [
	{
		tag: "vault-feed",
		re: /\/vault\/changes|\.vault\s*\.\s*changes\b|\bpullVaultChanges\b|\breadVaultChanges\b/,
	},
	{ tag: "open-record", re: /\bopenRecord\b/ },
	{
		tag: "protection-state",
		re: /\bprotectionState\b|\breadProtected\b|\bisProtected\b|\/me\/protection|\.protection\s*\.\s*(keys|status|state)\b|\bprotected_account\b|\bPROTECTED_ACCOUNT\b/,
		skip: ["src/server/", "src/app/api/", "prisma/", "scripts/"],
	},
	{ tag: "transport-for", re: /\btransportFor\b/ },
];

/**
 * The text with its comments removed and its strings kept. A quote ends at the
 * end of its line (a JSX apostrophe would otherwise swallow the file), a
 * template literal runs to its closing backtick.
 */
function withoutComments(text: string): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const c = text[i] as string;
		const next = text[i + 1];
		if (c === "/" && next === "/") {
			while (i < text.length && text[i] !== "\n") i += 1;
		} else if (c === "/" && next === "*") {
			i += 2;
			while (i < text.length && !(text[i] === "*" && text[i + 1] === "/"))
				i += 1;
			i += 2;
		} else if (c === '"' || c === "'" || c === "`") {
			const quote = c;
			out += c;
			i += 1;
			while (i < text.length && text[i] !== quote) {
				if (quote !== "`" && text[i] === "\n") break;
				if (text[i] === "\\") {
					out += text[i] as string;
					i += 1;
				}
				out += text[i] ?? "";
				i += 1;
			}
			if (text[i] === quote) {
				out += quote;
				i += 1;
			}
		} else {
			out += c;
			i += 1;
		}
	}
	return out;
}

/** Tags per file for a set of files (path to text). */
function scan(files: ReadonlyMap<string, string>) {
	const found = new Map<string, Tag[]>();
	for (const [path, text] of files) {
		const code = withoutComments(text);
		const tags = new Set<Tag>();
		for (const { tag, re, skip } of PATTERNS) {
			if (skip?.some((prefix) => path.startsWith(prefix))) continue;
			if (re.test(code)) tags.add(tag);
		}
		if (tags.size > 0) found.set(path, [...tags].sort());
	}
	return found;
}

function sourceFiles(root: string): Map<string, string> {
	const out = new Map<string, string>();
	const walk = (dir: string) => {
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.isSymbolicLink()) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIP_DIRS.has(entry.name)) walk(full);
			} else if (SOURCE.test(entry.name) && !TEST_FILE.test(entry.name)) {
				out.set(
					relative(root, full).split(sep).join("/"),
					readFileSync(full, "utf8"),
				);
			}
		}
	};
	for (const r of ROOTS) walk(join(root, r));
	return out;
}

interface Expected {
	tags: readonly Tag[];
	/** Why the file is a path, and which K9-core owner covers it. */
	why: string;
}

const FEED = "the vault feed's server side";

/** Each file with the tags it must have, and why. Keyed by file. */
const EXPECTED: Readonly<Record<string, Expected>> = {
	// Shared costs of a protected account.
	"packages/api-contract/src/budget/plan-writes.ts": {
		tags: ["protection-state"],
		why: "Describes the refusal POST /budget/undo gives a protected account for any token but a forgive's.",
	},
	"packages/api-contract/src/protection/shared-rows.ts": {
		tags: ["protection-state"],
		why: "Names the column among the ones GET /sync/shared-rows never sends, and the OFF a phone's own copy of the user row holds. Reads no state.",
	},
	"apps/mobile/src/features/entry/WhoPanel.tsx": {
		tags: ["protection-state"],
		why: "Reads it from GET /me to say once that the server can see a split. Decides no write.",
	},
	// The vault feed: the contract, the route, the service and the read.
	"packages/api-contract/src/vault/index.ts": {
		tags: ["protection-state", "vault-feed"],
		why: "Defines GET /vault/changes. No client reads it today; vault-pull.ts (PR3) is the one reader. The prose of DELETE /vault names POST /me/protection/on; it reads no state.",
	},
	"packages/api-contract/src/openapi.ts": {
		tags: ["protection-state", "vault-feed"],
		why: "Prose of the OpenAPI document that names /vault/changes and /me/protection routes; reads nothing.",
	},
	"packages/api-contract/src/protection/v1-allowed.ts": {
		tags: ["protection-state", "vault-feed"],
		why: "The list of routes a protected account may call, which names GET /vault/changes and the protected_account refusal; it reads no state.",
	},
	"src/server/api/v1/vault/index.ts": {
		tags: ["vault-feed"],
		why: `${FEED}: the route calls pullVaultChanges for the signed-in user.`,
	},
	"src/server/services/vault/vault-api.service.ts": {
		tags: ["vault-feed"],
		why: `${FEED}: pullVaultChanges turns a page into the wire form.`,
	},
	"src/server/services/vault/vault.service.ts": {
		tags: ["vault-feed"],
		why: `${FEED}: readVaultChanges is the one read of the feed, and the one place the cursor's key set is read and checked (PR1).`,
	},
	// openRecord: the definition, the export, and the two callers.
	"packages/crypto/src/format.ts": {
		tags: ["open-record"],
		why: "Defines openRecord. The one opener; vault-apply.ts (PR4) will call it through the key opener.",
	},
	"packages/crypto/src/index.ts": {
		tags: ["open-record"],
		why: "Re-exports openRecord from the package; it calls nothing.",
	},
	"packages/crypto/src/self-test.ts": {
		tags: ["open-record"],
		why: "The crypto self test opens a record it sealed itself (plan: self-test.ts, the call is at :162).",
	},
	"packages/crypto/src/bench.ts": {
		tags: ["open-record"],
		why: "The crypto bench opens records it sealed itself (plan: bench.ts:145).",
	},
	// Protection state: the one owner of the rule, its contract, and every reader.
	"packages/api-contract/src/protection/state.ts": {
		tags: ["protection-state"],
		why: 'Owns isProtected: the state is protected when it is not "OFF". Clients import it (PR2).',
	},
	"packages/api-contract/src/protection/index.ts": {
		tags: ["protection-state"],
		why: "The /me/protection route contracts. Defines paths, reads no state.",
	},
	"packages/api-contract/src/protection/switch.ts": {
		tags: ["protection-state"],
		why: "The /me/protection/rows, /on and /off route contracts, which turn protection on and off. Defines paths, reads no state.",
	},
	"packages/api-contract/src/protection/inventory-plain.ts": {
		tags: ["protection-state"],
		why: "Names the protectionState column in the list of columns protection does not seal; it reads no state.",
	},
	"packages/api-contract/src/common/errors.ts": {
		tags: ["protection-state"],
		why: "The protected_account problem code and its 403 status. Defines the code, reads no state.",
	},
	"src/app/(dashboard)/layout.tsx": {
		tags: ["protection-state"],
		why: "The web dashboard: isProtected on the session user swaps every page but Settings, Profile and Admin for the notice. Draws no data.",
	},
	"src/app/projects/[id]/page.tsx": {
		tags: ["protection-state"],
		why: "A signed-in protected member gets the same notice instead of the project page. Draws no data.",
	},
	"src/lib/device-engine/wiring.ts": {
		tags: ["protection-state"],
		why: "The web reader (plan: wiring.ts:11): deviceUser reads protectionState off the session user and calls isProtected. Folds into the PR2 owner.",
	},
	"src/lib/device-engine/host.ts": {
		tags: ["protection-state"],
		why: "The web engine host maps a 403 with code protected_account to a device error code; it reads no state (plan: host.ts:52).",
	},
	"src/lib/device-engine/protocol.ts": {
		tags: ["protection-state"],
		why: "The device error codes the worker posts, one of which is protected_account; it reads no state.",
	},
	"packages/engine/src/device/engine.ts": {
		tags: ["protection-state"],
		why: "Sets the refused flag when a figures read answers protected_account (plan: engine.ts:379-380 and :1175-1176; the lines are :397-398 and :1175, :1193). It reads no state.",
	},
	"apps/mobile/src/features/entry/send.ts": {
		tags: ["protection-state"],
		why: "PROTECTED_ACCOUNT classifies a recurring refusal as retry (plan: send.ts:159 and :311); it reads no state.",
	},
	"src/features/settings/developer/webhooks.ts": {
		tags: ["protection-state"],
		why: "The delivery log's error codes that have words, one of which is protected_account; it reads no state.",
	},
	"apps/mobile/src/features/recurring/poster.ts": {
		tags: ["protection-state", "transport-for"],
		why: "Asks the state owner (askProtection) before every run and posts only for an account known to be unprotected; runPoster flushes through transportFor.",
	},
	"packages/device-sync/src/judge.ts": {
		tags: ["vault-feed"],
		why: "Asks the feed whether it still knows the cursor of a pull, so a restore between two looks at the vault is noticed; it takes nothing from the answer.",
	},
	"packages/device-sync/src/pull.ts": {
		tags: ["vault-feed"],
		why: "A protected account's phone pulls its sealed records, page by page.",
	},
	"packages/device-sync/src/records.ts": {
		tags: ["open-record"],
		why: "The one place a phone opens a pulled record, bound to its place and version.",
	},
	"packages/device-server/src/index.ts": {
		tags: ["protection-state"],
		why: "The phone's router: throws protected_account for a locked route, before any request; it reads no state.",
	},
	"packages/device-server/src/run.ts": {
		tags: ["protection-state"],
		why: "The bundle refuses a route that is not the phone's with protected_account; it reads no state.",
	},
	"apps/mobile/src/auth/account-api.ts": {
		tags: ["protection-state"],
		why: "Asks the state before every request: a protected account's personal routes go to the phone's own store, and one the phone was never told about is asked first.",
	},
	"apps/mobile/src/data/useDeviceEngine.ts": {
		tags: ["protection-state"],
		why: "Starts the old device engine, its comparisons and the poster only for an account known to be unprotected.",
	},
	"apps/mobile/src/protection/state.ts": {
		tags: ["protection-state"],
		why: "The phone's one owner of the state: learns it from GET /me, keeps ON until turnedOff.",
	},
	"apps/mobile/src/push/pollAccount.ts": {
		tags: ["protection-state"],
		why: "The Android poll passes the state owner's answer to the account's API client, and takes a protected_account refusal of a closed store as no items, so shared events still post.",
	},
	"apps/mobile/src/protection/lifecycle.ts": {
		tags: ["protection-state"],
		why: "Follows the state owner: opens the account's store while it is protected, and for a background task.",
	},
	"apps/mobile/src/protection/account-session.ts": {
		tags: ["protection-state", "transport-for"],
		why: "The one place that opens a protected account's store, only while the state owner says protected; after a switch it sends what waits in the outbox through transportFor.",
	},
	"apps/mobile/src/protection/switching.ts": {
		tags: ["protection-state"],
		why: "Tells the state owner how a switch ended: ON after turning on, turnedOff after turning off or the person's confirm.",
	},
	"apps/mobile/src/protection/elsewhere.ts": {
		tags: ["protection-state"],
		why: "Counts what only this phone has while the server says OFF of an account the state owner holds as protected.",
	},
	"apps/mobile/src/protection/open-account.ts": {
		tags: ["protection-state"],
		why: "Asks the server and the state owner once more before a phone's own changes are sent to an account another phone turned off.",
	},
	"packages/device-account/src/due-work.ts": {
		tags: ["protection-state"],
		why: "The poster plan's isProtected callback, which says no here: being protected is why the phone does the work. It reads no state.",
	},
	"packages/device-account/src/end-period.ts": {
		tags: ["protection-state"],
		why: "The one owner of the end of a period on a phone: asks for the receipts, and while the server says OFF reads its rows to set aside what they lack.",
	},
	"packages/device-account/src/host.ts": {
		tags: ["protection-state", "vault-feed"],
		why: "Hands GET /vault/changes to device-sync for a protected account's phone, with its keys, and the server's word on protection, which can only stop a new head from being written.",
	},
	"packages/device-account/src/send-on.ts": {
		tags: ["protection-state"],
		why: "Takes a protected_account refusal for no answer, so nothing is settled by it; it reads no state.",
	},
	"packages/device-account/src/switch.ts": {
		tags: ["protection-state", "vault-feed"],
		why: "Turning on, and what both switches share: waits when the feed is asked too much at once. The server's OFF settles a turn-on without an answer only after the proof that it can no longer land (settleOn).",
	},
	"packages/device-account/src/turn-off.ts": {
		tags: ["protection-state"],
		why: "Turning off: asks the protection routes for the receipts on the server.",
	},
	"apps/mobile/src/protection/endProtection.ts": {
		tags: ["protection-state"],
		why: "Clears a kept ON after the person confirms, for a phone with no keys whose server has none either, or one that signed in anew; asks whether the server said OFF.",
	},
	"apps/mobile/src/protection/key-holder.ts": {
		tags: ["protection-state"],
		why: "The phone's key holder asks /me/protection/keys and keys/open for the account's own key set; it reads no state.",
	},
	"apps/mobile/src/protection/useAppCover.ts": {
		tags: ["protection-state"],
		why: "Keeps the screens of a protected account out of the app switcher's picture. It reads the state and sends nothing.",
	},
	"apps/mobile/src/protection/useAnswersAgain.ts": {
		tags: ["protection-state"],
		why: "Asks the state owner whether the server answered this account, so that a screen reads again what it could not. It reads no state and decides no write.",
	},
	"apps/mobile/src/protection/useKeyUpkeep.ts": {
		tags: ["protection-state"],
		why: "Has the state owner read what it kept when an account is signed in.",
	},
	"apps/mobile/src/protection/useLock.ts": {
		tags: ["protection-state"],
		why: "Reads the state owner to decide whether the unlock screen shows.",
	},
	"apps/mobile/src/protection/useProtected.ts": {
		tags: ["protection-state"],
		why: "Tells a screen whether the account is protected, to lock what needs the server.",
	},
	"apps/mobile/src/auth/device-records.ts": {
		tags: ["protection-state"],
		why: "Asks the state owner before it forgets a recorded key set: the record of an account that is protected, or may be, stays.",
	},
	"apps/mobile/src/auth/session-secret.ts": {
		tags: ["protection-state"],
		why: "Every prompt of a signed-in phone asks GET /me for the address first, and gives that fresh answer to the state owner.",
	},
	"apps/mobile/src/auth/session.tsx": {
		tags: ["protection-state"],
		why: "Passes the state owner's answer to the account's API client and to its read cache; the client gives the owner every fresh GET /me.",
	},
	"apps/mobile/src/features/recurring/posterTask.android.ts": {
		tags: ["protection-state"],
		why: "Passes the state owner's answer to the account's API client; the run itself asks through runPoster.",
	},
	"packages/domain/src/recurring-post/plan.ts": {
		tags: ["protection-state"],
		why: "The poster's planning port takes an isProtected callback and stops on it; the callback's source is the host's (poster.ts on the phone).",
	},
	"packages/domain/src/recurring-post/poster.ts": {
		tags: ["protection-state"],
		why: "Takes the isProtected callback as input and stops when it says protected or fails; it owns no state.",
	},
	"packages/domain/src/recurring-post/fake-port.ts": {
		tags: ["protection-state"],
		why: "A test double of the poster port (not a test file by name): answers isProtected from a flag.",
	},
	"packages/engine/src/device/poster-plan.ts": {
		tags: ["protection-state"],
		why: "Passes the host's isProtected callback to the poster plan; it reads no state itself.",
	},
	"packages/engine/src/recurring-local.ts": {
		tags: ["protection-state"],
		why: "Passes the host's isProtected callback to the local recurring plan; it reads no state itself.",
	},
	"packages/engine/src/recurring-local-kit.ts": {
		tags: ["protection-state"],
		why: "Test kit (not a test file by name) that defaults isProtected to not protected.",
	},
	"apps/mobile/src/auth/sign-in-secret.ts": {
		tags: ["protection-state"],
		why: "Phone sign-in asks /me/protection/keys to learn whether the account has keys (404 means none). A reader the plan's Today list does not name.",
	},
	"apps/mobile/src/auth/token-owner.ts": {
		tags: ["protection-state"],
		why: "Whose a session is: where the token's owner is not written down, an account kept as protected is not given up for another id the server names.",
	},
	"apps/mobile/src/features/entry/ProtectedIssues.tsx": {
		tags: ["protection-state"],
		why: "Offers to keep what a restored server lost only for a protected account: once protection is off there are no rows here to put it back into.",
	},
	"apps/mobile/src/features/settings/protection/useProtectionStatus.ts": {
		tags: ["protection-state"],
		why: "The phone's Settings row asks /me/protection/keys for its status. A reader the plan's Today list does not name.",
	},
	"src/lib/protection/keys-status.ts": {
		tags: ["protection-state"],
		why: "The web asks /me/protection/keys for whether the account has keys. A reader the plan's Today list does not name.",
	},
	"src/lib/protection/sign-in-secret.ts": {
		tags: ["protection-state"],
		why: "Web sign-in secret flow asks /me/protection/keys and posts the password routes. A reader the plan's Today list does not name.",
	},
	"src/lib/protection/new-key.ts": {
		tags: ["protection-state"],
		why: "The web new recovery key flow posts the /me/protection routes. It drives a change; it is not a reader of the state.",
	},
	// transportFor: the one definition and its callers, every call taking an api.
	"apps/mobile/src/data/transport.ts": {
		tags: ["transport-for"],
		why: "Defines transportFor, the one place a write chooses its transport (PR2 makes it refuse while protected).",
	},
	"apps/mobile/src/features/budget/deviceEnvelopeEdits.ts": {
		tags: ["transport-for"],
		why: "Envelope edit writes send through transportFor(device.api).",
	},
	"apps/mobile/src/features/budget/deviceMovements.ts": {
		tags: ["transport-for"],
		why: "Budget movement writes send through transportFor(device.api).",
	},
	"apps/mobile/src/features/entry/parked.ts": {
		tags: ["transport-for"],
		why: "Resolving a parked entry sends through transportFor(api).",
	},
	"apps/mobile/src/features/entry/useDeleteEntry.ts": {
		tags: ["transport-for"],
		why: "Deleting an expense sends through transportFor(api).",
	},
	"apps/mobile/src/features/entry/useDeletePending.ts": {
		tags: ["transport-for"],
		why: "Deleting a queued entry flushes through transportFor(api).",
	},
	"apps/mobile/src/features/entry/useEntrySave.ts": {
		tags: ["transport-for"],
		why: "Saving an expense sends through transportFor(api).",
	},
	"apps/mobile/src/features/entry/useOutboxFlush.ts": {
		tags: ["transport-for"],
		why: "The outbox flush hook sends through transportFor(app.api).",
	},
	"apps/mobile/src/features/recurring/deviceSettle.ts": {
		tags: ["transport-for"],
		why: "Settling a recurring expense sends through transportFor(device.api).",
	},
	"apps/mobile/src/features/recurring/deviceTemplate.ts": {
		tags: ["transport-for"],
		why: "Recurring template writes send through transportFor(device.api).",
	},
	"apps/mobile/src/features/recurring/useSettle.ts": {
		tags: ["transport-for"],
		why: "Settling from the screen flushes through transportFor(api).",
	},
	"apps/mobile/src/features/settings/categories/deviceCategories.ts": {
		tags: ["transport-for"],
		why: "Category writes send through transportFor(device.api).",
	},
	"apps/mobile/src/features/wealth/deviceWealth.ts": {
		tags: ["transport-for"],
		why: "Wealth writes send through transportFor(device.api).",
	},
};

const toTags = (m: ReadonlyMap<string, readonly Tag[]>) =>
	Object.fromEntries([...m].sort(([a], [b]) => a.localeCompare(b)));

const found = () => scan(sourceFiles(process.cwd()));

describe("tripwire: the files that reach the vault feed, openRecord, protection state and transportFor", () => {
	it("are exactly the files EXPECTED lists, each with its reason (a new path fails here: decide it on purpose)", () => {
		expect(
			toTags(found()),
			"a file reaches the vault feed, openRecord, protection state or transportFor that EXPECTED does not list, or a listed file no longer does (a rename or move of a listed file trips this too, on purpose): update EXPECTED and the plan's Paths list",
		).toEqual(
			toTags(
				new Map(
					Object.entries(EXPECTED).map(([f, e]) => [f, [...e.tags].sort()]),
				),
			),
		);
		for (const [file, { why }] of Object.entries(EXPECTED))
			expect(why.length, file).toBeGreaterThan(20);
	});

	it("the scanner finds each way of reaching a path, so a deleted pattern fails here", () => {
		const probe = (text: string) => [...scan(new Map([["f.ts", text]]))];
		const hit = (tag: Tag) => [["f.ts", [tag]]];
		expect(probe('fetch("/api/v1/vault/changes?limit=5")')).toEqual(
			hit("vault-feed"),
		);
		expect(probe("await api.vault.changes({ limit: 1 })")).toEqual(
			hit("vault-feed"),
		);
		expect(probe("await api\n\t.vault\n\t.changes({})")).toEqual(
			hit("vault-feed"),
		);
		expect(probe("pullVaultChanges(db, id, q)")).toEqual(hit("vault-feed"));
		expect(probe("readVaultChanges(tx, id, c, o)")).toEqual(hit("vault-feed"));
		expect(probe("const open = openRecord(p, find, ctx, bytes)")).toEqual(
			hit("open-record"),
		);
		expect(probe("rows.map(openRecord)")).toEqual(hit("open-record"));
		expect(probe('import { openRecord } from "@retrospend/crypto"')).toEqual(
			hit("open-record"),
		);
		for (const text of [
			"const { protectionState } = user",
			"await readProtected(api)",
			"if (isProtected(state)) return",
			'fetch("/api/v1/me/protection/keys")',
			"await api.protection.keys()",
			"await api.protection.status()",
			'code === "protected_account"',
			"case PROTECTED_ACCOUNT:",
		])
			expect(probe(text), text).toEqual(hit("protection-state"));
		expect(probe("transportFor(api)")).toEqual(hit("transport-for"));
		// A comment is not a path; a name that only contains one is not either.
		expect(probe("// openRecord, transportFor, readProtected")).toEqual([]);
		expect(probe("/* GET /vault/changes\n isProtected */")).toEqual([]);
		expect(
			probe("const reopenRecord = 1; const x = vaultChangesCount"),
		).toEqual([]);
		// Code after a comment, and a string that holds comment marks, still count.
		expect(
			probe('// note\nopenRecord(a)\nconst u = "http://x"; transportFor(api)'),
		).toEqual([["f.ts", ["open-record", "transport-for"]]]);
		// The protection search leaves the server alone, the others do not.
		expect([
			...scan(
				new Map([
					[
						"src/server/x.ts",
						"isProtected(s); readVaultChanges(); openRecord(a)",
					],
				]),
			),
		]).toEqual([["src/server/x.ts", ["open-record", "vault-feed"]]]);
	});

	it("the search reaches the tree it claims to: every listed file was read", () => {
		const files = sourceFiles(process.cwd());
		for (const file of Object.keys(EXPECTED))
			expect(files.has(file), file).toBe(true);
	});
});

// The plan's own lists (slice-k9-core.md "Today" and "Paths"), compared with
// what the search found. Each is a claim of the plan checked against the code.
describe("the plan's Paths lists against the search", () => {
	const tagsOf = (file: string) => found().get(file) ?? [];

	it("no client reads /vault/changes: only the contract, the OpenAPI text and the server reach the feed", () => {
		const readers = [...found()]
			.filter(([, tags]) => tags.includes("vault-feed"))
			.map(([file]) => file);
		expect(readers.filter((f) => f.startsWith("apps/"))).toEqual([]);
		expect(readers.filter((f) => f.startsWith("packages/engine/"))).toEqual([]);
		expect(readers.filter((f) => f.startsWith("packages/api-client/"))).toEqual(
			[],
		);
	});

	it("openRecord has three callers (crypto self-test and bench, and the phone's records) besides its definition and its export; the engine's three files only name it in comments", () => {
		const users = [...found()]
			.filter(([, tags]) => tags.includes("open-record"))
			.map(([file]) => file)
			.sort();
		expect(users).toEqual([
			"packages/crypto/src/bench.ts",
			"packages/crypto/src/format.ts",
			"packages/crypto/src/index.ts",
			"packages/crypto/src/self-test.ts",
			"packages/device-sync/src/records.ts",
		]);
		for (const file of [
			"packages/engine/src/frozen-sealed.ts",
			"packages/engine/src/close-sealed.ts",
			"packages/engine/src/month-close-records.ts",
		]) {
			const text = readFileSync(join(process.cwd(), file), "utf8");
			expect(text, file).toMatch(/openRecord/);
			expect(tagsOf(file), file).toEqual([]);
		}
	});

	it("the plan's protection state readers: all found by name, and the poster asks the phone's state owner", () => {
		for (const file of [
			"src/lib/device-engine/wiring.ts",
			"src/lib/device-engine/host.ts",
			"packages/engine/src/device/engine.ts",
			"apps/mobile/src/features/entry/send.ts",
			"apps/mobile/src/features/recurring/poster.ts",
			"apps/mobile/src/features/recurring/posterTask.android.ts",
		])
			expect(tagsOf(file), file).toContain("protection-state");
		const task = "apps/mobile/src/features/recurring/posterTask.android.ts";
		const text = readFileSync(join(process.cwd(), task), "utf8");
		expect(text).toMatch(/\brunPosterTask\(/);
		const poster = readFileSync(
			join(process.cwd(), "apps/mobile/src/features/recurring/poster.ts"),
			"utf8",
		);
		expect(poster).toMatch(/runPosterTask[\s\S]*deps\.run\(who\)/);
		expect(poster).toMatch(/await askProtection\(/);
	});

	it("transportFor has 27 call sites in 14 files plus its definition, every one taking an api", () => {
		const files = sourceFiles(process.cwd());
		const calls: string[] = [];
		for (const [file, text] of files) {
			if (!file.startsWith("apps/")) continue;
			for (const m of withoutComments(text).matchAll(
				/\btransportFor\(\s*([\w.]*)/g,
			))
				calls.push(`${file} ${m[1]}`);
		}
		const sites = calls.filter(
			(c) => !c.startsWith("apps/mobile/src/data/transport.ts"),
		);
		expect(sites).toHaveLength(27);
		expect(new Set(sites.map((c) => c.split(" ")[0])).size).toBe(14);
		for (const call of sites)
			expect(call.split(" ")[1], call).toMatch(/^(api|app\.api|device\.api)$/);
	});
});

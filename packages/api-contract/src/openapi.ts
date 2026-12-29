import { OpenAPIGenerator } from "@orpc/openapi";
import { ZodToJsonSchemaConverter } from "@orpc/zod/zod4";
import { PROBLEM_CONTENT_TYPE, problemSchema } from "./common/errors";
import {
	API_PREFIX,
	type ContractEntry,
	listContractRoutes,
} from "./common/meta";
import { moneySchema } from "./common/money";
import { isSessionScope } from "./common/scopes";
import { contract } from "./index";
import { V1_ALLOWED, V1_PUBLIC } from "./protection/v1-allowed";

type JsonObject = Record<string, unknown>;

/**
 * The contract's own version (info.version). Bump the minor for additive
 * changes and the patch for docs only; a breaking change needs /api/v2.
 * 1.1.0: x-protected-account on every operation.
 * 1.2.0: POST /me/protection/enable takes the recovery proof (recoveryAuthKey).
 * 1.3.0: PUT and DELETE /expenses/{id} and their previews take expectedUpdatedAt; 409 expense_changed.
 * 1.4.0: POST /me/protection/keys/open releases the password-opened key wraps.
 * 1.5.0: POST /auth/recovery/check, /auth/recovery/begin and /auth/recovery set a new password with the recovery key; 404 invalid_token, 400 wrong_recovery_key, 409 recovery_unavailable.
 * 1.6.0: POST /me/protection/recovery-key replaces the recovery wrap and proof (event user.recovery_key_replaced).
 * 1.7.0: POST /auth/password-reset mails a reset code and POST /auth/password-reset/code swaps it for a recovery token (recovery only).
 * 1.8.0: DELETE /categories/{id} and POST /categories/{id}/merge return an undo token and have previews; POST /categories/undo takes it back; 409 category_kind_mismatch, category_closed_month and category_income_rule.
 * 1.9.0: POST /recurring/{id}/confirm and /skip, and their previews, answer a period already posted or skipped with 409 recurring_already_posted and one not due yet with 409 recurring_not_due (both were 409 conflict).
 * 1.10.0: POST /recurring and POST /recurring/{id}/confirm take a client id (id, expenseId); confirm, skip, their previews and PATCH /recurring/{id} take expectedUpdatedAt (409 recurring_changed); confirm and skip return templateUpdatedAt.
 * 1.11.0: GET /server-info features.autoPost says whether the server's recurring auto-post is on.
 * 1.12.0: POST /recurring/{id}/confirm returns expenseUpdatedAt, the booked expense's updatedAt (null for recurring income).
 * 1.13.0: POST /recurring/{id}/confirm and its preview take auto: true, which books the period as the server's auto-post does (recurring income too, as the entry only) and refuses unless the template still pays automatically with a fixed amount; GET /server-info features.autoConfirm says the server takes it.
 * 1.14.0: accounts carry `version` (GET /accounts, the account writes' answers, the sync account row); PUT /accounts/{id}, POST /accounts/{id}/close, /reopen, /rate-type and /balance and their previews take expectedVersion, and PUT /accounts/{id} and /balance also expectedBalance, the stored balance the caller saw (409 account_changed).
 * 1.15.0: POST /transfers and its preview take fromLegId, toLegId, feeExpenseId and feeLegId, and answer `legs` (the ids of the legs written); POST /accounts/{id}/balance, /rate-type and PUT /accounts/{id} and their previews take legId and rateTypeId. All are client-made uuids: the row is written under the id, and a taken id is 409 id_taken with nothing written.
 * 1.16.0: PUT /accounts/{id} and its preview answer `legId` and `rateTypeId`, the client ids the write used (null when that row was not written); GET /server-info features.wealthWrites says the server takes the account and transfer writes a phone queues.
 * 1.17.0: categories carry `version` (GET /categories, GET /categories/{id}, the category writes' answers, the sync category row); it moves when the name, color, icon or excludeByDefault changes.
 * 1.18.0: POST /categories takes a client id (`id`, a uuid; a taken one is 409 id_taken) and `kind`, and answers an undo token; PATCH /categories/{id} takes `expectedVersion` (409 category_changed), refuses `kind` and an empty body, and answers an undo token; both have preview twins; POST /categories/undo also takes back a create or an edit; GET /server-info features.categoryWrites says the server takes these writes.
 * 1.19.0: a refused budget write adds `reason` to the problem body, the stable reason to match on (budget_no_book, budget_book_exists, budget_month_closed, budget_over_cap, budget_invalid, budget_not_found, budget_id_reused, budget_already_undone, budget_draft_open, budget_book_in_use, and budget_undo_stale for an undo whose state moved on); budget_over_cap also carries `availableMinor`. `code` and the HTTP status are what they were. GET /server-info features.budgetMoves says the server sends them.
 * 1.20.0: envelopes carry `version` (the sync envelope row, and the answers of PATCH /budget/envelopes/{envelopeId}, POST /budget/envelopes/{envelopeId}/target and POST /budget/changes/{id}/undo); it moves when the kind, target, group, order, icon, color, leftover rule, Wealth link or archive state changes, and on a rename. The target and update writes and their previews, and the undo and its preview, take `expectedVersion` (409 reason budget_envelope_changed; on the undo only for a target or an update edit); a name present in PATCH is a rename even when it equals the stored one; the undo refused because a newer edit sits on top answers reason budget_undo_newer_first (it answered budget_invalid, or budget_undo_stale from an undo token); GET /server-info features.envelopeEdits says the server takes these.
 * 1.21.0: GET /me carries `protection` ("ON" or "OFF") for the web and mobile apps' own sessions; an API key or an authorized device does not get it. Turning Advanced protection on and off: GET /me/protection/rows, POST /me/protection/on, POST and DELETE /me/protection/off/rows, POST /me/protection/off; 409 protection_rows_changed. The four writes are allowed for a protected account.
 * 1.22.0: a write sent with `Idempotency-Replay-Only: true` beside its Idempotency-Key runs nothing: it answers what the server stored for that key, or 404 idempotency_key_unknown. The detail of PUT /shared-expenses/{id}'s preview carries `updatedAt`, when the expense was last changed before the edit. GET /me/protection returns the state and every receipt (`head`, `tag`, `knows`), one for each time protection was turned off; POST /me/protection/off takes the new one. A refused turn-on, turn-off or upload of rows carries a `reason` (recovery_missing, shared_budget, wrong_state, stale, nothing_staged, rows_invalid, receipt_mismatch, receipts_full), and with rows_invalid the `rows` it is about when they are known. A write that ran out of time answers 503 `busy` with nothing stored, so it may be sent again. POST /vault/writes refuses a caller it would refuse anyway (401 unauthenticated, 403 forbidden or missing_scope, 429 rate_limited) before it reads the body, so a refused upload may end while it is still being sent; only a Content-Length over the limit (413 payload_too_large) is answered first.
 * 1.23.0: POST /me/protection/enable needs the scope account:keys, which only the phone app's own session holds: a web session is 403 missing_scope. It takes `replace`, which puts the new keys in the place of the account's current ones while protection is off.
 * 1.24.0: POST /vault/writes answers 409 vault_full for a batch that would take the account past 96 MiB of ciphertext or 400,000 records, with nothing stored; POST /me/protection/off/rows answers 409 conflict with `reason` rows_full when more rows would wait than any vault holds.
 * 1.25.0: PUT /shared-expenses/{id} and its preview take expectedUpdatedAt (409 expense_changed); GET /shared-expenses/{id} carries updatedAt. PUT /accounts/{id} and its preview may leave out `name` and `balance`, which then stay as they are; GET /server-info features.accountEdits says the server takes that. PUT /expenses/{id} answers a stale expectedUpdatedAt before a category it cannot find. GET /me/protection/rows and POST /me/protection/on answer 409 conflict with `reason` import_waiting while an import is queued, being read or waits for review. POST /me/protection/off/rows takes a picture only in the form the server stores (lossy WebP, at most 256 by 256, not animated, no metadata), else 400. POST /me/protection/off brings back at most 1,000 pictures, else 400, and runs once at a time for an account: another one meanwhile is 409 idempotency_in_progress at once. POST /me/protection/enable is 429 after 20 times in 15 minutes for one account. A right sign-in secret gives its try back in POST /me/protection/password/begin and /me/protection/keys/open, and in POST /me/protection/enable once the two-factor code passes too.
 * 1.26.0: the diagnostics of POST /feedback take `protection`, why the phone's last try to turn Advanced protection on or off stopped: names of routes, tables and codes only. Every write takes a day only in the years 1900 to 2999 (an answer still has older rows), and a currency of an account, a budget or a rule only as a code (A to Z and digits), as an expense already did; else 400.
 * 1.27.0: an envelope of GET /budget/months/{month} carries `hasLimit`: in a Limits book, whether it has a limit that month, standing or for that month only (the limit is `assigned`). POST /budget/limits sets the month to the limit typed whatever was moved in or out, `previous` is what the envelope was assigned before, and the undo token of either scope answers `limit.revert`.
 * 1.28.0: GET /server-info features.sendsEmail says whether the server can send email.
 * 1.29.0: a closed budget month keeps where each project counted in it, so POST /budget/project-routing, an archive and a combine move open months only. They and their previews answer `closedMonths`: "kept", or "changed" when a project taken out of the budget or back in has something in one. A close carries `projects` in its summary.
 * 1.30.0: the `head` of POST /me/protection/on and /me/protection/off takes `seal`, the nonce the vault's head record is sealed with, and is refused without it (400): after a vault was emptied or restored its version alone does not say which vault it is. DELETE /vault deletes every sealed record while protection is off; once it answered, no turn-on sent before it can take effect.
 * 1.31.0: POST /me/protection/on takes `format`, the form the records are sealed in, and is refused without it (400): an app that seals an older form filled the vault with records that no other app reads.
 */
export const CONTRACT_VERSION = "1.31.0";

const PROTECTION_OVERVIEW = [
	"Accounts with Advanced protection.",
	"An account with Advanced protection on can call only the operations marked `x-protected-account: { allowed: true }`. Every other operation answers 403 with the code `protected_account`. A public operation is allowed.",
	"For an account with Advanced protection on, GET /events returns only the event types that carry no personal ids or amounts, plus the bare copies of other people's shared writes. For every account, `vault.changed` events reach only callers that hold the `vault` scope.",
	"Sealed records move through GET /vault/changes and POST /vault/writes, and DELETE /vault empties the vault while protection is off. The server stores them and cannot open them.",
	"An account with protection keys changes its password with POST /me/protection/password/begin and POST /me/protection/password. POST /me/password answers 403 `protected_password` for it. A change that needs a recent sign-in answers 403 `session_not_fresh`.",
	"Turning protection on: empty the vault with DELETE /vault, read every row with GET /me/protection/rows, seal and upload them, then POST /me/protection/on with the vault's head and a digest of the rows. Turning it off: send the opened rows with POST /me/protection/off/rows, then POST /me/protection/off. Both commits happen whole or not at all; 409 `protection_rows_changed` means something moved since you looked.",
	"POST /auth/prelogin tells a client whether to derive the sign-in secret from the password before it signs in.",
	"A person who forgot the password of an account with protection keys sets a new one with the recovery key, from the link in the reset email: POST /auth/recovery/check, POST /auth/recovery/begin and POST /auth/recovery. They are public, take the token from the link, and ignore any session sent with them. An unusable link is 404 `invalid_token`, a wrong recovery key 400 `wrong_recovery_key`, and keys made before the recovery proof existed 409 `recovery_unavailable`. A successful recovery signs out every session and deletes the account's API keys.",
	"A phone has no link to open. POST /auth/password-reset mails an 8-character code (the same answer for every address), and POST /auth/password-reset/code swaps it for a recovery token that the three recovery routes accept in place of a link's token. The token opens recovery with the recovery key only, never the plain password reset. A code gets 5 tries an hour per account, and the sixth is 429.",
	"An account with protection keys makes a new recovery key with POST /me/protection/recovery-key, which needs the current sign-in secret and replaces the recovery wrap and proof together; the old recovery key stops working when it commits.",
].join("\n\n");

const PROBLEM_REF = { $ref: "#/components/schemas/Problem" };

const SECURITY_SCHEMES = {
	bearerAuth: {
		type: "http",
		scheme: "bearer",
		description:
			"A session token from sign-in or device authorization, or an API key.",
	},
	apiKeyAuth: { type: "apiKey", in: "header", name: "x-api-key" },
	cookieAuth: {
		type: "apiKey",
		in: "cookie",
		name: "better-auth.session_token",
	},
};

function problemResponse(description: string) {
	return {
		description,
		content: { [PROBLEM_CONTENT_TYPE]: { schema: PROBLEM_REF } },
	};
}

/**
 * Whether an account with Advanced protection on may call the operation: the
 * same rule the server applies (v1 middleware): it is on one of the two lists.
 */
export function isProtectedAllowed(entry: ContractEntry): boolean {
	const key = `${entry.method} ${entry.path}`;
	return Object.hasOwn(V1_ALLOWED, key) || Object.hasOwn(V1_PUBLIC, key);
}

/**
 * Error responses every operation can return, all as problem+json. They
 * replace the generator's own error bodies, which use oRPC's shape.
 */
function errorResponses(entry: ContractEntry): JsonObject {
	const base: JsonObject = {
		"400": problemResponse("Bad request or validation failed"),
		"429": problemResponse("Rate limited; see Retry-After"),
		"500": problemResponse("Server error"),
	};
	if (entry.meta.scope === "public") return base;
	return {
		...base,
		"401": problemResponse("No valid credentials"),
		"403": problemResponse(
			isProtectedAllowed(entry)
				? "Missing scope, or the API is turned off"
				: "Missing scope, the API is turned off, or the account has Advanced protection on (protected_account)",
		),
		// A sync cursor the log cannot honor (sync_reset_required); a snapshot has no cursor.
		...((entry.meta.scope === "sync" && !entry.meta.snapshot) ||
		(entry.meta.scope === "vault" && entry.method === "GET")
			? {
					"410": problemResponse(
						"The cursor is no longer valid; drop these rows and pull again from the start",
					),
				}
			: {}),
	};
}

export function decorateOperation(op: JsonObject, entry: ContractEntry) {
	const scope = entry.meta.scope;
	// A session scope is never on an API key, so that scheme is not offered.
	op.security =
		scope === "public" || !scope
			? []
			: [
					{ bearerAuth: [scope] },
					...(isSessionScope(scope) ? [] : [{ apiKeyAuth: [scope] }]),
					{ cookieAuth: [scope] },
				];
	op["x-required-scope"] = scope ?? null;
	if (entry.meta.event) op["x-event-type"] = entry.meta.event;
	// Only the boolean is published; the reasons stay internal review notes.
	op["x-protected-account"] = { allowed: isProtectedAllowed(entry) };
	const responses = (op.responses ?? {}) as JsonObject;
	for (const status of Object.keys(responses)) {
		if (Number(status) >= 400) delete responses[status];
	}
	op.responses = { ...responses, ...errorResponses(entry) };
	if (
		entry.method !== "GET" &&
		!entry.meta.previewOf &&
		!entry.meta.readsOnly &&
		// A token in the body proves it and the token is single use.
		entry.meta.publicWrite === undefined
	) {
		const params = (op.parameters ?? []) as JsonObject[];
		op.parameters = [
			...params,
			{
				name: "Idempotency-Key",
				in: "header",
				required: true,
				schema: { type: "string", maxLength: 255 },
			},
		];
	}
}

/**
 * Builds openapi.json from the contract. The output is deterministic (no
 * timestamps, stable key order) so the committed file can be diffed in CI.
 */
export async function generateOpenApiDocument() {
	const generator = new OpenAPIGenerator({
		schemaConverters: [new ZodToJsonSchemaConverter()],
	});
	const doc = (await generator.generate(contract, {
		info: {
			title: "Retrospend API",
			version: CONTRACT_VERSION,
			description: `The public Retrospend API. Errors are RFC 9457 problem+json with a stable \`code\`. Every write needs an \`Idempotency-Key\`; with \`Idempotency-Replay-Only: true\` beside it nothing runs, and the answer says what became of the write that had that key.\n\n${PROTECTION_OVERVIEW}`,
		},
		servers: [{ url: API_PREFIX }],
		commonSchemas: {
			Money: { schema: moneySchema },
			Problem: { schema: problemSchema },
		},
	})) as unknown as JsonObject;

	const components = (doc.components ?? {}) as JsonObject;
	components.securitySchemes = SECURITY_SCHEMES;
	doc.components = components;

	const paths = (doc.paths ?? {}) as Record<string, Record<string, JsonObject>>;
	for (const entry of listContractRoutes(contract)) {
		const op = entry.path
			? paths[entry.path]?.[entry.method.toLowerCase()]
			: undefined;
		if (!op) throw new Error(`No OpenAPI operation for ${entry.key.join(".")}`);
		decorateOperation(op, entry);
	}
	return doc;
}

/** Stable JSON: sorted object keys, tab indent, trailing newline. */
export function stableStringify(value: unknown): string {
	const sort = (v: unknown): unknown => {
		if (Array.isArray(v)) return v.map(sort);
		if (v && typeof v === "object") {
			return Object.fromEntries(
				Object.keys(v as JsonObject)
					.sort()
					.map((k) => [k, sort((v as JsonObject)[k])]),
			);
		}
		return v;
	};
	return `${JSON.stringify(sort(value), null, "\t")}\n`;
}

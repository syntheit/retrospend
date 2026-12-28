// A server for the sign-in tests (not a test itself): it stands in for the
// network under the app's real clients (better-auth's and API v1's), records
// every request, and finds a typed password in any of them.
import {
	ARGON2_DEFAULT,
	type Credential,
	type Primitives,
	parseCredentialText,
	toBase64Url,
} from "@retrospend/crypto";
import { type Kdf, makeCredential } from "@retrospend/crypto/client";

export const BASE = "https://srv.example";

/**
 * Who the server's one account is, as GET /me tells it now: a test changes the
 * address for an email change, or for a lie. The phone kit sets the id.
 */
export const me = {
	id: "",
	email: "",
	protection: "OFF" as "ON" | "OFF",
};
export const meAnswer = (): Answer => ({ body: { name: "Ana", ...me } });

export interface Sent {
	method: string;
	/** The whole address, the query included. */
	url: string;
	path: string;
	headers: string;
	body: string;
	/** The body as JSON, or {} for another. */
	json: Record<string, unknown>;
}

export type Answer = { status?: number; body?: unknown; token?: string };
type Handler = (request: Sent) => Answer | Response | Promise<Answer>;

export const json = (body: unknown, status = 200): Response =>
	new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});

export const problem = (status: number, code: string): Answer => ({
	status,
	body: { type: "about:blank", title: code, status, code },
});

let live: { handler: Handler; sent: Sent[] } | null = null;

/** Puts `handler` under every fetch of the app and answers the list of what it was sent. */
export function recordFetch(handler: Handler): Sent[] {
	live = { handler, sent: [] };
	return live.sent;
}

// One function for the whole file: better-auth keeps the fetch it finds when a
// client is made, so a later one would miss its requests.
const recorded = async (input: RequestInfo | URL, init?: RequestInit) => {
	if (!live) throw new Error("no server in this test");
	const { handler, sent } = live;
	const request = new Request(input, init);
	const body = await request.text();
	const headers: string[] = [];
	request.headers.forEach((value, name) => {
		headers.push(`${name}: ${value}`);
	});
	let parsed: Record<string, unknown> = {};
	try {
		parsed = JSON.parse(body);
	} catch {
		// Not JSON: the text is searched as it is.
	}
	const seen: Sent = {
		method: request.method,
		url: request.url,
		path: new URL(request.url).pathname,
		headers: headers.join("\n"),
		body,
		json: parsed,
	};
	sent.push(seen);
	const answer = await handler(seen);
	if (answer instanceof Response) return answer;
	const response = json(answer.body ?? {}, answer.status);
	if (answer.token) response.headers.set("set-auth-token", answer.token);
	return response;
};
globalThis.fetch = recorded as typeof fetch;

/** Every form a typed text could leave in, by name. */
export function formsOf(typed: string): [string, string][] {
	const texts = new Set([
		typed,
		typed.normalize("NFC"),
		typed.normalize("NFD"),
		typed.normalize("NFKC"),
	]);
	const forms: [string, string][] = [];
	for (const text of texts) {
		const bytes = Buffer.from(text, "utf8");
		const percent = encodeURIComponent(text);
		forms.push(
			["raw", text],
			["JSON", JSON.stringify(text).slice(1, -1)],
			[
				"JSON escapes",
				JSON.stringify(text)
					.slice(1, -1)
					.replace(
						/[^ -~]/g,
						(c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
					),
			],
			["URL", percent],
			["form", percent.replaceAll("%20", "+")],
			["URL, all bytes", bytes.toString("hex").replace(/../g, "%$&")],
			["hex", bytes.toString("hex")],
		);
		// Inside a longer text the same bytes read three ways, by where they start.
		for (const before of [0, 1, 2]) {
			const whole = Buffer.concat([Buffer.alloc(before), bytes]);
			const inner = whole
				.toString("base64")
				.replace(/=+$/, "")
				.slice(before === 0 ? 0 : before + 1, -1);
			forms.push(
				[`base64 +${before}`, inner],
				[
					`base64url +${before}`,
					inner.replaceAll("+", "-").replaceAll("/", "_"),
				],
			);
		}
	}
	return forms;
}

/** Where a typed text is in what was sent, whatever the form; empty when it never left. */
export function leaks(sent: readonly Sent[], typed: string): string[] {
	const found: string[] = [];
	for (const [form, text] of formsOf(typed)) {
		const wanted = text.toLowerCase();
		for (const r of sent)
			for (const part of ["url", "headers", "body"] as const)
				if (r[part].toLowerCase().includes(wanted))
					found.push(`${r.method} ${r.path} ${part}: ${form}`);
	}
	return found;
}

const PROOF_FIELDS = /password|authkey/i;
/** What was sent as a password, a proof or a new password, in order. */
export const proofsIn = (sent: readonly Sent[]): string[] =>
	sent.flatMap((r) =>
		Object.entries(r.json)
			.filter(
				([name, value]) =>
					PROOF_FIELDS.test(name) &&
					typeof value === "string" &&
					name !== "recoveryAuthKey",
			)
			.map(([name, value]) => `${r.path} ${name} ${value}`),
	);

type Row =
	| { form: "old"; typed: string }
	| { form: "argon2id"; kdf: Credential["kdf"]; secret: string }
	| { form: "keys"; kdf: Kdf; secret: string };

/**
 * One account on a server that follows the contract, as the real one does for
 * what these tests touch (services/auth/credential.ts, protection-keys/*).
 */
export class HonestServer {
	private wraps: { role: string; targetId: string; wrapped: string }[] = [];
	private publicKey = "";
	private version = 1;
	/** Sign-ins and password checks that passed. */
	passed = 0;
	deleted = false;
	/** The first enable call is told to sign in again. */
	staleSession = false;

	constructor(
		public row: Row,
		private readonly p: Primitives,
		private readonly options: {
			digest: (recoveryWrap: string) => string;
			code?: string;
		},
	) {}

	/** Prelogin's answer for an address that is not the account's: made up, the same each time. */
	private static readonly NOBODY = {
		signIn: "argon2id",
		kdf: { salt: toBase64Url(new Uint8Array(16).fill(99)), ...ARGON2_DEFAULT },
	};

	private isMine(email: unknown): boolean {
		return String(email).trim().toLowerCase() === me.email.toLowerCase();
	}

	/** What the web does at the next sign-in of an old account. */
	async moveOnTheWeb() {
		if (this.row.form !== "old") throw new Error("already moved");
		const made = await makeCredential(
			{ primitives: async () => this.p },
			this.row.typed,
		);
		this.store(made.text);
	}

	/** What a reset on the web or by an admin stores. */
	async resetTo(typed: string) {
		this.store(
			(await makeCredential({ primitives: async () => this.p }, typed)).text,
		);
		this.wraps = [];
	}

	private store(text: unknown): boolean {
		const made = typeof text === "string" ? parseCredentialText(text) : null;
		if (made) this.row = { form: "argon2id", ...made };
		return made !== null;
	}

	private takes(text: unknown): boolean {
		const right =
			this.row.form === "old"
				? text === this.row.typed
				: text === this.row.secret;
		if (right) this.passed += 1;
		return right;
	}

	handle = (r: Sent): Answer => {
		const { row } = this;
		const wrong = problem(400, "wrong_password");
		switch (`${r.method} ${r.path}`) {
			case "GET /api/v1/me":
				return meAnswer();
			case "POST /api/v1/auth/prelogin":
				if (!this.isMine(r.json.email)) return { body: HonestServer.NOBODY };
				return {
					body:
						row.form === "old"
							? { signIn: "old", kdf: null }
							: { signIn: "argon2id", kdf: row.kdf },
				};
			case "POST /api/auth/sign-in/email":
				if (!this.isMine(r.json.email) || !this.takes(r.json.password))
					return {
						status: 401,
						body: { code: "INVALID_EMAIL_OR_PASSWORD", message: "x" },
					};
				if (!this.options.code) this.staleSession = false;
				return this.options.code
					? { body: { twoFactorRedirect: true } }
					: { body: { user: { id: me.id } }, token: "bearer-1" };
			case "POST /api/auth/two-factor/verify-totp":
				if (r.json.code === this.options.code) this.staleSession = false;
				return r.json.code === this.options.code
					? { body: { user: { id: me.id } }, token: "bearer-1" }
					: { status: 401, body: { code: "INVALID_CODE", message: "x" } };
			case "POST /api/v1/me/password":
				if (row.form === "keys") return problem(403, "protected_password");
				if (!this.takes(r.json.currentPassword)) return wrong;
				return this.store(r.json.newPassword)
					? { body: { signedOut: 0 } }
					: problem(400, "bad_request");
			case "GET /api/v1/me/deletion":
				return { body: NOTHING_CHANGES };
			case "POST /api/v1/me/deletion":
				if (!this.takes(r.json.password)) return wrong;
				this.deleted = true;
				return { body: { ok: true } };
			case "GET /api/v1/me/protection":
				return { body: { state: "OFF", receipts: [], blockedBy: [] } };
			case "GET /api/v1/me/protection/keys":
				return row.form === "keys"
					? { body: this.set(row.kdf) }
					: problem(404, "not_found");
			case "POST /api/v1/me/protection/enable":
				return this.enable(r);
			case "POST /api/v1/me/protection/keys/open":
				if (row.form !== "keys") return problem(404, "not_found");
				if (!this.takes(r.json.authKey)) return wrong;
				return {
					body: {
						...this.set(row.kdf),
						publicKey: this.publicKey,
						wraps: this.wraps.filter((w) => w.role !== "ak-recovery"),
						recoveryWrapDigest: this.options.digest(this.wrap("ak-recovery")),
					},
				};
			case "POST /api/v1/me/protection/password/begin":
				if (row.form !== "keys") return problem(409, "conflict");
				if (!this.takes(r.json.currentAuthKey)) return wrong;
				return {
					body: {
						version: this.version,
						kdf: row.kdf,
						wrappedAccountKey: this.wrap("ak-password"),
					},
				};
			case "POST /api/v1/me/protection/password": {
				if (!this.takes(r.json.currentAuthKey)) return wrong;
				this.row = {
					form: "keys",
					kdf: r.json.kdf as Kdf,
					secret: r.json.newAuthKey as string,
				};
				this.wraps = this.wraps.map((w) =>
					w.role === "ak-password"
						? { ...w, wrapped: r.json.wrappedAccountKey as string }
						: w,
				);
				this.version += 1;
				return { body: { version: this.version, signedOut: 0 } };
			}
			default:
				return problem(404, "not_found");
		}
	};

	private enable(r: Sent): Answer {
		if (this.row.form === "old") return problem(409, "account_not_moved");
		if (this.staleSession) {
			this.staleSession = false;
			return problem(403, "session_not_fresh");
		}
		if (this.row.form === "keys") return problem(409, "conflict");
		if (!this.takes(r.json.currentPassword))
			return problem(400, "wrong_password");
		this.row = {
			form: "keys",
			kdf: r.json.kdf as Kdf,
			secret: r.json.authKey as string,
		};
		this.wraps = r.json.wraps as typeof this.wraps;
		this.publicKey = r.json.publicKey as string;
		return { body: { version: 1, createdAt: SET_MADE, signedOut: 0 } };
	}

	private set(kdf: Kdf) {
		return { version: this.version, createdAt: SET_MADE, kdf };
	}

	private wrap(role: string): string {
		return this.wraps.find((w) => w.role === role)?.wrapped ?? "";
	}
}

const SET_MADE = "2026-12-24T10:00:00.000Z";

export const NOTHING_CHANGES = {
	projectsToTransfer: [],
	projectsToDelete: [],
	settlementsToAutoConfirm: 0,
	settlementsToCancel: 0,
	verificationsToAutoAccept: 0,
	sharedTransactionsToAnonymize: 0,
};

export const saltOf = (byte: number) =>
	toBase64Url(new Uint8Array(16).fill(byte));

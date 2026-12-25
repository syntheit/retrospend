// The accounts that still sign in with the typed password, and the only file of
// the web that sends typed text. It goes in two requests: the sign-in of an
// account prelogin calls `old`, and the move, which stores that same password
// in the derived form right after. A signed-in prompt of such an account moves
// it first and then sends the secret like any other. When no account is left in
// the old form, this file goes with the server's half (profile.moveSignIn).
import type { AppRouter } from "~/server/api/root";
import type { AuthResult } from "./password";
import {
	defaults,
	flowPorts,
	REQUEST_TIMEOUT_MS,
	SignInSecretError,
	type WebDeps,
	webPrimitives,
	withCore,
} from "./sign-in-secret";

/** How the two requests leave; the tests pass their own. */
export interface OldAccountSender {
	signIn(email: string, typed: string): Promise<AuthResult>;
	/** Rejects with the tRPC error of a refusal. */
	move(typed: string, credential: string): Promise<void>;
}

const browserSender: OldAccountSender = {
	signIn: async (email, typed) => {
		const { authClient } = await import("~/lib/auth-client");
		return authClient.signIn.email({ email, password: typed });
	},
	// A client of its own: the app's logs its calls while developing.
	move: async (typed, credential) => {
		const [{ createTRPCClient, httpLink }, { default: transformer }] =
			await Promise.all([import("@trpc/client"), import("superjson")]);
		const client = createTRPCClient<AppRouter>({
			links: [httpLink({ transformer, url: "/api/trpc" })],
		});
		await client.profile.moveSignIn.mutate(
			{ currentPassword: typed, newPassword: credential },
			{ signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
		);
	},
};

export type OldAccountDeps = WebDeps & { old?: OldAccountSender };

export const signInOldAccount = (
	email: string,
	typed: string,
	deps: OldAccountDeps = {},
): Promise<AuthResult> => (deps.old ?? browserSender).signIn(email, typed);

/** What a refused move means. Its only plain BAD_REQUEST is the wrong password. */
function moveRefusal(
	error: unknown,
): "moved" | "wrongPassword" | "rateLimited" | "unavailable" {
	const data = (error as { data?: Record<string, unknown> | null } | null)
		?.data;
	// It has moved, or has keys by now.
	if (data?.code === "CONFLICT" || data?.code === "FORBIDDEN") return "moved";
	if (data?.code === "TOO_MANY_REQUESTS") return "rateLimited";
	return data?.code === "BAD_REQUEST" && data.problem !== "credential_mismatch"
		? "wrongPassword"
		: "unavailable";
}

/**
 * Moves the signed-in account to the derived form: a fresh salt, derived twice
 * and compared, then sent with the typed password, which the server checks
 * first. Answers the new secret, or null when the account moved meanwhile
 * (another tab), and the caller asks prelogin again. Throws SignInSecretError.
 */
export function moveOldAccount(
	email: string,
	typed: string,
	deps: OldAccountDeps = {},
): Promise<string | null> {
	return withCore(async (core) => {
		const ports = flowPorts(core, { ...defaults(), ...deps }, email);
		const made = await core.makeCredential(ports, typed);
		try {
			await (deps.old ?? browserSender).move(typed, made.text);
		} catch (error) {
			const why = moveRefusal(error);
			if (why === "moved") return null;
			throw new SignInSecretError(why);
		}
		await core.recordSignedIn(ports.records, made.salt);
		return made.secret;
	});
}

/** How long a finished sign-in waits for the library to load, and then for the move's answer. */
export const MOVE_WAIT_MS = 3_000;

/**
 * The move after a sign-in: it never stops one. A failure is silent, and the
 * next sign-in tries again. Only the two waits on the network are limited: the
 * derivation between them ends by itself, however slow the browser is.
 */
export function moveAfterSignIn(
	email: string,
	typed: string,
	deps: OldAccountDeps = {},
): Promise<void> {
	return new Promise((goOn) => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const stop = () => clearTimeout(timer);
		const wait = () => {
			stop();
			timer = setTimeout(goOn, MOVE_WAIT_MS);
		};
		const sender = deps.old ?? browserSender;
		wait();
		moveOldAccount(email, typed, {
			...deps,
			primitives: async () => {
				const p = await (deps.primitives ?? webPrimitives)();
				stop();
				return p;
			},
			old: {
				...sender,
				move: (password, credential) => {
					wait();
					return sender.move(password, credential);
				},
			},
		})
			.catch(() => null)
			.finally(() => {
				stop();
				goOn();
			});
	});
}

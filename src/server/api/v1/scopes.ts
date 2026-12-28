import {
	isSessionScope,
	MOBILE_SCOPES,
	parseScopeList,
	type RouteScope,
	SCOPES,
	type Scope,
	type SessionScope,
} from "@retrospend/api-contract/common";

/**
 * What kind of credential the caller holds. It comes from the session row,
 * not from the transport: a mobile or device token sent as a cookie is
 * still that token, with its stored scopes.
 */
export type PrincipalKind = "web" | "mobile" | "device" | "apiKey";

/** The client id stamped on sessions the Expo app signs in. */
export const MOBILE_CLIENT_ID = "retrospend-mobile";

/** The Expo app's deep-link scheme, also its Origin. */
export const MOBILE_ORIGIN = "retrospend://";

/** What a device or API key gets when it asks for nothing. */
export const DEFAULT_TOKEN_SCOPES: readonly Scope[] = ["read"];

/** session.scopes is VARCHAR(255); a longer request is refused, never truncated. */
export const MAX_SCOPE_LIST_LENGTH = 255;

/** Space-separated, as stored on session.scopes and sent by OAuth clients. */
export function formatScopeList(scopes: readonly Scope[]): string {
	return scopes.join(" ");
}

/**
 * Whether a request comes from the Expo app: its client sends
 * `expo-origin`, and the expo plugin copies that into Origin.
 */
export function isMobileAppRequest(headers: Headers | undefined): boolean {
	if (!headers) return false;
	return (
		headers.has("expo-origin") ||
		(headers.get("origin") ?? "").startsWith(MOBILE_ORIGIN)
	);
}

/**
 * Scopes of an API key from its plugin `permissions` ({"scopes": [...]}).
 * Anything unknown is dropped, so a hand-edited row cannot grant more.
 */
export function apiKeyScopes(
	permissions: Record<string, string[]> | null | undefined,
): Scope[] {
	return parseScopeList((permissions?.scopes ?? []).join(" ")).scopes;
}

/**
 * The kind of a session from its stamped client id. Mobile and device
 * sessions are stamped when they are made; an unstamped session is the web
 * app's and only ever valid as its cookie.
 */
export function sessionKind(
	clientId: string | null,
): Exclude<PrincipalKind, "apiKey"> {
	if (clientId === MOBILE_CLIENT_ID) return "mobile";
	if (clientId) return "device";
	return "web";
}

/**
 * The scopes a principal can use on this request.
 * - Stored scopes (mobile, device, API key) win, whatever the transport.
 * - An unscoped web or mobile session gets every scope; anything else
 *   nothing.
 * `admin` is dropped unless the user has the admin role today, so a token
 * minted while an admin keeps no admin power after a demotion.
 */
export function effectiveScopes(input: {
	kind: PrincipalKind;
	granted: readonly Scope[] | null;
	role: string;
}): Scope[] {
	const base =
		input.granted ??
		(input.kind === "web"
			? SCOPES
			: input.kind === "mobile"
				? MOBILE_SCOPES
				: []);
	return base.filter((s) => s !== "admin" || input.role === "ADMIN");
}

/**
 * What a device may get when this user approves it: the scopes it asked
 * for (read when it asked for none), never more than the approver's own
 * web session could use.
 */
export function capDeviceScopes(requested: string | undefined, role: string) {
	const asked = parseScopeList(requested).scopes;
	const allowed = effectiveScopes({ kind: "web", granted: null, role });
	const capped = (asked.length > 0 ? asked : DEFAULT_TOKEN_SCOPES).filter((s) =>
		allowed.includes(s),
	);
	return capped.length > 0 ? capped : [...DEFAULT_TOKEN_SCOPES];
}

/** `public` needs nothing; any other token scope must be held. */
export function hasScope(
	scopes: readonly Scope[],
	required: Exclude<RouteScope, SessionScope>,
) {
	return required === "public" || scopes.includes(required);
}

/** What a mobile session stores to hold `vault`. */
const VAULT_MOBILE_NEEDS: readonly Scope[] = [
	"read",
	"write:expenses",
	"write:money",
];

/** The session-only scopes of account security: all a web session holds. */
const ACCOUNT_SESSION_SCOPES: readonly SessionScope[] = [
	"account:delete",
	"account:security",
];

/**
 * The session-only scopes a principal holds. Only the web app's own cookie
 * session and the Expo app's session have the account ones, never a device
 * session or an API key, whatever their stored scopes say. A mobile session
 * with narrowed stored scopes keeps them only with `write:settings`, since
 * deleting the account is at least as sensitive as changing settings.
 *
 * `account:keys` (making Advanced protection keys) goes to a mobile session
 * that holds the account ones, and never to a web session: a page the server
 * serves must not make the keys that keep the server out.
 *
 * `sync` (every column of the caller's own rows, for an app's local copy)
 * goes to mobile sessions with `read` stored (any client that identifies as
 * the mobile app at sign-in, as with the account scopes). It reaches only that
 * user's own rows. A device session, API key or personal token never gets it,
 * so a `read` token cannot pull the raw rows. A web session does not get it
 * either: only the web's own engine reads with it, which no release build has
 * (NEXT_PUBLIC_DEV_DEVICE_ENGINE), so a stolen cookie is no copy of the ledger's
 * tables.
 *
 * `vault` (a protected account's sealed records, and turning protection on and
 * off) goes to a mobile session only, with `read`, `write:expenses` and
 * `write:money` stored: a phone narrowed below what it needs to keep a ledger
 * has no business holding a copy of the vault. A web session has no keys to
 * open or seal a record with. Device sessions and API keys never get it.
 */
export function sessionScopesOf(input: {
	kind: PrincipalKind;
	granted: readonly Scope[] | null;
}): SessionScope[] {
	if (input.kind === "web")
		return process.env.NEXT_PUBLIC_DEV_DEVICE_ENGINE === "1"
			? [...ACCOUNT_SESSION_SCOPES, "sync"]
			: [...ACCOUNT_SESSION_SCOPES];
	if (input.kind !== "mobile") return [];
	const held: SessionScope[] = [];
	if (input.granted?.includes("write:settings"))
		held.push(...ACCOUNT_SESSION_SCOPES, "account:keys");
	if (input.granted?.includes("read")) held.push("sync");
	if (VAULT_MOBILE_NEEDS.every((scope) => input.granted?.includes(scope)))
		held.push("vault");
	return held;
}

/** Whether the principal may call a route that needs `required`. */
export function mayCall(
	principal: {
		scopes: readonly Scope[];
		sessionScopes: readonly SessionScope[];
	},
	required: RouteScope,
) {
	return isSessionScope(required)
		? principal.sessionScopes.includes(required)
		: hasScope(principal.scopes, required);
}

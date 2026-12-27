import { APIError } from "better-auth/api";

/**
 * Every route of better-auth and its plugins that this server answers. The
 * library adds routes with its versions and plugins, some of which write around
 * our own services or hand out what no client asks for, so the list says what is
 * open and everything else is not found (open-routes.pg.test.ts walks the
 * library's own table). A route goes here with the client that calls it.
 *
 * Closed on purpose, among others: password change, reset and check (our
 * services own the hash, its key set and the counted tries), /update-user and
 * /update-session (they write around the profile and scope rules), the session
 * list and the revoke routes (the list answers raw tokens; /me/sessions is
 * ours), and /api-key/* (POST /tokens asks which scopes and checks them).
 */
export const OPEN_ROUTES: ReadonlySet<string> = new Set([
	// The web app and the phone apps.
	"GET /get-session",
	"POST /sign-in/email",
	"POST /sign-out",
	"POST /two-factor/verify-totp",
	"POST /two-factor/verify-backup-code",
	// The web app's sign-up and security settings.
	"POST /sign-up/email",
	"POST /two-factor/enable",
	"POST /two-factor/disable",
	"POST /two-factor/generate-backup-codes",
	// Device sign-in: the client's two calls, and the web page that answers them.
	"POST /device/code",
	"POST /device/token",
	"GET /device",
	"POST /device/approve",
	"POST /device/deny",
]);

/**
 * Refuses a request to a route that is not open. `path` is the route's own, with
 * its placeholders. A call in process has no request and is the server's own.
 */
export function refuseClosedRoute(ctx: {
	request?: Request;
	path?: string;
}): void {
	if (ctx.request && !OPEN_ROUTES.has(`${ctx.request.method} ${ctx.path}`))
		throw new APIError("NOT_FOUND");
}

/**
 * Calls a route handler the way Next calls it. A handler in src/app/api never
 * gets a plain Request: Next wraps its NextRequest in a Proxy, in `next dev`
 * and in a production build alike, and what reads the object's private state
 * (`new Request(request, ...)`) throws on it. A test that passes its own
 * Request does not see that, so v1 tests go through here. The wrapping is done
 * by Next's own compiled runtime, the file a build runs, not by a copy of it.
 */
import "next/dist/server/node-environment-baseline";
import { createRequire } from "node:module";
import type * as AppRoute from "next/dist/server/route-modules/app-route/module";
import { NextRequest } from "next/server";

export type NextRuntime = "prod" | "dev";

const require = createRequire(import.meta.url);

/** Next patches the global fetch at the first request; a test's own fetch stays as it is. */
(globalThis as Record<symbol, unknown>)[Symbol.for("next-patch")] = true;

const METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

function nextRequestOf(request: Request): NextRequest {
	// Next leaves the body out of a request that was already aborted.
	const body = request.signal.aborted ? null : request.body;
	return new NextRequest(request.url, {
		method: request.method,
		headers: request.headers,
		signal: request.signal,
		...(body ? { body, duplex: "half" } : {}),
	});
}

export function throughNext(
	handler: (request: Request) => Promise<Response>,
	runtime: NextRuntime = "prod",
): (request: Request) => Promise<Response> {
	const { AppRouteRouteModule } = require(
		`next/dist/compiled/next-server/app-route-turbo.runtime.${runtime}.js`,
	) as typeof AppRoute;
	type Options = ConstructorParameters<typeof AppRouteRouteModule>[0];
	type Context = Parameters<
		InstanceType<typeof AppRouteRouteModule>["handle"]
	>[1];
	const route = new AppRouteRouteModule({
		definition: {
			kind: "APP_ROUTE",
			page: "/api/v1/[...path]/route",
			pathname: "/api/v1/[...path]",
			filename: "route",
			bundlePath: "app/api/v1/[...path]/route",
		},
		distDir: "",
		relativeProjectDir: "",
		resolvedPagePath: "src/app/api/v1/[...path]/route.ts",
		nextConfigOutput: "standalone",
		userland: () => Object.fromEntries(METHODS.map((m) => [m, handler])),
	} as unknown as Options);
	return (request) =>
		route.handle(nextRequestOf(request), {
			params: {},
			renderOpts: { experimental: {}, supportsDynamicResponse: true },
			previewProps: {},
			sharedContext: { buildId: "test", deploymentId: "" },
		} as unknown as Context);
}

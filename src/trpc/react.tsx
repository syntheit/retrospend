"use client";

import { createRetrospendClient } from "@retrospend/api-client";
import { ApiProvider } from "@retrospend/api-client/react";
import { type QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createTRPCReact } from "@trpc/react-query";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import type { AppRouter } from "~/server/api/root";
import { appLinks, browserTimeZone } from "./links";
import { createQueryClient } from "./query-client";

let clientQueryClientSingleton: QueryClient | undefined;
const getQueryClient = () => {
	if (typeof window === "undefined") {
		// Server: always make a new query client
		return createQueryClient();
	}
	// Browser: use singleton pattern to keep the same query client
	clientQueryClientSingleton ??= createQueryClient();

	return clientQueryClientSingleton;
};

export const api = createTRPCReact<AppRouter>();

/**
 * Inference helper for inputs.
 *
 * @example type HelloInput = RouterInputs['example']['hello']
 */
export type RouterInputs = inferRouterInputs<AppRouter>;

/**
 * Inference helper for outputs.
 *
 * @example type HelloOutput = RouterOutputs['example']['hello']
 */
export type RouterOutputs = inferRouterOutputs<AppRouter>;

function TRPCProviderInner(props: {
	children: React.ReactNode;
	queryClient: QueryClient;
}) {
	const _router = useRouter();
	const { queryClient } = props;

	// Server components read the zone from this cookie (no tRPC header there).
	useEffect(() => {
		const timeZone = browserTimeZone();
		if (!timeZone) return;
		document.cookie = `tz=${encodeURIComponent(timeZone)}; path=/; max-age=31536000; samesite=lax`;
	}, []);

	const [trpcClient] = useState(() =>
		api.createClient({
			links: appLinks({ url: `${getBaseUrl()}/api/trpc` }),
		}),
	);

	// The same-origin /api/v1 client: the browser's session cookie signs it in.
	// ApiProvider invalidates v1 queries by event type after each v1 mutation.
	const [v1Client] = useState(() =>
		createRetrospendClient({
			baseUrl: getBaseUrl(),
			authHeaders: (): Record<string, string> => {
				const timeZone = browserTimeZone();
				return timeZone ? { "x-timezone": timeZone } : {};
			},
		}),
	);

	return (
		<api.Provider client={trpcClient} queryClient={queryClient}>
			<ApiProvider client={v1Client}>{props.children}</ApiProvider>
		</api.Provider>
	);
}

export function TRPCReactProvider(props: { children: React.ReactNode }) {
	// One client for both providers. On the server getQueryClient() returns a
	// new client per call, and tRPC hooks read the client given to api.Provider
	// while HydrationBoundary fills the one from QueryClientProvider. Two
	// clients meant SSR never saw the hydrated data and rendered loading
	// states the browser then rendered with data (React hydration error 418).
	const [queryClient] = useState(getQueryClient);

	return (
		<QueryClientProvider client={queryClient}>
			<TRPCProviderInner queryClient={queryClient}>
				{props.children}
			</TRPCProviderInner>
		</QueryClientProvider>
	);
}

function getBaseUrl() {
	if (typeof window !== "undefined") return window.location.origin;
	if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
	return `http://localhost:${process.env.PORT ?? 3000}`;
}

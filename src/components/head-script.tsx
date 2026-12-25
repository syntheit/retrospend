"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => undefined;

/**
 * An inline script that runs before hydration, rendered by the server only.
 * Where the browser renders the layout itself (a page that calls notFound()),
 * React would create the element from strings, which Trusted Types refuses,
 * and a script made that way does not run anyway.
 */
export function HeadScript({ nonce, code }: { nonce?: string; code: string }) {
	// True on the server and while hydrating it, false in any other render.
	const fromServer = useSyncExternalStore(
		subscribe,
		() => false,
		() => true,
	);
	// A text child, not dangerouslySetInnerHTML: React reads that back through
	// innerHTML as it hydrates in development.
	return fromServer ? <script nonce={nonce}>{code}</script> : null;
}

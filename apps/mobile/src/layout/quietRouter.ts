import { router, unboundRouter } from "expo-router/build/global-state/router";

// expo-router's global router throws while no navigator holds it, and a press
// or a timer at that moment ends the app. It can be left so for good: when
// Android replaces the activity, the new root binds the router and the old one
// unbinds it afterwards. The manifest keeps the activity through the changes
// it names (plugins/with-android-config-changes); it is still replaced for a
// change of language or layout direction, mobile network codes, with "Don't
// keep activities" on, and when the system reclaims the activity of a running
// process. So an unbound router does nothing, here and nowhere else.
const nothing = () => undefined;
const never = () => false;
const quiet = Object.fromEntries(
	Object.keys(unboundRouter)
		// The one call that works unbound.
		.filter((name) => name !== "setTransitionMode")
		.map((name) => [
			name,
			name === "canGoBack" || name === "canDismiss" ? never : nothing,
		]),
);

// `unboundRouter` is what an unbind puts back; `router` holds its own copy of
// it until the first bind.
Object.assign(unboundRouter, quiet);
Object.assign(router, quiet);

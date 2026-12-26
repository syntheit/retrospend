import { router } from "expo-router";
import {
	router as held,
	unboundRouter,
} from "expo-router/build/global-state/router";
import "./quietRouter";

// No navigator is mounted in this test, which is the state after Android
// replaced the activity: a press then threw and ended the app.
it("does nothing on a press with no router, and can go nowhere", () => {
	for (const press of [
		() => router.push("/settings"),
		() => router.navigate("/budget"),
		() => router.replace("/"),
		() => router.back(),
		() => router.prefetch("/wealth"),
		() => router.setParams({ a: "b" }),
		() => router.dismissAll(),
	])
		expect(press).not.toThrow();
	expect(router.canGoBack()).toBe(false);
});

it("stays quiet after a navigator lets the router go", () => {
	Object.assign(held, { push: () => "bound" });
	// What expo-router's bridge does when its root unmounts.
	Object.assign(held, unboundRouter);
	expect(() => router.push("/settings")).not.toThrow();
});

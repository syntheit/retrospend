/**
 * For a navigation that runs on its own (a timer, a push tap): expo-router's
 * global router throws while no navigator is mounted, which on a timer ends
 * the app. That one error is dropped with the navigation; presses need none of
 * this, since what was pressed is on a mounted screen.
 */
export function ifRouter(go: () => void): void {
	try {
		go();
	} catch (error) {
		const gone =
			error instanceof Error &&
			error.message.includes("imperative router is unavailable");
		if (!gone) throw error;
	}
}

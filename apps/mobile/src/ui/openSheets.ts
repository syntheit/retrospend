// How many sheets are up, for what must not open over one (ui/Sheet counts).
let open = 0;
const listeners = new Set<() => void>();

function move(by: 1 | -1) {
	open += by;
	for (const tell of [...listeners]) tell();
}

/** Counts a sheet until the returned function is called. */
export function holdSheet(): () => void {
	move(1);
	return () => move(-1);
}

export const sheetsOpen = (): number => open;

export function subscribeSheets(tell: () => void): () => void {
	listeners.add(tell);
	return () => {
		listeners.delete(tell);
	};
}

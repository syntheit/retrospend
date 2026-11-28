import type { RetrospendClient } from "@retrospend/api-client";
import { world } from "./harness";

// The fixtures of the press-level tests of the category sheets (not a test
// itself): the server's calls as jest functions, the device's writes as the
// engine hands them out, and the switches. Import `./harness` first.

export const GIFTS = "6f1d1c1e-5b0e-4f5c-9c33-0a4a1c0f8a11";
export const network = () => new Error("Network request failed");

/** What a category list answers: version, and everything the sheet reads. */
export const listedCategory = (over: Record<string, unknown> = {}) => ({
	id: GIFTS,
	name: "Gifts",
	color: "pink",
	icon: null,
	kind: "expense",
	tone: 1,
	excludeByDefault: false,
	expenseCount: 2,
	version: 4,
	...over,
});

/** What the device books for a category write. */
const booked = (version: number) => ({
	bookedAt: 1,
	changes: [],
	changed: [],
	base: null,
	categoryBase: { version },
});

export interface CategoryKitOptions {
	/** EXPO_PUBLIC_DEV_DEVICE_ENGINE: an engine runs for this client. */
	dev?: boolean;
	/** features.categoryWrites of the server. */
	server?: boolean;
	/** The version the device's own copy has. */
	deviceVersion?: number;
}

/**
 * Sets the world up: the api, the device (or none) and the switches.
 * `mockWrites` is the jest.fn the test's `@/data/deviceWrites` mock returns.
 */
export function categoryKit(
	mockWrites: jest.Mock,
	{ dev = true, server = true, deviceVersion = 4 }: CategoryKitOptions = {},
) {
	const categories = {
		create: jest.fn(async (..._a: unknown[]) => ({
			undo: "tok-create",
			version: 0,
		})),
		update: jest.fn(async (..._a: unknown[]) => ({
			undo: "tok-update",
			version: 5,
		})),
		undo: jest.fn(async (..._a: unknown[]) => ({ result: {}, redo: null })),
		previewUpdate: jest.fn(async (..._a: unknown[]) => ({
			changes: [],
			unchanged: [],
			unavailable: [],
		})),
	};
	const platform = {
		serverInfo: jest.fn(async (..._a: unknown[]) => ({
			features: { categoryWrites: server },
		})),
	};
	const writes = {
		book: jest.fn(async (..._a: unknown[]) => booked(deviceVersion)),
		comparePreview: jest.fn(async (..._a: unknown[]) => undefined),
		refresh: jest.fn(async () => undefined),
		pullsBegun: () => 1,
		absentSince: jest.fn(async (..._a: unknown[]) => false),
		storedCategory: jest.fn(async (..._a: unknown[]) => ({
			version: deviceVersion,
		})),
		categoryRefusal: jest.fn(async (..._a: unknown[]) => null as string | null),
		overlayCategories: jest.fn(async (..._a: unknown[]) => null as unknown),
		chainOnCategory: jest.fn(async (..._a: unknown[]) => [] as string[]),
		categoryHeld: jest.fn(async (..._a: unknown[]) => false),
	};
	world.api = { categories, platform } as unknown as RetrospendClient;
	mockWrites.mockReturnValue(dev ? writes : null);
	return { categories, platform, writes, outbox: world.local.outbox };
}

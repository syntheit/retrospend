import type { RetrospendClient } from "@retrospend/api-client";
import { flush, renderHook, world } from "../../../../test/harness";
import { categoryWritesOn } from "./categoryFlag";
import { useCategoryDevice } from "./useCategoryDevice";

// A category sheet queues only when the dev flag (an engine runs for this
// client) and the server's categoryWrites are both on, asked afresh on each
// opening; anything missing and it writes online as ever.
const mockWrites = jest.fn();
jest.mock("@/data/deviceWrites", () => ({ deviceWrites: () => mockWrites() }));

const info = (features: Record<string, boolean>, down = false) =>
	({
		platform: {
			serverInfo: jest.fn(async () => {
				if (down) throw new Error("Network request failed");
				return { features };
			}),
		},
	}) as unknown as RetrospendClient & { platform: { serverInfo: jest.Mock } };

beforeEach(() => {
	mockWrites.mockReset().mockReturnValue({});
});

describe("useCategoryDevice", () => {
	it("is a device only with the dev flag and the server's word", async () => {
		world.api = info({ categoryWrites: true });
		const { result } = await renderHook(() => useCategoryDevice(true));
		await flush();
		expect(result.current).toMatchObject({ categoryWrites: true });
		expect(result.current?.outbox).toBe(world.local.outbox);
	});

	it("is null when the server does not say it takes them, and wealthWrites is not its word", async () => {
		world.api = info({ categoryWrites: false, wealthWrites: true });
		const { result } = await renderHook(() => useCategoryDevice(true));
		await flush();
		expect(result.current).toBeNull();
	});

	it("is null with the dev flag off, and the server is not even asked", async () => {
		mockWrites.mockReturnValue(null);
		const api = info({ categoryWrites: true });
		world.api = api;
		const { result } = await renderHook(() => useCategoryDevice(true));
		await flush();
		expect(result.current).toBeNull();
		expect(api.platform.serverInfo).not.toHaveBeenCalled();
	});

	it("asks nothing while the sheet is closed", async () => {
		const api = info({ categoryWrites: true });
		world.api = api;
		const { result } = await renderHook(() => useCategoryDevice(false));
		await flush();
		expect(result.current).toBeNull();
		expect(api.platform.serverInfo).not.toHaveBeenCalled();
	});

	it("offline, reads the server's last word from the cache, and is off when it never said", async () => {
		world.api = info({}, true);
		const never = await renderHook(() => useCategoryDevice(true));
		await flush();
		expect(never.result.current).toBeNull();
		never.unmount();
		await categoryWritesOn(info({ categoryWrites: true }), world.local.cache);
		world.api = info({}, true);
		const cached = await renderHook(() => useCategoryDevice(true));
		await flush();
		expect(cached.result.current).not.toBeNull();
	});

	it("a late cache never overrides the server's answer, and an opening forgets the one before", async () => {
		let release: () => void = () => undefined;
		jest.spyOn(world.local.cache, "read").mockImplementation(
			() =>
				new Promise((resolve) => {
					release = () => resolve({ data: true });
				}) as never,
		);
		world.api = info({ categoryWrites: false });
		const { result } = await renderHook(() => useCategoryDevice(true));
		await flush();
		release();
		await flush();
		expect(result.current).toBeNull();
	});

	it("forgets what an earlier opening heard", async () => {
		world.api = info({ categoryWrites: true });
		const { result, rerender } = await renderHook<
			ReturnType<typeof useCategoryDevice>,
			boolean
		>((open) => useCategoryDevice(open), true);
		await flush();
		expect(result.current).not.toBeNull();
		await rerender(false);
		expect(result.current).toBeNull();
		world.api = info({ categoryWrites: false });
		await rerender(true);
		await flush();
		expect(result.current).toBeNull();
	});
});

import {
	compareVersions,
	initialServerAddress,
	normalizeServerUrl,
	probeServer,
	type ServerInfo,
	serverAutoConfirm,
	serverAutoPost,
	serverBudgetMoves,
	serverCategoryWrites,
} from "./server-info";

const INFO: ServerInfo = {
	name: "Retrospend",
	version: "0.5.0",
	apiVersion: "v1",
	minClientVersion: "0.1.0",
	features: {},
	auth: { methods: ["password", "totp", "bearer"], signUp: "inviteOnly" },
	push: { transports: ["unifiedpush"] },
};

function fakeFetch(respond: () => Promise<Response>) {
	const calls: string[] = [];
	const impl = ((url: string) => {
		calls.push(url);
		return respond();
	}) as unknown as typeof fetch;
	return { impl, calls };
}

const json = (body: unknown, status = 200) =>
	Promise.resolve(
		new Response(JSON.stringify(body), {
			status,
			headers: { "Content-Type": "application/json" },
		}),
	);

describe("normalizeServerUrl", () => {
	it.each([
		["retrospend.app", "https://retrospend.app"],
		["  retrospend.app/  ", "https://retrospend.app"],
		["https://retrospend.app/", "https://retrospend.app"],
		["http://192.168.1.20:2997", "http://192.168.1.20:2997"],
		["https://home.example/retrospend//", "https://home.example/retrospend"],
		["https://retrospend.app/?x=1#y", "https://retrospend.app"],
		["HTTPS://Retrospend.App", "https://retrospend.app"],
	])("%s -> %s", (input, expected) => {
		expect(normalizeServerUrl(input)).toBe(expected);
	});

	it.each(["", "   ", "ftp://retrospend.app", "https://", "not a host"])(
		"rejects %j",
		(input) => {
			expect(normalizeServerUrl(input)).toBeNull();
		},
	);
});

describe("compareVersions", () => {
	it.each([
		["0.10.0", "0.9.3", 1],
		["0.1.0", "0.1.0", 0],
		["0.1", "0.1.0", 0],
		["1.2.3-beta.1", "1.2.3", 0],
		["0.4.5", "1.0.0", -1],
	])("%s vs %s is %d", (a, b, expected) => {
		expect(compareVersions(a, b)).toBe(expected);
	});
});

describe("probeServer", () => {
	it("asks the v1 server-info route and returns the base URL", async () => {
		const { impl, calls } = fakeFetch(() => json(INFO));
		await expect(probeServer("retrospend.app", "0.1.0", impl)).resolves.toEqual(
			{
				ok: true,
				baseUrl: "https://retrospend.app",
				insecure: false,
				info: INFO,
			},
		);
		expect(calls).toEqual(["https://retrospend.app/api/v1/server-info"]);
	});

	it("accepts plain http but flags it as insecure", async () => {
		const { impl } = fakeFetch(() => json(INFO));
		await expect(
			probeServer("http://192.168.1.20:2997", "0.1.0", impl),
		).resolves.toMatchObject({
			ok: true,
			baseUrl: "http://192.168.1.20:2997",
			insecure: true,
		});
	});

	it("times out a server that sends headers and then stalls the body", async () => {
		jest.useFakeTimers();
		try {
			const impl = ((_url: string, init: RequestInit) =>
				Promise.resolve({
					ok: true,
					text: () =>
						new Promise((_resolve, reject) => {
							init.signal?.addEventListener("abort", () =>
								reject(new DOMException("aborted", "AbortError")),
							);
						}),
				})) as unknown as typeof fetch;
			const probe = probeServer("retrospend.app", "0.1.0", impl);
			await jest.advanceTimersByTimeAsync(10_000);
			await expect(probe).resolves.toEqual({
				ok: false,
				reason: "unreachable",
			});
		} finally {
			jest.useRealTimers();
		}
	});

	it("does not fetch an invalid address", async () => {
		const { impl, calls } = fakeFetch(() => json(INFO));
		await expect(probeServer("ftp://x", "0.1.0", impl)).resolves.toEqual({
			ok: false,
			reason: "invalidUrl",
		});
		expect(calls).toEqual([]);
	});

	it("reports a network failure as unreachable", async () => {
		const { impl } = fakeFetch(() => Promise.reject(new TypeError("offline")));
		await expect(probeServer("retrospend.app", "0.1.0", impl)).resolves.toEqual(
			{ ok: false, reason: "unreachable" },
		);
	});

	it.each([
		["a 404", () => json({ error: "not found" }, 404)],
		["an HTML page", () => Promise.resolve(new Response("<html></html>"))],
		["another app's JSON", () => json({ name: "Immich", apiVersion: "v1" })],
	])("reports %s as not Retrospend", async (_label, respond) => {
		const { impl } = fakeFetch(respond);
		await expect(probeServer("retrospend.app", "0.1.0", impl)).resolves.toEqual(
			{ ok: false, reason: "notRetrospend" },
		);
	});

	it("refuses when the server needs a newer app", async () => {
		const { impl } = fakeFetch(() =>
			json({ ...INFO, minClientVersion: "0.2.0" }),
		);
		await expect(probeServer("retrospend.app", "0.1.9", impl)).resolves.toEqual(
			{ ok: false, reason: "appTooOld", minClientVersion: "0.2.0" },
		);
	});
});

describe("initialServerAddress", () => {
	it("starts on retrospend.app when the build names no server", () => {
		expect(initialServerAddress(undefined)).toBe("retrospend.app");
		expect(initialServerAddress("")).toBe("retrospend.app");
		expect(initialServerAddress("   ")).toBe("retrospend.app");
	});

	it("starts on the server the build names", () => {
		expect(initialServerAddress("https://dev.retrospend.app")).toBe(
			"dev.retrospend.app",
		);
		expect(initialServerAddress("http://10.0.0.5:3997/")).toBe(
			"http://10.0.0.5:3997",
		);
	});

	it("ignores a value that is not a web address", () => {
		expect(initialServerAddress("ftp://x")).toBe("retrospend.app");
		expect(initialServerAddress(42)).toBe("retrospend.app");
	});
});

describe("serverAutoPost", () => {
	it("is on only when the server says true", () => {
		expect(serverAutoPost({ features: { autoPost: true } })).toBe(true);
		expect(serverAutoPost({ features: { autoPost: false } })).toBe(false);
	});

	it("fails closed when the server does not say", () => {
		expect(serverAutoPost({ features: {} })).toBe(false);
		expect(
			serverAutoPost({ features: { autoPost: "true" as unknown as boolean } }),
		).toBe(false);
	});
});

describe("serverAutoConfirm", () => {
	it("is on only when the server says true", () => {
		expect(serverAutoConfirm({ features: { autoConfirm: true } })).toBe(true);
		expect(serverAutoConfirm({ features: { autoConfirm: false } })).toBe(false);
	});

	it("fails closed for a server before 1.13.0, which leaves it out", () => {
		expect(serverAutoConfirm({ features: { autoPost: true } })).toBe(false);
		expect(
			serverAutoConfirm({
				features: { autoConfirm: "true" as unknown as boolean },
			}),
		).toBe(false);
	});
});

describe("serverCategoryWrites", () => {
	it("is on only when the server says true, and absent counts as off", () => {
		expect(serverCategoryWrites({ features: { categoryWrites: true } })).toBe(
			true,
		);
		expect(serverCategoryWrites({ features: { categoryWrites: false } })).toBe(
			false,
		);
		expect(serverCategoryWrites({ features: {} })).toBe(false);
		expect(serverCategoryWrites({ features: { wealthWrites: true } })).toBe(
			false,
		);
	});
});

describe("serverBudgetMoves", () => {
	it("is on only when the server says true, and absent counts as off", () => {
		expect(serverBudgetMoves({ features: { budgetMoves: true } })).toBe(true);
		expect(serverBudgetMoves({ features: { budgetMoves: false } })).toBe(false);
		expect(serverBudgetMoves({ features: {} })).toBe(false);
		expect(serverBudgetMoves({ features: { categoryWrites: true } })).toBe(
			false,
		);
	});
});

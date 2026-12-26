// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { keyedServer } from "~/test/keyed-server";
import { type SentWrite, useSentWrite } from "./use-sent-write";

// The owner of a money sheet's key, rendered for real: what it sends, what it
// asks, and on which press the sheet ends.

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const m = vi.hoisted(() => ({
	server: null as unknown as ReturnType<
		typeof import("~/test/keyed-server").keyedServer
	>,
	rereads: 0,
	failed: [] as string[],
}));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh() {} }) }));
vi.mock("next-intl", () => ({
	useTranslations: () => (key: string, values?: { words: string }) =>
		values ? `${key} ${values.words}` : key,
}));
vi.mock("~/components/ui/toast", () => ({
	useToast: () => ({ failed: (text: string) => m.failed.push(text) }),
}));
vi.mock("~/trpc/react", () => ({
	api: {
		useUtils: () => ({
			invalidate: async () => {
				m.rereads += 1;
			},
			client: {
				writes: {
					ask: { mutate: (...args: [never]) => m.server.ask(...args) },
				},
			},
		}),
	},
}));

let root: Root;
let sent: SentWrite;
const ended: string[] = [];
function Sheet(props: { typed: string; isOpen: boolean }) {
	sent = useSentWrite({
		...props,
		onStored: ({ words }) => ended.push(words),
	});
	return null;
}
/** The sheet with this on it. */
const show = (typed: string, isOpen = true) =>
	act(async () => root.render(createElement(Sheet, { typed, isOpen })));
const key = () => sent.options.trpc.context.idempotencyKey;

/** Presses Save, and lets this much time pass. */
async function press(amount: string, ms = 0, path = "x.save") {
	let end: unknown = "nothing was sent";
	await act(async () => {
		if (!sent.isAsking()) {
			const write = {
				trpc: { path },
				mutateAsync: (input: { amount: string }) =>
					m.server.write(path, input as never, key()),
			};
			const done = sent
				.send(write, { amount }, { words: amount })
				.catch((error: Error) => error.message);
			await vi.advanceTimersByTimeAsync(ms);
			end = await done;
		}
		await vi.advanceTimersByTimeAsync(ms);
	});
	return end;
}
const amounts = () =>
	m.server.stored.map(({ input }) => (input as { amount: string }).amount);

beforeEach(async () => {
	vi.useFakeTimers();
	m.server = keyedServer();
	m.rereads = 0;
	m.failed = [];
	ended.length = 0;
	root = createRoot(document.createElement("div"));
	await show("500");
});
afterEach(async () => {
	await act(async () => root.unmount());
	vi.useRealTimers();
});

describe("a press that got no answer", () => {
	it("is found, and the sheet ends on its words", async () => {
		m.server.next = "lost";
		expect(await press("500")).toBeNull();
		expect(ended).toEqual(["500"]);
		expect(m.rereads).toBe(1);
		expect(m.server.presses).toBe(1);
	});

	it("is said to be an earlier one when something else is on the sheet by then", async () => {
		m.server.next = "late";
		await press("500", 8_000);
		await show("5000");
		m.server.late[0]?.();
		await press("5000");
		expect(amounts()).toEqual(["500"]);
		expect(ended).toEqual(["earlier 500"]);
	});

	it("lands after the corrected one: refused, and the corrected one is said", async () => {
		m.server.next = "late";
		await press("500", 8_000);
		expect(m.failed).toEqual(["failed"]);
		await show("5000");
		expect(await press("5000")).toEqual({ answer: {} });
		expect(m.server.late[0]).toThrow("idempotency_key_reused");
		expect(amounts()).toEqual(["5000"]);
		expect(ended).toEqual([]);
	});

	it("is known among two of them", async () => {
		m.server.next = "late";
		await press("500", 8_000);
		await show("5000");
		m.server.next = "late";
		await press("5000", 8_000);
		m.server.late[0]?.();
		await show("6000");
		await press("6000");
		expect(ended).toEqual(["earlier 500"]);
	});

	it("keeps everything else back until the server can be asked", async () => {
		m.server.next = "lost";
		await press("500");
		ended.length = 0;
		await show("700");
		m.server.isOffline = true;
		await press("700", 11_000);
		expect(sent.unsure).toBe("waiting");
		expect(await press("800", 11_000)).toBe("nothing was sent");
		expect(m.server.presses).toBe(2);
		m.server.isOffline = false;
		await act(async () => {
			window.dispatchEvent(new Event("online"));
			await vi.advanceTimersByTimeAsync(8_000);
		});
		expect(sent.unsure).toBeNull();
		expect(await press("800")).toEqual({ answer: {} });
		expect(amounts()).toEqual(["500", "800"]);
	});

	it("still being written is waited for", async () => {
		m.server.next = "lost";
		m.server.ask.mockResolvedValueOnce({ is: "running" });
		await press("500", 1_500);
		expect(ended).toEqual(["500"]);
	});

	it("that is still being written after ten seconds stays unknown", async () => {
		m.server.next = "lost";
		m.server.ask.mockResolvedValue({ is: "running" });
		await press("500", 11_000);
		expect(sent.unsure).toBe("waiting");
		expect(ended).toEqual([]);
	});

	it("is not taken for stored because another write holds the key", async () => {
		m.server.next = "late";
		await press("500", 8_000);
		m.failed = [];
		// Another one was only being written, and then failed.
		vi.spyOn(m.server, "write").mockRejectedValueOnce(
			Object.assign(new Error(), {
				data: { httpStatus: 422, code: "x", problem: "idempotency_key_reused" },
			}),
		);
		m.server.ask.mockResolvedValue({ is: "reused" });
		await show("5000");
		expect(await press("5000", 8_000)).toBeNull();
		expect(ended).toEqual([]);
		expect(m.failed).toEqual(["failed"]);
	});
});

describe("a dry run that says no", () => {
	it("asks for a press that got no answer, and ends on it", async () => {
		m.server.next = "late";
		await press("500", 8_000);
		m.server.late[0]?.();
		await act(async () => sent.refused(new Error("no")));
		// An error without the app's own data is no answer at all.
		expect(ended).toEqual([]);
		await act(async () => sent.refused());
		expect(ended).toEqual(["500"]);
	});

	it.each([
		["is stored: the sheet ends on it", true],
		["did not land: it has failed, and says so", false],
	])("a save lost while that question is open %s", async (_, isStored) => {
		m.server.next = "late";
		await press("500", 8_000);
		await show("5000");
		m.failed = [];
		const { write } = m.server;
		let lose = () => {};
		vi.spyOn(m.server, "write").mockImplementationOnce(async (...args) => {
			await new Promise<void>((done) => {
				lose = done;
			});
			m.server.next = isStored ? "lost" : "late";
			return write(...args);
		});
		let answer = () => {};
		m.server.ask.mockImplementationOnce(async () => {
			await new Promise<void>((done) => {
				answer = done;
			});
			return { is: "unknown" };
		});
		await act(async () => {
			const mutateAsync = (input: { amount: string }) =>
				m.server.write("x.save", input as never, key());
			void sent.send(
				{ trpc: { path: "x.save" }, mutateAsync },
				{ amount: "5000" },
				{ words: "5000" },
			);
			sent.refused();
		});
		await act(async () => lose());
		expect(sent.unsure).toBe("checking");
		await act(async () => {
			answer();
			await vi.advanceTimersByTimeAsync(8_000);
		});
		expect(ended).toEqual(isStored ? ["5000"] : []);
		expect(m.failed).toEqual(isStored ? [] : ["failed"]);
		expect(sent.unsure).toBeNull();
	});

	it("says nothing more when nothing is found, and asks nothing when nothing is lost", async () => {
		await act(async () => {
			sent.refused();
			expect(sent.isAsking()).toBe(false);
		});
		expect(m.server.asked).toBe(0);
		m.server.next = "late";
		await press("500", 8_000);
		m.failed = [];
		await act(async () => sent.refused());
		expect(m.failed).toEqual([]);
		expect(sent.unsure).toBeNull();
	});

	it("keeps Save back while it asks, so one payment is not said twice", async () => {
		m.server.next = "late";
		await press("500", 8_000);
		m.server.late[0]?.();
		const { presses } = m.server;
		await act(async () => {
			sent.refused();
			expect(sent.isAsking()).toBe(true);
		});
		expect(ended).toEqual(["500"]);
		expect(m.server.presses).toBe(presses);
	});
});

describe("the key", () => {
	it("is the same for all presses of an opening, and a new one after a save", async () => {
		const first = key();
		m.server.next = "late";
		await press("500", 8_000);
		expect(key()).toBe(first);
		await press("500");
		expect(key()).not.toBe(first);
		expect(await press("500")).toEqual({ answer: {} });
		expect(amounts()).toEqual(["500", "500"]);
	});

	it("is new for each opening; one left without knowing makes the page read again", async () => {
		const first = key();
		m.server.next = "late";
		await press("500");
		expect(m.rereads).toBe(0);
		await show("500", false);
		expect(m.rereads).toBe(1);
		await show("500");
		expect(key()).not.toBe(first);
		// What the earlier opening asked for ends nothing here.
		m.server.late[0]?.();
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10_000);
		});
		expect(ended).toEqual([]);
		expect(m.failed).toEqual([]);
	});

	it("a refusal that is about the write itself is passed on", async () => {
		vi.spyOn(m.server, "write").mockRejectedValueOnce(
			Object.assign(new Error("over the debt"), {
				data: { code: "BAD_REQUEST", httpStatus: 400, problem: null },
			}),
		);
		expect(await press("500")).toBe("over the debt");
		expect(m.server.asked).toBe(0);
	});
});

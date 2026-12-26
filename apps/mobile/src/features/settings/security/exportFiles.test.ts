// The export folder: a file is made inside it, deleted once the share sheet
// closes (also when sharing fails), and the whole folder is swept, with what
// the image picker left in its own.

const mockDisk = new Set<string>();
/** A file the system does not let go of. */
let mockStuck = "";
/** A folder that cannot be asked for. */
let mockBroken = "";

jest.mock("expo-file-system", () => {
	class Directory {
		uri: string;
		constructor(...parts: (string | { uri: string })[]) {
			this.uri = parts
				.map((p) => (typeof p === "string" ? p : p.uri))
				.join("/");
			if (this.uri === mockBroken) throw new Error("no such folder");
		}
		get exists() {
			return mockDisk.has(this.uri);
		}
		create() {
			mockDisk.add(this.uri);
		}
		list() {
			return [...mockDisk]
				.filter((path) => path.startsWith(`${this.uri}/`))
				.map((path) => new File(path));
		}
		delete() {
			for (const path of [...mockDisk])
				if (path === this.uri || path.startsWith(`${this.uri}/`))
					mockDisk.delete(path);
		}
	}
	class File extends Directory {
		delete() {
			if (this.uri === mockStuck) throw new Error("busy");
			mockDisk.delete(this.uri);
		}
	}
	return { Directory, File, Paths: { cache: { uri: "cache" } } };
});

import {
	exportFile,
	removeFile,
	shareThenDelete,
	sweepExports,
	whilePicking,
} from "./exportFiles";

beforeEach(() => {
	mockDisk.clear();
	mockStuck = "";
	mockBroken = "";
});

describe("export files", () => {
	it("makes files in their own cache folder", () => {
		const file = exportFile("expenses.csv");
		expect(file.uri).toBe("cache/exports/expenses.csv");
		expect(mockDisk.has("cache/exports")).toBe(true);
	});

	it("deletes the file once the share sheet closes", async () => {
		const file = exportFile("retrospend.zip");
		mockDisk.add(file.uri);
		const share = jest.fn(async () => {
			expect(mockDisk.has(file.uri)).toBe(true);
		});
		await shareThenDelete(file, share);
		expect(share).toHaveBeenCalledWith(file);
		expect(mockDisk.has(file.uri)).toBe(false);
	});

	it("deletes the file when sharing fails too", async () => {
		const file = exportFile("wealth.csv");
		mockDisk.add(file.uri);
		await expect(
			shareThenDelete(file, async () => {
				throw new Error("no share sheet");
			}),
		).rejects.toThrow("no share sheet");
		expect(mockDisk.has(file.uri)).toBe(false);
	});

	it("sweeps every file left in the folder, and nothing else", () => {
		const a = exportFile("a.csv");
		const b = exportFile("b.zip");
		mockDisk.add(a.uri);
		mockDisk.add(b.uri);
		mockDisk.add("cache/other.db");
		sweepExports();
		expect([...mockDisk]).toEqual(["cache/other.db"]);
		// A second sweep, or removing a missing file, never throws.
		sweepExports();
		removeFile(a);
	});
});

describe("picked pictures", () => {
	const FOLDER = "cache/ImagePicker";
	const CROP = `${FOLDER}/crop.jpg`;
	const PICTURE = `${FOLDER}/picture.jpg`;
	const pick = () => {
		for (const path of [FOLDER, CROP, PICTURE]) mockDisk.add(path);
	};

	it("deletes all the picker wrote once the picture was used, or that failed", async () => {
		const sent = await whilePicking(async () => {
			pick();
			return "sent";
		});
		expect(sent).toBe("sent");
		expect([...mockDisk]).toEqual([FOLDER]);

		await expect(
			whilePicking(async () => {
				pick();
				throw new Error("offline");
			}),
		).rejects.toThrow("offline");
		expect([...mockDisk]).toEqual([FOLDER]);
	});

	it("sweeps what a run that stopped in between left, and keeps the folder", () => {
		pick();
		sweepExports();
		expect([...mockDisk]).toEqual([FOLDER]);
	});

	it("keeps a picture in use, unless told to take that too", async () => {
		await whilePicking(async () => {
			pick();
			sweepExports();
			expect(mockDisk).toContain(PICTURE);
			// Another one that ends meanwhile takes nothing with it either.
			await whilePicking(async () => undefined);
			expect(mockDisk).toContain(PICTURE);
			sweepExports({ evenInUse: true });
			expect([...mockDisk]).toEqual([FOLDER]);
		});
	});

	it("goes on past a file it cannot delete, and never throws", () => {
		pick();
		mockStuck = CROP;
		sweepExports({ evenInUse: true });
		expect([...mockDisk]).toEqual([FOLDER, CROP]);
	});

	it("sweeps one folder when the other cannot be read, and never throws", () => {
		pick();
		mockBroken = "cache/exports";
		sweepExports();
		expect([...mockDisk]).toEqual([FOLDER]);

		mockBroken = "";
		exportFile("wealth.csv");
		mockBroken = FOLDER;
		sweepExports();
		expect(mockDisk).not.toContain("cache/exports");
	});
});

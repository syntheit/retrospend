// The one stand-in for expo-file-system (not a test itself), over a disk in
// memory. As in the library, `move`, `copy` and `write` are done later than
// the call and `moveSync`, `copySync` and `writeSync` are done when it
// returns, so a promise nobody waits for turns a test red.
//
//   jest.mock("expo-file-system", () => require("<path>/test/fileSystem"));

const world = globalThis as {
	fakeDisk?: Map<string, string>;
	fakeFolders?: Set<string>;
};
/** The files, address to content. One disk, also for modules loaded again in a test. */
world.fakeDisk ??= new Map();
export const disk: Map<string, string> = world.fakeDisk;
world.fakeFolders ??= new Set();
const folders: Set<string> = world.fakeFolders;

// node's own, which a test's fake timers do not hold back.
const { setImmediate } =
	jest.requireActual<typeof import("node:timers")>("node:timers");
const later = () => new Promise<void>((done) => setImmediate(done));

type Part = string | { uri: string };

export class Directory {
	uri: string;
	constructor(...parts: Part[]) {
		this.uri = parts
			.map((part) => (typeof part === "string" ? part : part.uri))
			.join("/");
	}
	get name(): string {
		return this.uri.slice(this.uri.lastIndexOf("/") + 1);
	}
	get exists(): boolean {
		return (
			folders.has(this.uri) || disk.has(this.uri) || this.inside().length > 0
		);
	}
	create(options: { idempotent?: boolean; overwrite?: boolean } = {}): void {
		if (this.exists && !options.idempotent && !options.overwrite)
			throw new Error(`already there: ${this.uri}`);
		folders.add(this.uri);
	}
	delete(): void {
		folders.delete(this.uri);
		for (const path of [...this.inside(), this.uri]) disk.delete(path);
	}
	list(): File[] {
		const names = this.inside().map(
			(path) => path.slice(this.uri.length + 1).split("/")[0] ?? "",
		);
		return [...new Set(names)].map((name) => new File(this.uri, name));
	}
	private inside(): string[] {
		return [...disk.keys()].filter((path) => path.startsWith(`${this.uri}/`));
	}
}

export class File extends Directory {
	create(options: { overwrite?: boolean } = {}): void {
		if (this.exists && !options.overwrite)
			throw new Error(`already there: ${this.uri}`);
		disk.set(this.uri, "");
	}
	get contentUri(): string {
		return this.uri;
	}
	textSync(): string {
		const content = disk.get(this.uri);
		if (content === undefined) throw new Error(`no file at ${this.uri}`);
		return content;
	}
	writeSync(content: string): void {
		disk.set(this.uri, content);
	}
	async write(content: string): Promise<void> {
		await later();
		this.writeSync(content);
	}
	copySync(to: { uri: string }, options: { overwrite?: boolean } = {}): void {
		if (disk.has(to.uri) && !options.overwrite)
			throw new Error(`already there: ${to.uri}`);
		disk.set(to.uri, this.textSync());
	}
	async copy(
		to: { uri: string },
		options?: { overwrite?: boolean },
	): Promise<void> {
		await later();
		this.copySync(to, options);
	}
	moveSync(to: { uri: string }, options?: { overwrite?: boolean }): void {
		this.copySync(to, options);
		disk.delete(this.uri);
		this.uri = to.uri;
	}
	async move(
		to: { uri: string },
		options?: { overwrite?: boolean },
	): Promise<void> {
		await later();
		this.moveSync(to, options);
	}
}

export const Paths = { cache: { uri: "cache" } };

// pnpm test:guards                    every guard of the list, one after another
// pnpm test:guards --shard 2/6        the second of six parts
// pnpm test:guards --kind phone       only those whose tests are unit, phone, go or pg
// pnpm test:guards --only <id>,<id>   these, or all whose id begins like one of them
// pnpm test:guards --check            only whether every entry still fits the code
//
// Takes each guard out in a throwaway copy, runs the tests that must notice,
// and ends with 1 when one was not missed or an entry does not fit. The pg ones
// need TEST_DATABASE_URL, the go ones go, the phone's the built device server.
import { fileURLToPath } from "node:url";
import { makeCopy } from "./copy";
import { GUARDS } from "./list";
import { stopTest, testRunner } from "./run-test";
import {
	exitCodeOf,
	kindOfGuard,
	lineOf,
	misfit,
	requireOwnNames,
	runGuards,
	shardOf,
	type Verdict,
} from "./runner";

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const args = process.argv.slice(2);
const optionOf = (name: string) => {
	const at = args.indexOf(name);
	return at < 0 ? undefined : args[at + 1];
};
const say = (line: string) => process.stdout.write(`${line}\n`);

requireOwnNames(GUARDS);
const [kind, only] = [optionOf("--kind"), optionOf("--only")?.split(",")];
const chosen = GUARDS.filter(
	(g) =>
		(!kind || kindOfGuard(g) === kind) &&
		(!only || only.some((id) => g.id.startsWith(id))),
);
const [at, of] = (optionOf("--shard") ?? "1/1").split("/").map(Number);
const guards = shardOf(chosen, at ?? 1, of ?? 1);

if (args.includes("--check")) {
	const wrong = guards.flatMap((guard): Verdict[] => {
		const why = misfit(ROOT, guard);
		return why ? [{ id: guard.id, verdict: "error", why }] : [];
	});
	for (const verdict of wrong) say(lineOf(verdict, guards));
	say(
		`${guards.length - wrong.length} of ${guards.length} entries fit the code`,
	);
	process.exit(wrong.length > 0 ? 1 : 0);
}

const started = Date.now();
// Before the copy is made: a signal waits until it is whole, and then takes it away.
let remove = () => {};
for (const signal of ["SIGINT", "SIGTERM"] as const)
	process.on(signal, () => {
		stopTest();
		remove();
		process.exit(1);
	});
const copy = makeCopy(ROOT);
const { dir } = copy;
remove = copy.remove;
// A signal that came meanwhile is heard here.
await new Promise((resolve) => setImmediate(resolve));
say(`${guards.length} guards, in ${dir}`);
try {
	let last = started;
	const verdicts = await runGuards(dir, guards, testRunner(dir), (verdict) => {
		const now = Date.now();
		say(`${lineOf(verdict, guards)} (${Math.round((now - last) / 1000)} s)`);
		last = now;
	});
	const count = (v: Verdict["verdict"]) =>
		verdicts.filter((x) => x.verdict === v).length;
	say(
		`${count("caught")} caught, ${count("missed")} missed, ${count("error")} errors, ${Math.round((Date.now() - started) / 1000)} s`,
	);
	process.exitCode = exitCodeOf(verdicts);
} finally {
	remove();
}

#!/usr/bin/env node
// The app's own words for the flows, so that a new wording changes no flow: a
// flow says ${output.words.protection.turnOn.confirm} where the screen says
// "Turn on". Maestro's scripts cannot read files, so this writes the English
// catalogs into _common/words.js (not committed), which sets output.words. The
// runners (ops/run.sh, .github/scripts/walk.sh) call it before Maestro.
//
//   node apps/mobile/maestro/words.mjs [out.js]
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const here = import.meta.dirname;
const CATALOGS = ["mobile", "protection"];

/** Maestro reads a text as a pattern: ours stands for itself, with anything from its first placeholder to its last. */
const patternOf = (/** @type {string} */ text) =>
	text
		.split(/\{.*\}/s)
		.map((part) => part.replace(/[.*+?^$()|[\]\\]/g, "\\$&"))
		.join(".*");

/** @param {unknown} tree @returns {unknown} */
const patternsOf = (tree) =>
	typeof tree === "string"
		? patternOf(tree)
		: Object.fromEntries(
				Object.entries(/** @type {object} */ (tree)).map(([key, value]) => [
					key,
					patternsOf(value),
				]),
			);

const words = Object.fromEntries(
	CATALOGS.map((name) => [
		name,
		patternsOf(
			JSON.parse(
				readFileSync(
					join(here, `../../../packages/i18n/messages/en/${name}.json`),
					"utf8",
				),
			),
		),
	]),
);
writeFileSync(
	process.argv[2] ?? join(here, "_common/words.js"),
	`output.words = ${JSON.stringify(words)};\n`,
);

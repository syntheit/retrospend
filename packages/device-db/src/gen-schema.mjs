// Writes model-schema.json from prisma/schema.prisma: what the memory client
// needs and Prisma's runtime data model leaves out (native types, uniques, FKs).
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../../..");
const text = fs.readFileSync(path.join(root, "prisma/schema.prisma"), "utf8");
const names = (kind) =>
	new Set([...text.matchAll(new RegExp(`^${kind} (\\w+)`, "gm"))].map((m) => m[1]));
const models = names("model");
const enums = names("enum");
const list = (s) => s.split(",").map((x) => x.trim().replace(/\(.*$/, "")).filter(Boolean);
const lit = (raw, type) => {
	if (raw === "now()") return { fn: "now" };
	if (/^(cuid|uuid|autoincrement)\(/.test(raw)) return { fn: raw.match(/^\w+/)[0] };
	if (raw.startsWith("dbgenerated")) return { fn: raw.includes("uuid") ? "uuid" : "zero" };
	if (raw === "[]") return { value: [] };
	if (/^".*"$/.test(raw)) {
		const s = JSON.parse(raw);
		return { value: type === "Json" ? JSON.parse(s) : s };
	}
	if (raw === "true" || raw === "false") return { value: raw === "true" };
	if (/^-?[\d.]+$/.test(raw)) return { value: Number(raw) };
	return { value: raw };
};
// Postgres sorts an enum by its declared order.
const enumValues = (name) =>
	text.match(new RegExp(`^enum ${name} \\{\\n([\\s\\S]*?)^\\}`, "m"))[1].split("\n").map((l) => l.replace(/\/\/.*$/, "").trim()).filter((l) => /^\w+$/.test(l));
const out = {};
for (const m of text.matchAll(/^model (\w+) \{\n([\s\S]*?)^\}/gm)) {
	const model = { name: m[1], table: m[1], fields: {}, relations: {}, uniques: [], id: null };
	for (const line of m[2].split("\n").map((l) => l.replace(/\/\/.*$/, "").trim()).filter(Boolean)) {
		const block = line.match(/^@@(\w+)\((.*)\)$/);
		if (block) {
			const [, kind, args] = block;
			if (kind === "map") model.table = JSON.parse(args);
			if (kind === "id" || kind === "unique") {
				const fields = list(args.match(/\[(.*?)\]/)[1]);
				const name = args.match(/name: "(\w+)"/)?.[1] ?? fields.join("_");
				if (kind === "id") model.id = fields;
				model.uniques.push({ name, fields });
			}
			continue;
		}
		const f = line.match(/^(\w+)\s+([\w]+)(?:\("(\w+)"\))?(\[\]|\?)?\s*(.*)$/);
		if (!f) throw new Error(`Cannot read: ${line}`);
		const [, name, type, , mod, attrs] = f;
		if (models.has(type)) {
			const rel = attrs.match(/@relation\((.*)\)/)?.[1] ?? "";
			model.relations[name] = {
				to: type,
				many: mod === "[]",
				optional: mod === "?",
				name: rel.match(/(?:^|name: )"(\w+)"/)?.[1] ?? null,
				fields: rel.match(/fields: \[(.*?)\]/) ? list(rel.match(/fields: \[(.*?)\]/)[1]) : null,
				refs: rel.match(/references: \[(.*?)\]/) ? list(rel.match(/references: \[(.*?)\]/)[1]) : null,
				onDelete: rel.match(/onDelete: (\w+)/)?.[1] ?? null,
			};
			continue;
		}
		const def = attrs.match(/@default\(((?:[^()"]|"(?:\\.|[^"])*"|\((?:[^()"]|"(?:\\.|[^"])*")*\))*)\)/)?.[1];
		const dec = attrs.match(/@db\.Decimal\((\d+), ?(\d+)\)/);
		model.fields[name] = {
			type: enums.has(type) ? "Enum" : type,
			...(enums.has(type) ? { values: enumValues(type) } : {}),
			...(mod === "[]" ? { list: true } : {}),
			...(mod === "?" ? { optional: true } : {}),
			...(def !== undefined ? { default: lit(def, type) } : {}),
			...(/@updatedAt/.test(attrs) ? { updatedAt: true } : {}),
			...(dec ? { precision: Number(dec[1]), scale: Number(dec[2]) } : {}),
			...(/@db\.Date\b/.test(attrs) ? { date: true } : {}),
			...(attrs.match(/@db\.VarChar\((\d+)\)/) ? { max: Number(attrs.match(/@db\.VarChar\((\d+)\)/)[1]) } : {}),
		};
		if (/@id\b/.test(attrs)) model.id = [name];
		if (/@(id|unique)\b/.test(attrs)) model.uniques.push({ name, fields: [name] });
	}
	out[m[1]] = model;
}
// The other side of each relation: which FK it reads.
for (const model of Object.values(out))
	for (const [name, r] of Object.entries(model.relations)) {
		if (r.fields) continue;
		const back = Object.values(out[r.to].relations).filter(
			(x) => x.to === model.name && x.fields && x.name === r.name,
		);
		if (back.length !== 1) throw new Error(`${model.name}.${name}: ${back.length} back relations`);
		r.theirs = back[0].fields;
		r.mine = back[0].refs;
	}
fs.writeFileSync(path.join(import.meta.dirname, "model-schema.json"), `${JSON.stringify(out)}\n`);
console.log(Object.keys(out).length, "models");

import { build } from "../../../node_modules/.pnpm/esbuild@0.28.2/node_modules/esbuild/lib/main.js";
import { builtinModules } from "node:module";
import path from "node:path";
import fs from "node:fs";
const root = path.resolve(import.meta.dirname, "../../..");
const out0 = process.env.OUT ?? "/tmp/device-db/device.js";
const cut = process.argv.includes("--cut");
const shims = path.join(root, "packages/device-db/spike/shims");
const nm = { '@orpc/client': 'node_modules/.pnpm/@orpc+client@1.15.7/node_modules/@orpc/client/dist/index.mjs', '@prisma/client-runtime-utils': 'node_modules/.pnpm/@prisma+client-runtime-utils@7.10.1/node_modules/@prisma/client-runtime-utils/dist/index.mjs', '@noble/hashes/hmac.js': 'node_modules/.pnpm/@noble+hashes@2.4.0/node_modules/@noble/hashes/hmac.js', '@noble/hashes/sha2.js': 'node_modules/.pnpm/@noble+hashes@2.4.0/node_modules/@noble/hashes/sha2.js' };
const aliases = cut ? JSON.parse(fs.readFileSync(path.join(shims, "aliases.json"), "utf8")) : {};
const node = new Map();
const builtins = new Set(builtinModules);
const plugin = { name: "cut", setup(b) {
  b.onResolve({ filter: /.*/ }, async (a) => {
    if (a.pluginData === "skip") return;
    if (nm[a.path] && a.importer.includes('/shims/')) return { path: path.join(root, nm[a.path]) };
    const bare = a.path.replace(/^node:/, "");
    if (aliases[a.path]) return { path: path.join(shims, aliases[a.path]) };
    if (builtins.has(bare) || a.path.startsWith("node:")) {
      const k = bare; if (!node.has(k)) node.set(k, new Set()); node.get(k).add(path.relative(root, a.importer));
      return { path: a.path, external: true };
    }
    const r = await b.resolve(a.path, { resolveDir: a.resolveDir, importer: a.importer, kind: a.kind, pluginData: "skip" });
    if (r.errors.length) { console.log("UNRESOLVED", a.path, a.importer); return { path: a.path, external: true }; }
    const rel = path.relative(root, r.path);
    if (aliases[rel]) return { path: path.join(shims, aliases[rel]) };
    return r;
  });
} };
const r = await build({ entryPoints: [path.join(root, process.argv[2] ?? "packages/device-db/spike/entry.ts")], bundle: true, minify: true, metafile: true,
  platform: "neutral", mainFields: ["react-native", "module", "main"], conditions: ["react-native", "import", "default"], format: "iife", globalName: "device", target: "es2022",
  outfile: out0, tsconfig: path.join(root, "tsconfig.json"), plugins: [plugin], logLevel: "error", define: { "process.env.NODE_ENV": '"production"' }, loader: { ".wasm": "empty", ".node": "empty" } });
const out = Object.values(r.metafile.outputs)[0];
console.log("bytes", out.bytes, "inputs", Object.keys(r.metafile.inputs).length);
for (const [k, v] of [...node].sort()) console.log(k, v.size, [...v].slice(0, 12).join("  "));
const by = {};
for (const [f, i] of Object.entries(out.inputs)) { const m = f.match(/node_modules\/\.pnpm\/[^/]+\/node_modules\/((?:@[^/]+\/)?[^/]+)/); const k = m ? m[1] : f.split("/").slice(0, f.startsWith("src/server") ? 4 : 2).join("/"); by[k] = (by[k] ?? 0) + i.bytesInOutput; }
console.log(Object.entries(by).sort((a, b) => b[1] - a[1]).slice(0, 45).map(([k, v]) => `${k} ${(v / 1024).toFixed(0)}K`).join("\n"));
fs.writeFileSync(`${out0}.meta.json`, JSON.stringify(r.metafile));

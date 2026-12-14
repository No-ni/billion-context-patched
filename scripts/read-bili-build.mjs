// Read the actual entry and shared chunks without flattening their ESM runtime.
// Checks may lift functions from this text, but execute the original file tree.
import { cpSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export const readBiliBuild = (path, encoding = "latin1") => {
  const file = path instanceof URL ? fileURLToPath(path) : path;
  const files = [file];
  try {
    files.push(...readdirSync(join(dirname(file), "chunks"))
      .filter(name => name.endsWith(".js")).sort().map(name => join(dirname(file), "chunks", name)));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  return files.map(source => readFileSync(source, encoding)).join("\n/* __bili_build_file_boundary__ */\n");
};

// Expose shipped private bindings from a copied module tree, not a flattened
// index. The caller owns and cleans the temporary directory.
export const importBiliBindings = async (path, root, names) => {
  const file = path instanceof URL ? fileURLToPath(path) : path;
  const dist = join(root, "runtime-dist");
  cpSync(dirname(file), dist, { recursive: true });
  const chunks = join(dist, "chunks");
  if (!existsSync(chunks)) {
    const inspect = join(root, "inspect.mjs");
    writeFileSync(inspect, readFileSync(file, "latin1") + "\nexport { " + names.join(", ") + " };\n", "latin1");
    return import(pathToFileURL(inspect).href);
  }
  const exports = {};
  for (const name of names) {
    const owners = readdirSync(chunks).filter(file => file.endsWith(".js") &&
      new RegExp("(?:\\b(?:var|let|const)\\s+" + name + "=|\\bfunction\\s+" + name + "\\()").test(readFileSync(join(chunks, file), "latin1")));
    if (owners.length !== 1) throw new Error("expected one shipped owner for " + name);
    const owner = join(chunks, owners[0]);
    const source = readFileSync(owner, "latin1");
    if (![...source.matchAll(/export\{([^{}]+)\}/g)].some(match => match[1].split(",").includes(name))) {
      writeFileSync(owner, source + "\nexport { " + name + " };\n", "latin1");
    }
    exports[name] = owner;
  }
  const api = {};
  for (const [name, owner] of Object.entries(exports)) api[name] = (await import(pathToFileURL(owner).href))[name];
  return api;
};

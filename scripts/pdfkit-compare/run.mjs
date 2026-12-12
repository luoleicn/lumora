import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
if (!dir || !existsSync(join(dir, "compare")) || existsSync(join(dir, "trial.json"))) {
  throw Error("Pass a fresh output directory from build.mjs");
}
const results = [];
const read = (file) => JSON.parse(readFileSync(join(dir, file), "utf8"));
for (const kind of ["text", "vector"]) {
  for (let trial = 0; trial < 3; trial++) {
    writeFileSync(join(dir, "trial.json"), JSON.stringify({ kind, trial }));
    execFileSync(join(dir, "compare"), [], { timeout: 30000, stdio: "inherit" });
    if (existsSync(join(dir, "error.json"))) throw Error(read("error.json").error);
    for (const engine of ["pdfkit", "pdfkit-png", "pdfjs"]) {
      const row = read(kind + "-" + trial + "-" + engine + ".json");
      results.push(row);
      console.log(JSON.stringify(row));
    }
  }
}
writeFileSync(join(dir, "results.json"), JSON.stringify({ results }, null, 2));
// Rows contain fixed mode names and numeric measurements. Keep mode-specific
// fields empty for engines that do not send images or install native layers.
const columns = Array.from(new Set(results.flatMap((row) => Object.keys(row))));
const lines = results.map((row) => columns.map((key) => row[key] ?? "").join(","));
writeFileSync(join(dir, "results.csv"), [columns.join(","), ...lines, ""].join("\n"));

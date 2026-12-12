import { writeFixtures } from "./stress.mjs";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, renameSync } from "node:fs";
import { join } from "node:path";

const dir = process.argv[2];
const large = process.argv.includes("--stress");
const output = large ? "stress" : "results";
if (!dir || !existsSync(join(dir, "compare")) || existsSync(join(dir, "trial.json"))
  || existsSync(join(dir, output + ".json"))) {
  throw Error("Pass a fresh output directory from build.mjs");
}
const results = [];
const read = (file) => JSON.parse(readFileSync(join(dir, file), "utf8"));
if (large) writeFixtures(dir);
for (const kind of large ? ["long", "scan", "tabs"] : ["text", "vector"]) {
  for (let trial = 0; trial < 3; trial++) {
    writeFileSync(join(dir, "trial.json"), JSON.stringify({ kind, trial }));
    const binary = join(dir, "compare");
    const prefix = kind + "-" + trial;
    const timing = join(dir, prefix + ".time");
    const files = large ? [prefix + ".json"] :
      ["pdfkit", "pdfkit-png", "pdfjs"].map((mode) => prefix + "-" + mode + ".json");

    for (let attempt = 0; attempt < 2; attempt++) {
      execFileSync("/usr/bin/time", ["-l", "-o", timing, binary], {
        timeout: large ? 60000 : 30000, stdio: "inherit"
      });
      if (!existsSync(join(dir, "error.json"))) break;
      const error = read("error.json").error;
      if (attempt || !error.includes("WKWebView stopped delivering frames")) throw Error(error);
      // An occluded WebView may suspend rendering. Preserve the interrupted
      // sample separately and repeat the entire group once.
      console.warn("Interrupted frame delivery, retrying", prefix);
      for (const file of ["error.json", ...files]) {
        if (existsSync(join(dir, file))) renameSync(join(dir, file), join(dir, prefix + "-incomplete-" + file));
      }
    }
    for (const file of files) {
      const row = read(file);
      if (large) {
        const rss = readFileSync(timing, "utf8").match(/(\d+)\s+maximum resident set size/);
        if (!rss) throw Error("Missing process memory measurement");
        row.peakRss = Number(rss[1]);
      }
      results.push(row);
      console.log(JSON.stringify(row));
    }
  }
}
renameSync(join(dir, "trial.json"), join(dir, output + "-last-trial.json"));
writeFileSync(join(dir, output + ".json"), JSON.stringify({ results }, null, 2));
// Rows contain fixed mode names and numeric measurements. Keep mode-specific
// fields empty for engines that do not send images or install native layers.
const columns = Array.from(new Set(results.flatMap((row) => Object.keys(row))));
const lines = results.map((row) => columns.map((key) => row[key] ?? "").join(","));
writeFileSync(join(dir, output + ".csv"), [columns.join(","), ...lines, ""].join("\n"));

import assert from "node:assert/strict";
import test from "node:test";
import { checkLinuxBuildDependencies } from "./check-linux-build-deps.mjs";

test("accepts an environment with Linux development libraries and packaging tools", () => {
  assert.doesNotThrow(() => checkLinuxBuildDependencies(() => ({ status: 0 })));
});

test("rejects GTK 4.6.9 before Cargo and reports the installed and required versions", () => {
  const run = (command, args) => {
    if (command === "pkg-config" && args[1] === "gtk4") {
      if (args[0] === "--atleast-version=4.14") return { status: 1 };
      if (args[0] === "--modversion") return { status: 0, stdout: "4.6.9\n" };
    }
    return { status: 0 };
  };
  assert.throws(() => checkLinuxBuildDependencies(run), /gtk4 >= 4\.14 .*libgtk-4-dev.*Found 4\.6\.9/);
});

test("reports missing development packages before a cached build can reach the linker", () => {
  const run = (command, args) => ({
    status: command === "pkg-config" && args[0] === "--exists"
      && args[1] === "gtk4" ? 1 : 0,
  });

  assert.throws(() => checkLinuxBuildDependencies(run), (error) => {
    assert.match(error.message, /^Missing Linux build dependencies: libgtk-4-dev\./);
    assert.match(error.message, /Runtime libraries alone are insufficient/);
    assert.match(error.message, /sudo apt-get install -y/);
    return true;
  });
});

test("handles a missing pkg-config executable without misreporting every library", () => {
  const run = (command) => command === "pkg-config"
    ? { status: null, error: Object.assign(new Error("not found"), { code: "ENOENT" }) }
    : { status: 0 };

  assert.throws(() => checkLinuxBuildDependencies(run), /^Error: Missing Linux build dependencies: pkg-config\./);
});

test("reports packaging tool failures alongside missing development packages", () => {
  const run = (command, args) => ({
    status: ["patchelf", "strip"].includes(command) || (command === "pkg-config" && args[1] === "librsvg-2.0") ? 1 : 0,
  });

  assert.throws(() => checkLinuxBuildDependencies(run), /^Error: Missing Linux build dependencies: librsvg2-dev, patchelf, binutils\./);
});

test("checks the GTK 4 backend without requiring WebKitGTK or GTK 3", () => {
  const checked = [];
  checkLinuxBuildDependencies((command, args) => {
    if (command === "pkg-config" && args[0] === "--exists") checked.push(args[1]);
    return { status: 0 };
  });
  assert.ok(checked.includes("gtk4"));
  assert.ok(!checked.includes("gtk+-3.0"));
  assert.ok(!checked.some((name) => name.startsWith("webkit")));
});

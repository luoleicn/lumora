import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const DEVELOPMENT_LIBRARIES = [
  ["gtk4", "libgtk-4-dev", "4.14"],
  ["librsvg-2.0", "librsvg2-dev"],
  ["dbus-1", "libdbus-1-dev"],
  ["openssl", "libssl-dev"],
];

export function checkLinuxBuildDependencies(run = spawnSync) {
  const missing = [];
  const hasPkgConfig = run("pkg-config", ["--version"], { stdio: "ignore" }).status === 0;

  if (!hasPkgConfig) {
    missing.push("pkg-config");
  } else {
    for (const [library, packageName, minimum] of DEVELOPMENT_LIBRARIES) {
      if (run("pkg-config", ["--exists", library], { stdio: "ignore" }).status !== 0) {
        missing.push(packageName);
      } else if (minimum && run("pkg-config", [`--atleast-version=${minimum}`, library], { stdio: "ignore" }).status !== 0) {
        const version = run("pkg-config", ["--modversion", library], { encoding: "utf8" }).stdout?.trim();
        throw new Error(
          `Linux builds require ${library} >= ${minimum} (${packageName}). Found ${version || "an incompatible version"}.\n`
          + "Use Ubuntu 24.04 or another distribution with compatible development packages.",
        );
      }
    }
  }

  for (const command of ["patchelf", "file", "strip"]) {
    if (run(command, ["--version"], { stdio: "ignore" }).status !== 0) {
      missing.push(command === "strip" ? "binutils" : command);
    }
  }

  if (missing.length > 0) {
    throw new Error(
      `Missing Linux build dependencies: ${missing.join(", ")}.\n`
      + "Runtime libraries alone are insufficient; development packages are required, even with cached Cargo artifacts.\n"
      + "On Ubuntu / Debian, install the prerequisites and retry:\n"
      + "  sudo apt-get update\n"
      + "  sudo apt-get install -y pkg-config libgtk-4-dev binutils libsecret-1-dev librsvg2-dev libdbus-1-dev build-essential libssl-dev patchelf file curl wget libnss3 libgbm1 xdg-desktop-portal poppler-utils libpoppler-glib8\n"
      + "For other distributions, see https://v3.tauri.app/develop/cef/",
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.platform !== "linux") {
      throw new Error("tauri:build:linux requires a native Linux build environment.");
    }
    checkLinuxBuildDependencies();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}

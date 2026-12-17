import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const desktop = fileURLToPath(new URL("../apps/desktop/", import.meta.url));

// tauri-bundler 3.0.0-alpha.5 unconditionally copies standalone ANGLE libraries.
// CEF 154 on Linux ships without them. Package the actual runtime copied next
// to the executable by cef-dll-sys and leave the shared CEF cache untouched.
export function cefBundleConfig(out, strippedLibrary) {
  const files = [
    "lumora-pdf-worker",
    "chrome_100_percent.pak", "chrome_200_percent.pak",
    "icudtl.dat", "resources.pak", "v8_context_snapshot.bin", "locales",
    "libvk_swiftshader.so", "vk_swiftshader_icd.json", "libvulkan.so.1", "CREDITS.html",
    ...["libEGL.so", "libGLESv2.so"].filter((file) => existsSync(join(out, file))),
  ];
  function runtimeFiles(dir) {
    return Object.fromEntries([
      [join(dir, "libcef.so"), strippedLibrary],
      [join(dir, "chrome-sandbox"), join(out, "chrome-sandbox.cef")],
      ...files.map((file) => [join(dir, file), join(out, file)]),
    ]);
  }

  return {
    bundle: {
      cef: { embed: false },
      linux: {
        deb: {
          files: {
            "/usr/bin/lumora": "linux/launch-lumora",
            "/usr/share/lumora/lumora": join(out, "lumora"),
            ...runtimeFiles("/usr/share/lumora"),
          },
        },
        appimage: { files: runtimeFiles("/bin") },
      },
    },
  };
}

function run(program, args) {
  execFileSync(program, args, { cwd: desktop, stdio: "inherit" });
}

function build(args) {
  const targetIndex = args.findIndex((arg) => arg === "--target" || arg === "-t");
  const target = targetIndex < 0
    ? args.find((arg) => arg.startsWith("--target="))?.slice("--target=".length) || ""
    : args[targetIndex + 1];
  const profile = args.includes("--debug") || args.includes("-d") ? "debug" : "release";
  const targetDir = resolve(desktop, "src-tauri", process.env.CARGO_TARGET_DIR || "target");
  run("cargo", [
    "build", "--manifest-path", "src-tauri/Cargo.toml", "--locked",
    "--target-dir", targetDir,
    "--package", "lumora-pdf-renderer", "--bin", "lumora-pdf-worker", "--features", "worker",
    ...(profile === "release" ? ["--release"] : []),
    ...(target ? ["--target", target] : []),
  ]);
  run("tauri", ["build", "--no-bundle", ...args]);
  const out = resolve(targetDir, target, profile);
  const stage = join(out, "bundle", "cef");
  mkdirSync(stage, { recursive: true });
  const stripped = join(stage, "libcef.so");
  run("strip", ["--strip-unneeded", "-o", stripped, join(out, "libcef.so")]);
  // Avoid quick-sharun's host-wide data directory scan and use the C source
  // matching Tauri's fork. The old pkgforge-dev URL returns 404.
  process.env.DEPLOY_DATADIR = "0";
  process.env.ANYLINUX_LIB_SOURCE ??= "https://raw.githubusercontent.com/FabianLars/Anylinux-AppImages/3e280d1b2270fecfcb2c2c823b490c782ecf1277/useful-tools/lib/anylinux.c";
  run("tauri", ["bundle", "--bundles", "deb,appimage", ...args, "--config", JSON.stringify(cefBundleConfig(out, stripped))]);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    build(process.argv.slice(2));
  } catch (error) {
    if (!error.status) console.error(error.message);
    process.exitCode = error.status || 1;
  }
}

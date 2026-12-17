import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { cefBundleConfig } from "./build-linux.mjs";

test("both Linux packages keep the CEF resources and SDK sandbox beside the app", () => {
  const out = mkdtempSync(join(tmpdir(), "lumora-cef-"));
  try {
    const stripped = join(out, "stripped.so");
    const { deb, appimage } = cefBundleConfig(out, stripped).bundle.linux;
    assert.equal(deb.files["/usr/bin/lumora"], "linux/launch-lumora");
    assert.equal(deb.files["/usr/share/lumora/lumora"], join(out, "lumora"));
    for (const [files, base] of [[deb.files, "/usr/share/lumora"], [appimage.files, "/bin"]]) {
      assert.equal(files[join(base, "libcef.so")], stripped);
      assert.equal(files[join(base, "chrome-sandbox")], join(out, "chrome-sandbox.cef"));
      for (const file of ["lumora-pdf-worker", "icudtl.dat", "resources.pak", "v8_context_snapshot.bin", "locales"]) {
        assert.equal(files[join(base, file)], join(out, file));
      }
      assert.equal(files[join(base, "libEGL.so")], undefined);
      assert.equal(files[join(base, "libGLESv2.so")], undefined);
    }
    writeFileSync(join(out, "libEGL.so"), "");
    const updated = cefBundleConfig(out, stripped).bundle.linux.appimage.files;
    assert.equal(updated["/bin/libEGL.so"], join(out, "libEGL.so"));
  } finally {
    rmSync(out, { recursive: true });
  }
});

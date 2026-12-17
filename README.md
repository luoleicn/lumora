[简体中文](README.zh-CN.md)

# lumora — Desktop Research Literature Manager

Named after Lumos + Aurora, lumora is a **local-first** desktop literature manager with PDF import, highlights and annotations, collections, private cloud sync, and Mendeley migration. Your data stays on your computer by default. Cloud sync connects directly to **your own private object storage**, with no intermediary server or third-party cloud database.

## Project Links

- Project website (GitHub Pages): <https://luoleicn.github.io/lumora/>
- [Download the latest stable release](https://github.com/luoleicn/lumora/releases/latest) for macOS, Linux or Windows.
- Source code: <https://github.com/luoleicn/lumora>

## Features

- **Modern library interface**: A collection sidebar, document list, and PDF reading workspace, with multiple reading tabs.
- **PDF import and local storage**: Metadata lives in native SQLite. PDFs are saved to your chosen directory using configurable filename templates (File Storage Settings), with that directory as the source of truth.
- **PDF annotations**: Select text to create highlights and notes using normalized rectangle coordinates, **without modifying the original PDF**. Annotations load on demand per paper; Notebook and Mendeley sync request the full annotation view when needed.
- **Collections and organization**: Nested collections, favorites, and smart views for unfiled papers, missing PDFs, missing arXiv links, and trash, with search scoped to folders.
- **Find in Document and library search**: `Cmd/Ctrl+F` focuses library search on the Documents page and document search in a paper tab.
- **Private cloud sync**: A native Tauri sync engine connects directly to each user's own **private Qiniu Kodo bucket**, with incremental sync and content-addressed storage. arXiv PDFs are reconstructed from pinned versions without uploading duplicate files.
- **arXiv support**: Import by arXiv ID or URL with automatic PDF downloads, search arXiv by title, or find a paper in your local library by its arXiv ID or link.
- **Mendeley import**: Connect through OAuth to incrementally sync document metadata, folders, and attachments.
- **macOS** uses PDFKit native layers by default and supports native menus, keyboard shortcuts and trackpad pinch zoom. Choose **View → PDF Renderer** to switch to PDFKit (PNG) or PDF.js.
- **Linux** can display the first page of a local PDF in Fit Width mode while the remaining page sizes load. When you zoom in, the reader can sharpen the visible area first and render large pages in tiles. Inactive tabs release page images and keep your reading position.

## Technology Stack

- **Desktop shell**: Tauri 3 Alpha (Rust)
- **Frontend** uses React 19, TypeScript and Vite 7.
- **PDF rendering** uses PDFKit by default on macOS, Poppler on Linux and PDF.js (`pdfjs-dist` / `react-pdf`) on Windows. PDF.js is also available on macOS.
- **Local storage**: Native SQLite (`rusqlite`, bundled) and files on disk
- **Cloud sync**: Qiniu Kodo (`qiniu-sdk`), with credentials stored in the system keychain (`keyring`)
- **Shared domain logic**: `@lumora/shared` (entities, geometry, and sync protocol)

The codebase is an npm workspaces monorepo:

```
apps/desktop        # Tauri + React desktop application
  └─ src-tauri      # Native Rust layer (storage / sync / menus / shortcuts)
packages/shared     # Shared types and domain logic across platforms
docs                # Project website and sync protocol documentation
```

## Prerequisites

- **Node.js ≥ 22**
- **npm ≥ 11**
- **Git** (to clone the repository)
- **Stable Rust ≥ 1.95** (for `tauri dev` and native packaging) — install with [rustup](https://rustup.rs)
- **macOS**: Install Xcode Command Line Tools (`xcode-select --install`) for the C toolchain and WebKit. `rusqlite` uses bundled SQLite, so **no separate SQLite installation is required**.
- **Ubuntu / Debian**: Building the Linux desktop requires **GTK 4.14 or newer**. Ubuntu 24.04 provides compatible development packages. Install the GTK development libraries, Secret Service support for credential storage, and packaging tools. `rusqlite` uses bundled SQLite, so **no separate SQLite installation is required**:

  ```bash
  sudo apt update
  sudo apt install -y \
    libgtk-4-dev binutils libsecret-1-dev librsvg2-dev \
    build-essential pkg-config libdbus-1-dev libssl-dev patchelf file curl wget \
    libnss3 libgbm1 xdg-desktop-portal poppler-utils libpoppler-glib8
  ```

  > `libsecret`, together with a Secret Service backend such as GNOME Keyring or KWallet, securely stores cloud sync credentials. Credential reads and writes fail if the desktop session has no running Secret Service.

  Linux uses `libpoppler-glib8` to keep PDF documents open in up to two rendering processes. Install it on the host when using the AppImage or running the binary directly. Keep `poppler-utils` installed for `pdfinfo` and `pdftotext`. Lumora falls back to `pdftocairo` if the library is unavailable or the page has a different crop box.

  Linux packages include a lightweight `lumora-pdf-worker` executable. If you run the unpackaged build, keep it beside `lumora` to avoid loading Chromium libraries in the PDF workers. Without it, Lumora starts the same renderer through its desktop executable.
- **Windows**: Windows 10/11 x64 is recommended. Install [Microsoft C++ Build Tools](https://visualstudio.microsoft.com/visual-cpp-build-tools/) with **Desktop development with C++**, including the MSVC compiler and Windows SDK, and install [Microsoft Edge WebView2 Runtime](https://developer.microsoft.com/microsoft-edge/webview2/). Use the MSVC Rust toolchain:

  ```powershell
  rustup default stable-msvc
  ```

  Reopen your terminal after installation. Building an MSI also requires the Windows VBSCRIPT optional feature. If you encounter `failed to run light.exe`, check that feature using the [Tauri Windows prerequisites](https://v2.tauri.app/start/prerequisites/#windows).
- No Docker or self-hosted backend is required.

> **macOS and Linux desktop** are the primary product platforms at this stage. Features, architecture, and release quality are maintained together on both platforms. iPhone support is planned for a later stage.

## Install Dependencies

Clone the repository and install dependencies for all workspaces from the repository root. These commands work in macOS and Linux terminals and Windows PowerShell:

```bash
git clone https://github.com/luoleicn/lumora.git
cd lumora
npm ci
```

If you already have the source code, run `npm ci` from the repository root. Use `npm install` when adding or updating dependencies during development.

Cargo downloads Rust dependencies automatically on the first `tauri dev` or `tauri build`; no manual installation is needed.

## Development

Run only the frontend in a browser with Vite for quick UI work:

```bash
npm run dev:desktop
# Open the Vite URL shown in the terminal.
```

Run the native desktop application with full functionality (requires Rust):

```bash
npm run tauri:dev --workspace @lumora/desktop
```

## Build Desktop Executables

Complete the prerequisites and dependency installation first. Run all commands below from the **repository root**. They use release mode by default and build the shared package, frontend, and native Rust application automatically. There is no need to start a separate Vite server or run `npm run build` first. The first build needs network access to download Cargo dependencies and platform packaging tools, and may take longer.

| Target platform | Build host | Build command | Main output |
| --- | --- | --- | --- |
| macOS | macOS | `npm run tauri:build --workspace @lumora/desktop` | `lumora.app` |
| Linux | Linux (Ubuntu / Debian) | `npm run tauri:build:linux --workspace @lumora/desktop` | `.deb`, `.AppImage`, `lumora` binary |
| Windows | Windows (PowerShell) | `npm run tauri:build:windows --workspace @lumora/desktop` | `.msi`, `-setup.exe`, `lumora.exe` |

These steps use each platform's native build environment. Adding a Rust target on macOS alone is not enough to produce Linux or Windows distribution packages. The repository's [Release workflow](.github/workflows/release.yml) also uses separate runners for all three operating systems.

### macOS (Apple Silicon / Intel)

Build the application for your current Mac architecture:

```bash
npm run tauri:build --workspace @lumora/desktop
```

Launch the resulting application:

```bash
open apps/desktop/src-tauri/target/release/bundle/macos/lumora.app
```

You can copy the entire `lumora.app` to `/Applications`. The executable is at `lumora.app/Contents/MacOS/lumora`; keep the complete `.app` directory when distributing it. The default build produces arm64 on Apple Silicon and x86_64 on Intel.

To build a Universal application supporting both architectures on one Mac:

```bash
rustup target add aarch64-apple-darwin x86_64-apple-darwin
npm run tauri:build --workspace @lumora/desktop -- --target universal-apple-darwin
open apps/desktop/src-tauri/target/universal-apple-darwin/release/bundle/macos/lumora.app
```

To create a local DMG installer image, specify the bundle formats directly:

```bash
npm exec --workspace @lumora/desktop -- tauri build --bundles app,dmg
```

The DMG is saved to `apps/desktop/src-tauri/target/release/bundle/dmg/`. Ordinary local builds do not need an updater signing key. For Apple signing and notarization requirements when distributing to other users, see [Tauri macOS signing](https://v2.tauri.app/distribute/sign/macos/).

### Linux (Ubuntu / Debian)

After installing the Linux system dependencies, build on Linux to produce `.deb` and `.AppImage` distribution packages:

```bash
npm run tauri:build:linux --workspace @lumora/desktop
```

> `tauri:build` (used on macOS) specifies `--bundles app`, and `app` is not a valid Linux bundle type. Linux therefore uses the separate `tauri:build:linux` script (`--bundles deb,appimage`).

Linux ships [Chromium Embedded Framework (CEF)](https://v3.tauri.app/develop/cef/). macOS keeps WKWebView and Windows keeps WebView2. The first Linux build downloads CEF into `~/.cache/tauri-cef`. Set `CEF_PATH` to use another directory. Allow several GB for extraction, compilation and packaging. The app needs X11 or XWayland and uses the desktop portal for file dialogs.

Quit the previous version before upgrading. The first launch reuses `lumora.db` and PDFs on disk, imports storage, sync and workspace settings from WebKitGTK, and matches browser-only IndexedDB attachments by SHA-256. The old profile stays intact. Chromium stores its profile and attachments in `$XDG_DATA_HOME/com.lumora.desktop/cef` (under `~/.local/share` by default).

The build targets the current machine's architecture by default. The following paths use x86_64 / amd64 as an example; the actual version and architecture in filenames depend on the build output:

```text
apps/desktop/src-tauri/target/release/lumora
apps/desktop/src-tauri/target/release/bundle/deb/lumora_<version>_amd64.deb
apps/desktop/src-tauri/target/release/bundle/appimage/lumora_<version>_amd64.AppImage
```

Install and run:

```bash
sudo apt install ./apps/desktop/src-tauri/target/release/bundle/deb/lumora_*_amd64.deb
lumora

# Or run the AppImage directly (requires executable permission).
chmod +x apps/desktop/src-tauri/target/release/bundle/appimage/lumora_*_amd64.AppImage
./apps/desktop/src-tauri/target/release/bundle/appimage/lumora_*_amd64.AppImage
```

Prefer the `.deb` on Ubuntu. It installs the Chromium sandbox helper. Keep the adjacent CEF files when running the build output directly. Development builds need user namespaces or a properly installed Chromium sandbox helper. With Google Chrome installed, run `export CHROME_DEVEL_SANDBOX=/opt/google/chrome/chrome-sandbox` before `tauri:dev` or `tauri:build:linux`. The helper must be owned by root with mode 4755. This option only affects the local build directory. Packages always ship the CEF helper.

AppImage may prompt for an AppArmor profile specific to its path. Moving it may require a new profile. Linux package compatibility depends on glibc and other libraries on the build host. The Release workflow uses Ubuntu 24.04.

### Windows (x64)

Run in Windows PowerShell after setting up MSVC, the Windows SDK, WebView2, and Rust:

```powershell
npm run tauri:build:windows --workspace @lumora/desktop
```

By default, the build uses the target architecture of the current Rust toolchain. For x64 builds, outputs are located at:

```text
apps/desktop/src-tauri/target/release/lumora.exe
apps/desktop/src-tauri/target/release/bundle/msi/*.msi
apps/desktop/src-tauri/target/release/bundle/nsis/*-setup.exe
```

Double-click the MSI or `-setup.exe` to install. You can also launch the compiled executable directly on the build machine:

```powershell
.\apps\desktop\src-tauri\target\release\lumora.exe
```

Running directly still requires WebView2 on the system. Tauri downloads the relevant packaging tools when creating MSI/NSIS installers. MSI builds must run on Windows. See [Tauri Windows Installer](https://v2.tauri.app/distribute/windows-installer/) for more packaging options.

### Build Only the Binary

Run the following command on the corresponding platform to skip `.app`, `.deb`, `.AppImage`, MSI, and NSIS packaging. It still builds the frontend and embeds it in the desktop executable:

```bash
npm exec --workspace @lumora/desktop -- tauri build --no-bundle
```

The output is `apps/desktop/src-tauri/target/release/lumora` on macOS / Linux, or `lumora.exe` on Windows. The same platform runtime dependencies apply. A complete `.app` is recommended for everyday use and distribution on macOS.

These paths assume the default Cargo output directory. Passing `--target <triple>` moves outputs under `apps/desktop/src-tauri/target/<triple>/release/`. If `CARGO_TARGET_DIR` is set, use that directory and the build logs as the reference.

### Releases and Automatic Updates

Ordinary local builds do not require a GitHub token or `TAURI_SIGNING_PRIVATE_KEY`. Official releases use the [Release workflow](.github/workflows/release.yml), [macOS release script](scripts/release-macos.sh), or [Linux release script](scripts/release-linux.sh), and require an updater signing key. See [docs/updater-release.md](docs/updater-release.md) for signing and automatic update configuration. Release scripts push version tags and create GitHub Releases by default, so they should not be used as ordinary local build commands.

## Configure Cloud Sync

1. Create a **private** Qiniu Kodo bucket dedicated to your library.
2. In the application's Sync panel, enter the bucket's Access Key, Secret Key, name, region, and private download domain.
3. The Secret Key is stored only in the **operating system keychain**, never in browser storage or SQLite.
4. Each bucket hosts one library, with data under the `lumora/v1/` prefix.

See [docs/qiniu-sync.md](docs/qiniu-sync.md) for protocol, recovery, and security details.

## Mendeley Import

Authorize through OAuth in the Mendeley Sync menu to incrementally sync metadata, folders, and attachments. See [docs/mendeley-sync.md](docs/mendeley-sync.md) for coverage and pagination / media type details.

## Development Checks

Run these checks before submitting changes:

```bash
npm run typecheck
npm test
npm run build
```

For Rust, you can also run:

```bash
cd apps/desktop/src-tauri && cargo check
```

## Development Guidelines

- Keep the architecture coherent as features evolve. Prefer **reusable domain modules with clear boundaries** over one-off UI patches.
- Maintain meaningful test coverage for behavior changes, especially shared logic, data integrity, sync, annotations, and cross-platform integration.
- lumora is a cross-platform product, with macOS and Linux as the primary platforms and iPhone planned for later. iPhone support currently consists of a Tauri-compatible frontend architecture; no mobile build is available yet.

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./lib/webkitPolyfills";
import App from "./App";
import { importLinuxProfile } from "./lib/linuxProfile";
import { NoteImagePreview } from "./components/NoteImagePreview";
import { reportRuntimeError, RuntimeErrorBoundary } from "./components/RuntimeErrorBoundary";
import "./styles.css";

window.addEventListener("error", (event) => {
  reportRuntimeError("window.error", event.error ?? event.message);
});

window.addEventListener("unhandledrejection", (event) => {
  reportRuntimeError("window.unhandledrejection", event.reason);
});

const root = createRoot(document.getElementById("root")!);

async function start() {
  try {
    await importLinuxProfile();
  } catch (error) {
    reportRuntimeError("linux.profile-import", error);
    root.render(
      <main className="runtime-error-fallback" role="alert">
        <section>
          <h1>Could not import the previous Lumora profile</h1>
          <p>{String(error)}</p>
          <button type="button" onClick={() => window.location.reload()}>Retry</button>
        </section>
      </main>
    );
    return;
  }

  root.render(
    <StrictMode>
      <RuntimeErrorBoundary>
        <App />
        <NoteImagePreview />
      </RuntimeErrorBoundary>
    </StrictMode>
  );
}

void start();

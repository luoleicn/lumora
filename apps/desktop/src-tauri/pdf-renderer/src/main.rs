fn main() {
    #[cfg(target_os = "linux")]
    lumora_pdf_renderer::linux::run_worker_if_requested();
}

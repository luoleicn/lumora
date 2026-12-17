//! Native PDF rasterization, independent of Tauri and the browser runtime.
mod raster;

pub use raster::encode_png;

#[cfg(target_os = "linux")]
pub mod linux;

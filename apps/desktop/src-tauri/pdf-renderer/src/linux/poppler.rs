//! The GLib bindings are optional at runtime (especially for AppImage users).
//! Only a rendering child loads Poppler. Its GObjects stay on the same thread.
use super::Tile;
use crate::raster::encode_cairo;
use cairo::{Context, Format, ImageSurface};
use glib::{gobject_ffi::GObject, prelude::ObjectType, translate::from_glib_full, Object};
use libloading::Library;
use std::{ffi::c_char, path::Path, ptr};

pub(super) struct Poppler {
    open: unsafe extern "C" fn(
        *const c_char,
        *const c_char,
        *mut *mut glib::ffi::GError,
    ) -> *mut GObject,
    page: unsafe extern "C" fn(*mut GObject, i32) -> *mut GObject,
    size: unsafe extern "C" fn(*mut GObject, *mut f64, *mut f64),
    render: unsafe extern "C" fn(*mut GObject, *mut cairo::ffi::cairo_t),
    _library: Library,
}

impl Poppler {
    pub(super) fn load() -> Result<Self, libloading::Error> {
        // SAFETY: these are the C signatures of the versioned GLib ABI. Keep
        // the library loaded for the lifetime of all symbols and objects.
        unsafe {
            let lib = Library::new("libpoppler-glib.so.8")?;
            Ok(Self {
                open: *lib.get(c"poppler_document_new_from_file")?,
                page: *lib.get(c"poppler_document_get_page")?,
                size: *lib.get(c"poppler_page_get_size")?,
                render: *lib.get(c"poppler_page_render")?,
                _library: lib,
            })
        }
    }

    pub(super) fn document(&self, path: &Path) -> Option<Document<'_>> {
        let uri = glib::filename_to_uri(path, None).ok()?;
        // SAFETY: GLib supplies a terminated URI. The password and error
        // parameters are optional. Take ownership of the returned reference.
        let object = unsafe { (self.open)(uri.as_ptr(), ptr::null(), ptr::null_mut()) };
        if object.is_null() {
            return None;
        }
        Some(Document {
            object: unsafe { from_glib_full(object) },
            poppler: self,
        })
    }
}

pub(super) struct Document<'a> {
    object: Object,
    poppler: &'a Poppler,
}

impl Document<'_> {
    pub(super) fn render(
        &self,
        number: u32,
        pixels: u32,
        tile: Option<Tile>,
        speculative: bool,
    ) -> Option<Vec<u8>> {
        // SAFETY: self owns a live PopplerDocument, the page is transfer-full,
        // and all output pointers refer to fresh stack variables.
        let (page, width, height) = unsafe {
            let raw = (self.poppler.page)(self.object.as_ptr(), number.checked_sub(1)? as i32);
            if raw.is_null() {
                return None;
            }
            let page: Object = from_glib_full(raw);
            let (mut w, mut h) = (0., 0.);
            (self.poppler.size)(page.as_ptr(), &mut w, &mut h);
            (page, w, h)
        };
        let region = match tile {
            Some(tile) => {
                let rows = super::scaled_rows(width, height, pixels)?;
                tile.fits(pixels, rows).then_some(tile)?
            }
            None => Tile {
                width: pixels,
                height: super::page_rows(width, height, pixels)?,
                ..Tile::default()
            },
        };
        if speculative && region.width * region.height > 10_000_000 {
            return None;
        }
        let mut image =
            ImageSurface::create(Format::ARgb32, region.width as i32, region.height as i32).ok()?;
        let cr = Context::new(&image).ok()?;
        cr.set_source_rgb(1., 1., 1.);
        cr.paint().ok()?;
        let scale = f64::from(pixels) / width;
        cr.translate(-f64::from(region.x), -f64::from(region.y));
        cr.scale(scale, scale);
        // SAFETY: the page and context remain alive throughout the synchronous draw.
        unsafe { (self.poppler.render)(page.as_ptr(), cr.to_raw_none()) };
        cr.status().ok()?;
        drop(cr);
        if image.stride() != region.width as i32 * 4 {
            return None;
        }
        let mut bytes = image.data().ok()?;
        encode_cairo(&mut bytes, region.width).ok()
    }
}

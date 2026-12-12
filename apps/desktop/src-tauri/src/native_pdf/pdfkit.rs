//! Narrow synchronous bridge. All PDFKit work runs inside spawn_blocking.
use super::{NativePdfDocumentInfo, NativePdfPageInfo};
use std::ffi::{c_char, c_void, CStr, CString};

extern "C" {
    fn lumora_pdfkit(
        session: *const c_char,
        operation: *const c_char,
        input: *const u8,
        length: usize,
        page: u32,
        width: u32,
        receive: unsafe extern "C" fn(*mut c_void, *const u8, usize),
        context: *mut c_void,
    ) -> bool;
}

struct Output {
    pixel_width: u32,
    value: Result<Vec<u8>, String>,
}

unsafe extern "C" fn receive(context: *mut c_void, bytes: *const u8, length: usize) {
    // SAFETY: request lends a unique Output for this call. The bridge holds
    // NSData alive until encoding or copying the bytes has completed.
    let output = unsafe { &mut *context.cast::<Output>() };
    let data = unsafe { std::slice::from_raw_parts(bytes, length) };
    output.value = if output.pixel_width == 0 {
        Ok(data.to_vec())
    } else {
        encode_png(data, output.pixel_width).map_err(|e| e.to_string())
    };
}

fn encode_png(pixels: &[u8], width: u32) -> Result<Vec<u8>, png::EncodingError> {
    let height = pixels.len() as u32 / (width * 4);
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(png::ColorType::Rgba);
    // The preset called Fastest produces very large RGBA payloads for
    // mostly white pages. Level 1 exploits long repeating pixel runs.
    encoder.set_deflate_compression(png::DeflateCompression::Level(1));
    encoder.set_filter(png::Filter::NoFilter);
    encoder.write_header()?.write_image_data(pixels)?;
    Ok(bytes)
}

fn request(id: &str, op: &CStr, input: &[u8], page: u32, width: u32) -> Result<Vec<u8>, String> {
    if id.len() != 64 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err("Invalid PDFKit session.".into());
    }
    let key = CString::new(id).map_err(|e| e.to_string())?;
    let mut result = Output {
        pixel_width: width,
        value: Ok(Vec::new()),
    };
    // SAFETY: input and the NUL-terminated strings outlive this synchronous
    // call. PDFKit copies input bytes if the session retains them.
    let ok = unsafe {
        lumora_pdfkit(
            key.as_ptr(),
            op.as_ptr(),
            input.as_ptr(),
            input.len(),
            page,
            width,
            receive,
            std::ptr::from_mut(&mut result).cast(),
        )
    };
    if !ok {
        return Err(format!("PDFKit {} failed", op.to_string_lossy()));
    }
    result.value
}

pub(super) fn open_pdf_bytes(bytes: &[u8]) -> Result<NativePdfDocumentInfo, String> {
    use sha2::{Digest, Sha256};
    let session_id = hex::encode(Sha256::digest(bytes));
    let data = request(&session_id, c"open", bytes, 0, 0)?;
    match serde_json::from_slice::<Vec<NativePdfPageInfo>>(&data) {
        Ok(pages) => Ok(NativePdfDocumentInfo { session_id, pages }),
        Err(error) => {
            let _ = close(&session_id);
            Err(format!("Invalid PDFKit metadata: {error}"))
        }
    }
}

pub(super) fn close(id: &str) -> Result<(), String> {
    request(id, c"close", &[], 0, 0).map(drop)
}

pub(super) fn render_page(id: &str, page: u32, width: u32) -> Result<Vec<u8>, String> {
    request(id, c"render", &[], page, width)
}

pub(super) fn page_text(id: &str, page: u32) -> Result<String, String> {
    String::from_utf8(request(id, c"text", &[], page, 0)?)
        .map(|s| super::strip_non_xml_characters(&s))
        .map_err(|e| e.to_string())
}

pub(super) fn full_text(id: &str) -> Result<String, String> {
    String::from_utf8(request(id, c"search", &[], 0, 0)?).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::native_pdf::{find, NativePdfLinkTarget};

    // A blue rectangle doubles as an independent pixel reference for a link.
    // Both pages have non-zero crop origins. The second is rotated clockwise.
    fn fixture() -> Vec<u8> {
        let stream = "0 0 1 rg 70 570 120 80 re f BT /F1 14 Tf 80 500 Td (Test A&B) Tj ET";
        let contents = format!(
            "<< /Length {} >>\nstream\n{stream}\nendstream",
            stream.len()
        );
        let objects = [
            "<< /Type /Catalog /Pages 2 0 R >>",
            "<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] /MediaBox [0 0 640 840] /CropBox [10 10 610 810] /Resources << /Font << /F1 5 0 R >> >> >>",
            "<< /Type /Page /Parent 2 0 R /Annots [7 0 R 8 0 R] /Contents 6 0 R >>",
            "<< /Type /Page /Parent 2 0 R /Rotate 90 /Annots [7 0 R] /Contents 6 0 R >>",
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
            &contents,
            "<< /Type /Annot /Subtype /Link /Rect [70 570 190 650] /A << /S /URI /URI (https://example.org) >> >>",
            "<< /Type /Annot /Subtype /Link /Rect [80 480 170 520] /Dest [4 0 R /XYZ 130 570 null] >>",
        ];
        let mut pdf = "%PDF-1.7\n".to_owned();
        let mut xref = format!("xref\n0 {}\n0000000000 65535 f \n", objects.len() + 1);
        for (index, object) in objects.iter().enumerate() {
            xref.push_str(&format!("{:010} 00000 n \n", pdf.len()));
            pdf.push_str(&format!("{} 0 obj\n{object}\nendobj\n", index + 1));
        }
        pdf.push_str(&format!(
            "{xref}trailer\n<< /Size {} /Root 1 0 R >>\nstartxref\n{}\n%%EOF\n",
            objects.len() + 1,
            pdf.len()
        ));
        pdf.into_bytes()
    }

    #[test]
    fn compresses_repeated_page_pixels_losslessly() {
        let mut rgba = vec![255; 1024 * 768 * 4];
        for row in (32..768).step_by(24) {
            for x in 36..980 {
                let offset = (row * 1024 + x) * 4;
                rgba[offset..offset + 3].copy_from_slice(&[4, 19, 33]);
            }
        }
        let bytes = encode_png(&rgba, 1024).unwrap();
        assert!(bytes.len() < rgba.len() / 10);
        let mut reader = png::Decoder::new(std::io::Cursor::new(bytes))
            .read_info()
            .unwrap();
        let mut decoded = vec![0; reader.output_buffer_size().unwrap()];
        reader.next_frame(&mut decoded).unwrap();
        assert_eq!(decoded, rgba);
    }

    #[test]
    fn crop_rotation_links_text_and_retina_pixels_align() {
        let bytes = fixture();
        let doc = open_pdf_bytes(&bytes).unwrap();
        let id = &doc.session_id;
        let duplicate = open_pdf_bytes(&bytes).unwrap();
        close(&duplicate.session_id).unwrap();
        assert_eq!(doc.pages.len(), 2);
        for (i, page) in doc.pages.iter().enumerate() {
            let (w, h, x, y) = if i == 0 {
                (600., 800., 0.1, 0.2)
            } else {
                (800., 600., 0.7, 0.1)
            };
            assert_eq!((page.width, page.height), (w, h));
            let link = page.links.iter().find(|l| matches!(&l.target, NativePdfLinkTarget::External { url } if url == "https://example.org")).unwrap();
            assert!(
                (link.x - x).abs() < 0.001 && (link.y - y).abs() < 0.001,
                "{link:?}"
            );
            let image = render_page(id, i as u32 + 1, (w * 2.) as u32).unwrap();
            let mut reader = png::Decoder::new(std::io::Cursor::new(image))
                .read_info()
                .unwrap();
            let mut output = vec![0; reader.output_buffer_size().unwrap()];
            let frame = reader.next_frame(&mut output).unwrap();
            assert_eq!(
                (frame.width, frame.height),
                ((w * 2.) as u32, (h * 2.) as u32)
            );
            crate::native_pdf::layers::assert_surface_pixels(
                id,
                i as u32 + 1,
                frame.width,
                &output,
            );
            let pixel_x = ((link.x + link.width / 2.) * frame.width as f64) as usize;
            let pixel_y = ((link.y + link.height / 2.) * frame.height as f64) as usize;
            let pixel = pixel_y * frame.line_size + pixel_x * frame.color_type.samples();
            assert_eq!(&output[pixel..pixel + 3], &[0, 0, 255]);
            let text = page_text(id, i as u32 + 1).unwrap();
            assert!(text.contains("A&amp;B"), "{text}");
        }
        assert!(doc.pages[0].links.iter().any(|l| matches!(l.target, NativePdfLinkTarget::Internal {page_index:1,top:Some(y)} if (y-0.2).abs() < 0.001)), "{:?}",doc.pages[0].links);
        let hits = find::search(id, "test  a&b").unwrap();
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[1].page_index, 1);
        assert!(render_page(id, 1, 8192).is_err());
        assert!(render_page(id, 3, 512).is_err());
        close(id).unwrap();
        assert!(render_page(id, 1, 512).is_err());
        assert!(open_pdf_bytes(b"bad pdf").is_err());
    }
}

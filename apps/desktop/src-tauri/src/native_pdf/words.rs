//! LPW1 (little endian) is shared by PDFKit and Poppler. The header contains
//! a word count and the length of the optional trailing JSON link array.
//! Each word has four f32 coordinates, a u32 byte length, and UTF-8 text.
use quick_xml::{events::Event, Reader};

pub(super) fn from_poppler(markup: &str) -> Result<Vec<u8>, String> {
    let mut reader = Reader::from_str(markup);
    let mut out = b"LPW1\0\0\0\0\0\0\0\0".to_vec();
    let mut count = 0u32;
    while count < 5000 {
        let tag = match reader.read_event().map_err(|e| e.to_string())? {
            Event::Start(tag) if tag.local_name().as_ref() == b"word" => tag,
            Event::Eof => break,
            _ => continue,
        };
        let mut rect = [f32::NAN; 4];
        for attr in tag.attributes() {
            let attr = attr.map_err(|e| e.to_string())?;
            let index = match attr.key.as_ref() {
                b"xMin" => 0,
                b"yMin" => 1,
                b"xMax" => 2,
                b"yMax" => 3,
                _ => continue,
            };
            rect[index] = std::str::from_utf8(&attr.value)
                .ok()
                .and_then(|s| s.parse().ok())
                .unwrap_or(f32::NAN);
        }
        let raw = reader.read_text(tag.name()).map_err(|e| e.to_string())?;
        if !rect.iter().all(|n| n.is_finite()) || rect[0] >= rect[2] || rect[1] >= rect[3] {
            continue;
        }
        let raw = raw.decode().map_err(|e| e.to_string())?;
        let text = quick_xml::escape::unescape(&raw).map_err(|e| e.to_string())?;
        if text.is_empty() {
            continue;
        }
        for coord in rect {
            out.extend_from_slice(&coord.to_le_bytes());
        }
        out.extend_from_slice(&(text.len() as u32).to_le_bytes());
        out.extend_from_slice(text.as_bytes());
        count += 1;
    }
    out[4..8].copy_from_slice(&count.to_le_bytes());
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn converts_poppler_bbox_output_without_a_browser_dom() {
        let bytes = from_poppler(
            r#"<html><word xMin="2.5" yMin="4" xMax="7" yMax="8">书&amp;&#65;</word>
        <word xMin="bad" yMin="0" xMax="1" yMax="2">bad</word></html>"#,
        )
        .unwrap();
        assert_eq!(&bytes[..12], b"LPW1\x01\0\0\0\0\0\0\0");
        assert_eq!(&bytes[12..16], &2.5f32.to_le_bytes());
        assert_eq!(&bytes[32..], "书&A".as_bytes());
        assert!(from_poppler("<word>").is_err());
    }
}

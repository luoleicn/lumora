//! Shared lossless encoder for native page images.
pub fn encode_png(pixels: &[u8], width: u32) -> Result<Vec<u8>, png::EncodingError> {
    encode(pixels, width, png::ColorType::Rgba, png::Filter::NoFilter)
}

// Cairo draws on white. Compact pages with exactly equal channels in the
// original buffer, without allocating a second full-page pixel array.
#[cfg(target_os = "linux")]
pub(super) fn encode_cairo(pixels: &mut [u8], width: u32) -> Result<Vec<u8>, png::EncodingError> {
    // Compare R/G and G/B in parallel. Stop at the first block with colour.
    let gray = pixels.chunks(65536).all(|block| {
        block.chunks_exact(4).fold(0, |different, pixel| {
            let argb = u32::from_ne_bytes(pixel.try_into().unwrap());
            different | ((argb ^ (argb >> 8)) & 0xffff) | (!argb & 0xff00_0000)
        }) == 0
    });
    if gray {
        let length = pixels.len() / 4;
        for i in 0..length {
            pixels[i] = pixels[4 * i + 1];
        }
        let samples = &pixels[..length];
        // Scans often have similar neighbouring rows, while a mostly
        // white text page compresses faster without a predictor.
        let ink = samples.iter().step_by(97).filter(|&&p| p != 255).count();
        let filter = if ink > length / (97 * 3) {
            png::Filter::Up
        } else {
            png::Filter::NoFilter
        };
        return encode(samples, width, png::ColorType::Grayscale, filter);
    }
    for pixel in pixels.chunks_exact_mut(4) {
        #[cfg(target_endian = "little")]
        pixel.swap(0, 2);
        #[cfg(target_endian = "big")]
        pixel.rotate_left(1);
    }
    encode_png(pixels, width)
}

fn encode(
    pixels: &[u8],
    width: u32,
    color: png::ColorType,
    filter: png::Filter,
) -> Result<Vec<u8>, png::EncodingError> {
    let height = pixels.len() as u32 / (width * color.samples() as u32);
    let mut bytes = Vec::new();
    let mut encoder = png::Encoder::new(&mut bytes, width, height);
    encoder.set_color(color);
    // The preset called Fastest produces very large RGBA payloads for
    // mostly white pages. Level 1 exploits long repeating pixel runs.
    encoder.set_deflate_compression(png::DeflateCompression::Level(1));
    encoder.set_filter(filter);
    encoder.write_header()?.write_image_data(pixels)?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::encode_png;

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

    #[cfg(target_os = "linux")]
    #[test]
    fn cairo_preserves_grays_and_a_single_coloured_pixel_in_the_last_block() {
        let pixels: Vec<_> = (0..=255u32).cycle().take(256 * 128).collect();
        for colour in [false, true] {
            let mut argb: Vec<_> = pixels
                .iter()
                .flat_map(|p| (0xff000000u32 | (p * 0x010101)).to_ne_bytes())
                .collect();
            if colour {
                let last = argb.len() - 4;
                argb[last..].copy_from_slice(&0xfffefdfdu32.to_ne_bytes());
            }
            let encoded = super::encode_cairo(&mut argb, 256).unwrap();
            let mut reader = png::Decoder::new(std::io::Cursor::new(encoded))
                .read_info()
                .unwrap();
            let mut raw = vec![0; reader.output_buffer_size().unwrap()];
            let frame = reader.next_frame(&mut raw).unwrap();
            assert_eq!((frame.width, frame.height), (256, 128));
            if colour {
                assert_eq!(frame.color_type, png::ColorType::Rgba);
                assert_eq!(&raw[raw.len() - 4..], &[254, 253, 253, 255]);
            } else {
                assert_eq!(frame.color_type, png::ColorType::Grayscale);
                assert!(raw.iter().copied().eq(pixels.iter().map(|n| *n as u8)));
            }
        }
    }
}

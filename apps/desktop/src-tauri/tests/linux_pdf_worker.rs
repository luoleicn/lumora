// Exercise the actual desktop entry point without starting CEF or a display.
#![cfg(target_os = "linux")]

use lopdf::{dictionary, Document, Stream};
use std::{
    io::{Cursor, Read, Write},
    os::{fd::OwnedFd, unix::net::UnixStream},
    process::{Command, Stdio},
};

fn fixture() -> Vec<u8> {
    let mut pdf = Document::with_version("1.7");
    let pages = pdf.new_object_id();
    let stream = pdf.add_object(Stream::new(
        dictionary! {},
        b"1 0 0 rg 0 0 60 100 re f".to_vec(),
    ));
    let kids = [0, 90].map(|rotation| {
        pdf.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages, "Rotate" => rotation, "Contents" => stream,
        })
        .into()
    });
    pdf.objects.insert(
        pages,
        dictionary! {
            "Type" => "Pages", "Kids" => kids.to_vec(), "Count" => 2,
            "MediaBox" => vec![0.into(), 0.into(), 300.into(), 400.into()],
            "Resources" => dictionary! {},
        }
        .into(),
    );
    let catalog = pdf.add_object(dictionary! {"Type" => "Catalog", "Pages" => pages});
    pdf.trailer.set("Root", catalog);
    let mut bytes = vec![];
    pdf.save_to(&mut bytes).unwrap();
    bytes
}

#[test]
fn renders_multiple_pages_in_one_process_and_exits_at_eof() {
    exercise_worker(None);
}

#[test]
fn a_speculative_render_never_changes_the_first_requested_region() {
    exercise_worker(Some(600));
}

fn exercise_worker(hint: Option<u32>) {
    let temp = tempfile::NamedTempFile::new().unwrap();
    std::fs::write(temp.path(), fixture()).unwrap();
    let file = std::fs::File::open(temp.path()).unwrap();
    temp.close().unwrap();
    let (mut channel, peer) = UnixStream::pair().unwrap();
    channel
        .set_read_timeout(Some(std::time::Duration::from_secs(10)))
        .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_lumora"))
        .arg("--lumora-pdf-worker")
        .args(hint.map(|pixels| pixels.to_string()))
        .stdin(file)
        .stdout(Stdio::from(OwnedFd::from(peer)))
        .spawn()
        .unwrap();
    let mut request = |page: u32, width: u32, [x, y, w, h]: [u32; 4]| {
        let fields = [page, width, x, y, w, h].map(u32::to_le_bytes);
        channel.write_all(fields.as_flattened()).unwrap();
        let mut size = [0; 4];
        channel.read_exact(&mut size).unwrap();
        let len = u32::from_le_bytes(size);
        assert_ne!(len, u32::MAX, "install libpoppler-glib8 to test rendering");
        assert!(len < 1_000_000);
        let mut png = vec![0; len as usize];
        channel.read_exact(&mut png).unwrap();
        png
    };
    if hint.is_some() {
        let bytes = request(1, 600, [0, 640, 100, 80]);
        let image = png::Decoder::new(Cursor::new(bytes)).read_info().unwrap();
        assert_eq!((image.info().width, image.info().height), (100, 80));
    }
    assert!(request(0, 600, [0; 4]).is_empty());
    assert!(request(1, 0, [0; 4]).is_empty());
    assert!(request(1, 600, [590, 0, 20, 20]).is_empty());
    assert!(request(1, 8192, [0, 0, 8192, 4096]).is_empty());
    assert!(request(1, 8192, [0; 4]).is_empty());
    assert!(!request(1, 8192, [0, 0, 1280, 1280]).is_empty());
    assert!(!request(1, 3200, [300, 30, 2560, 1600]).is_empty());
    assert!(request(1, 3200, [300, 30, 2560, 1700]).is_empty());
    for (page, width, height, red_y) in [(1, 600, 800, 720), (2, 400, 300, 30)] {
        let mut reader = png::Decoder::new(Cursor::new(request(page, width, [0; 4])))
            .read_info()
            .unwrap();
        let mut buf = vec![0; reader.output_buffer_size().unwrap()];
        let frame = reader.next_frame(&mut buf).unwrap();
        assert_eq!((frame.width, frame.height), (width, height));
        assert_eq!(frame.color_type, png::ColorType::Rgba);
        let red = frame.line_size * red_y + 40 * 4;
        assert_eq!(&buf[red..red + 4], &[255, 0, 0, 255]);
        assert_eq!(&buf[frame.line_size / 2..][..4], &[255; 4]);
        // A tile across the red/white boundary must agree with the same
        // region in a normal and a clockwise rotated full page.
        let top = red_y - 10;
        let tile = request(page, width, [25, top as u32, 150, 24]);
        let mut reader = png::Decoder::new(Cursor::new(tile)).read_info().unwrap();
        let mut data = vec![0; reader.output_buffer_size().unwrap()];
        let region = reader.next_frame(&mut data).unwrap();
        assert_eq!((region.width, region.height), (150, 24));
        for (i, line) in data.chunks_exact(region.line_size).enumerate() {
            let at = (top + i) * frame.line_size + 25 * 4;
            assert_eq!(line, &buf[at..at + region.line_size]);
        }
    }
    drop(channel);
    assert!(child.wait().unwrap().success());
}

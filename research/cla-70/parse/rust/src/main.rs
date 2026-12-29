// parse-lines: parses every line of the given JSONL files into a generic value and prints the totals.
use std::fs::File;
use std::io::{BufRead, BufReader};

fn main() {
    let (mut lines, mut bytes, mut failed) = (0usize, 0usize, 0usize);
    for path in std::env::args().skip(1) {
        let mut reader = BufReader::with_capacity(1 << 20, File::open(&path).expect("open"));
        let mut line = Vec::new();
        loop {
            line.clear();
            if reader.read_until(b'\n', &mut line).expect("read") == 0 {
                break;
            }
            let trimmed = line.strip_suffix(b"\n").unwrap_or(&line);
            if trimmed.is_empty() {
                continue;
            }
            if serde_json::from_slice::<serde_json::Value>(trimmed).is_err() {
                failed += 1;
            }
            lines += 1;
            bytes += trimmed.len();
        }
    }
    println!("lines {} bytes {} failed {}", lines, bytes, failed);
}

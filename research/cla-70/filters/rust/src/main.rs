// cut-images: copies JSONL files to stdout and empties every long base64 "data" string.
// A value is cut when it follows `"data":"`, is at least 1000 bytes long and holds base64 characters only.
use memchr::{memchr, memmem};
use std::fs::File;
use std::io::{self, BufRead, BufReader, BufWriter, Write};

const MIN_CUT: usize = 1000;
const KEY: &[u8] = b"\"data\":\"";

fn base64_table() -> [bool; 256] {
    let mut table = [false; 256];
    for &c in b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=" {
        table[c as usize] = true;
    }
    table
}

fn cut(line: &[u8], finder: &memmem::Finder, table: &[bool; 256], out: &mut impl Write) -> io::Result<()> {
    let mut from = 0;
    let mut at = finder.find(line);
    while let Some(found) = at {
        let start = found + KEY.len();
        let Some(length) = memchr(b'"', &line[start..]) else { break };
        let end = start + length;
        if length >= MIN_CUT && line[start..end].iter().all(|&c| table[c as usize]) {
            out.write_all(&line[from..start])?;
            from = end;
        }
        at = finder.find(&line[end + 1..]).map(|next| end + 1 + next);
    }
    out.write_all(&line[from..])
}

fn main() -> io::Result<()> {
    let table = base64_table();
    let finder = memmem::Finder::new(KEY);
    let stdout = io::stdout();
    let mut out = BufWriter::with_capacity(1 << 20, stdout.lock());
    let mut line: Vec<u8> = Vec::with_capacity(1 << 20);
    for path in std::env::args().skip(1) {
        let mut reader = BufReader::with_capacity(1 << 20, File::open(&path)?);
        loop {
            line.clear();
            if reader.read_until(b'\n', &mut line)? == 0 {
                break;
            }
            cut(&line, &finder, &table, &mut out)?;
        }
    }
    out.flush()
}

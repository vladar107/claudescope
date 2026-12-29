// cut-images: copies JSONL files to stdout and empties every long base64 "data" string.
// A value is cut when it follows `"data":"`, is at least 1000 bytes long and holds base64 characters only.
package main

import (
	"bufio"
	"bytes"
	"errors"
	"fmt"
	"io"
	"os"
)

const minCut = 1000

var key = []byte(`"data":"`)
var base64Byte [256]bool

func init() {
	for _, c := range []byte("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=") {
		base64Byte[c] = true
	}
}

func allBase64(value []byte) bool {
	for _, c := range value {
		if !base64Byte[c] {
			return false
		}
	}
	return true
}

func cut(line []byte, out *bufio.Writer) {
	from := 0
	at := bytes.Index(line, key)
	for at != -1 {
		start := at + len(key)
		length := bytes.IndexByte(line[start:], '"')
		if length == -1 {
			break
		}
		end := start + length
		if length >= minCut && allBase64(line[start:end]) {
			out.Write(line[from:start])
			from = end
		}
		next := bytes.Index(line[end+1:], key)
		if next == -1 {
			break
		}
		at = end + 1 + next
	}
	out.Write(line[from:])
}

func process(path string, out *bufio.Writer) error {
	file, err := os.Open(path)
	if err != nil {
		return err
	}
	defer file.Close()
	reader := bufio.NewReaderSize(file, 1<<20)
	var long []byte
	for {
		part, err := reader.ReadSlice('\n')
		if errors.Is(err, bufio.ErrBufferFull) {
			long = append(long, part...)
			continue
		}
		if err != nil && err != io.EOF {
			return err
		}
		line := part
		if len(long) > 0 {
			long = append(long, part...)
			line = long
		}
		if len(line) > 0 {
			cut(line, out)
		}
		long = long[:0]
		if err == io.EOF {
			return nil
		}
	}
}

func main() {
	out := bufio.NewWriterSize(os.Stdout, 1<<20)
	defer out.Flush()
	for _, path := range os.Args[1:] {
		if err := process(path, out); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
	}
}

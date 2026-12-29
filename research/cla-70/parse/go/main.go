// parse-lines: parses every line of the given JSONL files into a generic value and prints the totals.
package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
)

func main() {
	var lines, bytes, failed int
	for _, path := range os.Args[1:] {
		file, err := os.Open(path)
		if err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(1)
		}
		scanner := bufio.NewScanner(file)
		scanner.Buffer(make([]byte, 1<<20), 1<<30)
		for scanner.Scan() {
			line := scanner.Bytes()
			if len(line) == 0 {
				continue
			}
			var value any
			if err := json.Unmarshal(line, &value); err != nil {
				failed++
			}
			lines++
			bytes += len(line)
		}
		file.Close()
	}
	fmt.Printf("lines %d bytes %d failed %d\n", lines, bytes, failed)
}

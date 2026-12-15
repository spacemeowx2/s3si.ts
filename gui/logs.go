package main

import (
	"bufio"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// LogStore keeps the last lines of every profile in memory and appends them
// to a file under the profile's directory.
type LogStore struct {
	mu       sync.Mutex
	buf      map[string][]LogEntry
	observer func(LogEntry)
}

const logLimit = 2000

func NewLogStore() *LogStore {
	return &LogStore{buf: map[string][]LogEntry{}}
}

// SetObserver receives every appended entry, for the native UI.
func (s *LogStore) SetObserver(fn func(LogEntry)) {
	s.mu.Lock()
	s.observer = fn
	s.mu.Unlock()
}

func (s *LogStore) Append(profileID, path, stream, text string) LogEntry {
	entry := LogEntry{
		ProfileID: profileID,
		At:        time.Now().UTC().Format(time.RFC3339),
		Stream:    stream,
		Text:      strings.TrimRight(text, "\r\n"),
	}
	s.mu.Lock()
	b := append(s.buf[profileID], entry)
	if len(b) > logLimit {
		b = b[len(b)-logLimit:]
	}
	s.buf[profileID] = b
	s.mu.Unlock()

	if path != "" {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err == nil {
			if f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600); err == nil {
				_, _ = f.WriteString(entry.At + " [" + entry.Stream + "] " + entry.Text + "\n")
				_ = f.Close()
			}
		}
	}
	s.mu.Lock()
	observer := s.observer
	s.mu.Unlock()
	if observer != nil {
		observer(entry)
	}
	return entry
}

func (s *LogStore) List(profileID, path string, limit int) []LogEntry {
	s.mu.Lock()
	b := s.buf[profileID]
	s.mu.Unlock()
	if len(b) == 0 && path != "" {
		// The app was restarted: restore what the profile already logged.
		b = readLogFile(profileID, path, limit)
	}
	if limit > 0 && len(b) > limit {
		b = b[len(b)-limit:]
	}
	out := make([]LogEntry, len(b))
	copy(out, b)
	return out
}

func readLogFile(profileID, path string, limit int) []LogEntry {
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	var entries []LogEntry
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for sc.Scan() {
		line := sc.Text()
		at, stream, text := parseLogLine(line)
		entries = append(entries, LogEntry{
			ProfileID: profileID,
			At:        at,
			Stream:    stream,
			Text:      text,
		})
		if limit > 0 && len(entries) > limit*2 {
			entries = entries[len(entries)-limit:]
		}
	}
	return entries
}

// parseLogLine reads "<RFC3339> [stream] text" as written by Append.
func parseLogLine(line string) (at, stream, text string) {
	sp := strings.IndexByte(line, ' ')
	if sp < 0 {
		return "", "", line
	}
	at = line[:sp]
	rest := line[sp+1:]
	if strings.HasPrefix(rest, "[") {
		if end := strings.IndexByte(rest, ']'); end > 0 {
			stream = rest[1:end]
			rest = strings.TrimPrefix(rest[end+1:], " ")
		}
	}
	return at, stream, rest
}

func (s *LogStore) Clear(profileID, path string) error {
	s.mu.Lock()
	delete(s.buf, profileID)
	s.mu.Unlock()
	if path != "" {
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return nil
}

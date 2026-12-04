package main

import (
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"
)

// LogStore keeps the last lines of every profile in memory and appends them
// to a file under the profile's directory.
type LogStore struct {
	mu  sync.Mutex
	buf map[string][]LogEntry
}

const logLimit = 600

func NewLogStore() *LogStore {
	return &LogStore{buf: map[string][]LogEntry{}}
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
	LogAppended.Broadcast(entry)
	return entry
}

func (s *LogStore) List(profileID string, limit int) []LogEntry {
	s.mu.Lock()
	defer s.mu.Unlock()
	b := s.buf[profileID]
	if limit > 0 && len(b) > limit {
		b = b[len(b)-limit:]
	}
	out := make([]LogEntry, len(b))
	copy(out, b)
	return out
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

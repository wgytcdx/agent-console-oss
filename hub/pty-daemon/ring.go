package main

import (
	"unicode/utf8"
)

const (
	DefaultScrollbackBytes = 4 * 1024 * 1024 // 4 MiB (DEC-08 locked)
	MinScrollbackBytes     = 4 * 1024
	MaxScrollbackBytes     = 64 * 1024 * 1024
)

// RingBuffer is a byte-bounded circular scrollback buffer with monotonic uint64
// byte cursors and UTF-8 / ANSI escape-sequence safe replay boundary alignment.
// Callers must synchronize access externally.
type RingBuffer struct {
	buf        []byte
	cap        int
	writePos   int
	length     int
	cursor     uint64
	rawStart   uint64
	validStart uint64
}

func NewRingBuffer(capacity int) *RingBuffer {
	if capacity <= 0 {
		capacity = DefaultScrollbackBytes
	}
	if capacity < MinScrollbackBytes {
		capacity = MinScrollbackBytes
	}
	if capacity > MaxScrollbackBytes {
		capacity = MaxScrollbackBytes
	}
	return &RingBuffer{
		buf: make([]byte, capacity),
		cap: capacity,
	}
}

func (r *RingBuffer) Capacity() int      { return r.cap }
func (r *RingBuffer) Cursor() uint64     { return r.cursor }
func (r *RingBuffer) RawStart() uint64   { return r.rawStart }
func (r *RingBuffer) ValidStart() uint64 { return r.validStart }

// Append writes p into the circular buffer and returns the updated cursor.
func (r *RingBuffer) Append(p []byte) uint64 {
	n := len(p)
	if n == 0 {
		return r.cursor
	}
	if n >= r.cap {
		copy(r.buf, p[n-r.cap:])
		r.writePos = 0
		r.length = r.cap
		r.cursor += uint64(n)
		r.rawStart = r.cursor - uint64(r.cap)
		r.validStart = r.alignBoundary(r.rawStart)
		return r.cursor
	}

	first := r.cap - r.writePos
	if first >= n {
		copy(r.buf[r.writePos:r.writePos+n], p)
	} else {
		copy(r.buf[r.writePos:], p[:first])
		copy(r.buf[0:n-first], p[first:])
	}
	r.writePos = (r.writePos + n) % r.cap
	r.cursor += uint64(n)

	if r.length+n <= r.cap {
		r.length += n
		// No overwrite occurred yet; rawStart and validStart stay 0.
	} else {
		r.length = r.cap
		r.rawStart = r.cursor - uint64(r.cap)
		if r.validStart < r.rawStart {
			r.validStart = r.alignBoundary(r.rawStart)
		}
	}
	return r.cursor
}

// Snapshot atomically copies [start .. cursor] for replay given a client's lastCursor.
// If lastCursor < validStart or lastCursor > cursor, start is clamped to validStart
// and truncated is reported as true (whenever validStart > 0 or lastCursor > cursor).
func (r *RingBuffer) Snapshot(lastCursor uint64) (data []byte, start uint64, snapCursor uint64, validStart uint64, truncated bool) {
	snapCursor = r.cursor
	validStart = r.validStart
	start = lastCursor

	if start > snapCursor {
		start = validStart
		truncated = true
	} else if start < validStart {
		start = validStart
		truncated = true
	}

	if start >= snapCursor {
		return nil, snapCursor, snapCursor, validStart, truncated
	}
	data = r.readRange(start, snapCursor)
	return data, start, snapCursor, validStart, truncated
}

func (r *RingBuffer) byteAt(absOffset uint64) byte {
	// absOffset must be in [r.rawStart, r.cursor).
	oldestIdx := (r.writePos - r.length + r.cap) % r.cap
	delta := int(absOffset - r.rawStart)
	return r.buf[(oldestIdx+delta)%r.cap]
}

func (r *RingBuffer) readRange(from, to uint64) []byte {
	if from < r.rawStart {
		from = r.rawStart
	}
	if to > r.cursor {
		to = r.cursor
	}
	if from >= to {
		return nil
	}
	count := int(to - from)
	out := make([]byte, count)
	oldestIdx := (r.writePos - r.length + r.cap) % r.cap
	startIdx := (oldestIdx + int(from-r.rawStart)) % r.cap
	first := r.cap - startIdx
	if first >= count {
		copy(out, r.buf[startIdx:startIdx+count])
	} else {
		copy(out[:first], r.buf[startIdx:])
		copy(out[first:], r.buf[:count-first])
	}
	return out
}

// alignBoundary advances from a raw overwrite point to the next safe replay
// offset that cannot split a multi-byte UTF-8 rune or a truncated ANSI ESC/CSI/OSC
// escape sequence.
func (r *RingBuffer) alignBoundary(raw uint64) uint64 {
	avail := int(r.cursor - raw)
	if avail <= 0 {
		return r.cursor
	}

	// Copy a bounded prefix so boundary scanning is simple, linear, and fast.
	maxScan := 4096
	if maxScan > avail {
		maxScan = avail
	}
	sample := r.readRange(raw, raw+uint64(maxScan))

	// Strategy 1: If a newline '\n' appears within the lookahead window (and not
	// at the very end leaving an empty buffer unless unavoidable), align right
	// after '\n'. '\n' (0x0A) can never appear inside a UTF-8 sequence or a
	// standard CSI/SGR sequence, so starting on the next line guarantees zero
	// half-rune and zero truncated-ANSI artifacts.
	for i := 0; i < len(sample); i++ {
		if sample[i] == '\n' {
			next := i + 1
			if next < len(sample) {
				next = advancePastUTF8AndAnsiFragments(sample, next)
			}
			return raw + uint64(next)
		}
	}

	// Strategy 2 (single giant line / TUI stream without '\n'):
	// Skip broken UTF-8 continuation bytes and headless ANSI escape fragments.
	pos := advancePastUTF8AndAnsiFragments(sample, 0)
	if pos > len(sample) {
		pos = len(sample)
	}
	return raw + uint64(pos)
}

func advancePastUTF8AndAnsiFragments(sample []byte, start int) int {
	pos := start
	n := len(sample)

	// 1. Skip any leading UTF-8 continuation bytes (0x80..0xBF) or invalid UTF-8 lead bytes.
	pos = skipInvalidUTF8Lead(sample, pos)
	if pos >= n {
		return n
	}

	// 2. If starting directly at ESC (0x1B):
	//    - If it's ESC '\' (OSC String Terminator left over from a cut OSC), skip those 2 bytes.
	//    - Otherwise ESC begins a brand-new escape sequence, which is already clean!
	if sample[pos] == 0x1b {
		if pos+1 < n && sample[pos+1] == '\\' {
			return skipInvalidUTF8Lead(sample, pos+2)
		}
		return pos
	}

	// 3. Detect headless ANSI fragments (where leading ESC or ESC[ was overwritten):
	//    a) Starts with '[' followed by CSI params/intermediates/final byte (e.g. "[38;2;255;0;0m")
	if sample[pos] == '[' {
		if end := matchCSIParamsAndFinal(sample, pos+1); end > 0 {
			return skipInvalidUTF8Lead(sample, end)
		}
	}
	//    b) Starts with ']' (headless OSC) -> skip to BEL (0x07) or ST (ESC '\') within 256 bytes.
	if sample[pos] == ']' {
		limit := pos + 256
		if limit > n {
			limit = n
		}
		for i := pos + 1; i < limit; i++ {
			if sample[i] == 0x07 {
				return skipInvalidUTF8Lead(sample, i+1)
			}
			if sample[i] == 0x1b && i+1 < limit && sample[i+1] == '\\' {
				return skipInvalidUTF8Lead(sample, i+2)
			}
		}
	}
	//    c) Headless mid-CSI parameter tail like "38;2;255;128;0m", ";2;128;0m", "?2004h", "0m", "m":
	//       Check if an ESC appears within the next 128 bytes (indicating an ANSI stream without '\n').
	//       If so, aligning to the next ESC (skipping ST if ESC '\') eliminates any truncated ANSI
	//       tail (even a single trailing 'm' or OSC title text) with at most 128B skipped!
	escLimit := pos + 128
	if escLimit > n {
		escLimit = n
	}
	for i := pos; i < escLimit; i++ {
		if sample[i] == 0x1b {
			if i+1 < n && sample[i+1] == '\\' {
				return skipInvalidUTF8Lead(sample, i+2)
			}
			return i
		}
	}

	//    d) Even without a nearby ESC, if the prefix unmistakably matches a CSI param tail
	//       with ';' or '?' ending in a CSI final byte (e.g. ";2;10;20;30m" or "?25h"), skip it.
	if end := matchUnambiguousCSITail(sample, pos); end > 0 {
		return skipInvalidUTF8Lead(sample, end)
	}

	return pos
}

func skipInvalidUTF8Lead(b []byte, pos int) int {
	n := len(b)
	for pos < n {
		c := b[pos]
		// Continuation byte 10xxxxxx
		if (c & 0xC0) == 0x80 {
			pos++
			continue
		}
		// ASCII byte 0xxxxxxx is always valid
		if c < 0x80 {
			return pos
		}
		// Multi-byte UTF-8 lead byte: verify we have a valid complete rune (unless near sample end)
		r, size := utf8.DecodeRune(b[pos:])
		if r == utf8.RuneError && size == 1 {
			// If we're at the very end of the buffer (<=3 bytes remaining), might just be an
			// incomplete trailing rune rather than an invalid start; still safer to skip if invalid lead.
			if c < 0xC2 || c > 0xF4 || n-pos >= 4 {
				pos++
				continue
			}
		}
		return pos
	}
	return n
}

func matchCSIParamsAndFinal(b []byte, pos int) int {
	n := len(b)
	limit := pos + 64
	if limit > n {
		limit = n
	}
	i := pos
	for i < limit && b[i] >= 0x30 && b[i] <= 0x3F {
		i++
	}
	for i < limit && b[i] >= 0x20 && b[i] <= 0x2F {
		i++
	}
	if i < limit && b[i] >= 0x40 && b[i] <= 0x7E {
		return i + 1
	}
	return -1
}

func matchUnambiguousCSITail(b []byte, pos int) int {
	n := len(b)
	limit := pos + 48
	if limit > n {
		limit = n
	}
	i := pos
	hasDelimiter := false
	for i < limit && b[i] >= 0x30 && b[i] <= 0x3F {
		if b[i] == ';' || b[i] == '?' || b[i] == ':' {
			hasDelimiter = true
		}
		i++
	}
	if !hasDelimiter {
		return -1
	}
	for i < limit && b[i] >= 0x20 && b[i] <= 0x2F {
		i++
	}
	if i < limit && b[i] >= 0x40 && b[i] <= 0x7E {
		return i + 1
	}
	return -1
}

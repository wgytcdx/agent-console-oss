package main

import (
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
)

const (
	FrameVersion byte = 1

	FrameCtrl        byte = 1
	FrameStdin       byte = 2
	FrameStdout      byte = 3
	FrameReplayChunk byte = 4

	FrameHeaderSize = 5
	MaxFramePayload = 16 * 1024 * 1024 // 16 MiB hard safety limit
)

var (
	ErrUnsupportedVersion = errors.New("unsupported frame version")
	ErrFrameTooLarge      = errors.New("frame payload exceeds limit")
	ErrMalformedPayload   = errors.New("malformed frame payload")
)

type Frame struct {
	Type    byte
	Payload []byte
}

func EncodeFrame(frameType byte, payload []byte) []byte {
	out := make([]byte, FrameHeaderSize+len(payload))
	out[0] = (FrameVersion << 4) | (frameType & 0x0F)
	binary.BigEndian.PutUint32(out[1:5], uint32(len(payload)))
	copy(out[FrameHeaderSize:], payload)
	return out
}

func EncodeCtrlFrame(v any) ([]byte, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	return EncodeFrame(FrameCtrl, b), nil
}

// EncodeStdinFrame encodes [2B sid_len][sid][raw_bytes].
func EncodeStdinFrame(sessionID string, raw []byte) []byte {
	sid := []byte(sessionID)
	payload := make([]byte, 2+len(sid)+len(raw))
	binary.BigEndian.PutUint16(payload[0:2], uint16(len(sid)))
	copy(payload[2:2+len(sid)], sid)
	copy(payload[2+len(sid):], raw)
	return EncodeFrame(FrameStdin, payload)
}

// EncodeDataFrame encodes stdout or replay_chunk:
// [2B uint16BE sid_len][sid UTF-8][8B uint64BE end_cursor][raw_bytes].
func EncodeDataFrame(frameType byte, sessionID string, endCursor uint64, raw []byte) []byte {
	sid := []byte(sessionID)
	payload := make([]byte, 2+len(sid)+8+len(raw))
	binary.BigEndian.PutUint16(payload[0:2], uint16(len(sid)))
	copy(payload[2:2+len(sid)], sid)
	binary.BigEndian.PutUint64(payload[2+len(sid):2+len(sid)+8], endCursor)
	copy(payload[2+len(sid)+8:], raw)
	return EncodeFrame(frameType, payload)
}

func DecodeStdinPayload(payload []byte) (sessionID string, raw []byte, err error) {
	if len(payload) < 2 {
		return "", nil, ErrMalformedPayload
	}
	sidLen := int(binary.BigEndian.Uint16(payload[0:2]))
	if 2+sidLen > len(payload) {
		return "", nil, ErrMalformedPayload
	}
	return string(payload[2 : 2+sidLen]), payload[2+sidLen:], nil
}

func DecodeDataPayload(payload []byte) (sessionID string, endCursor uint64, raw []byte, err error) {
	if len(payload) < 10 {
		return "", 0, nil, ErrMalformedPayload
	}
	sidLen := int(binary.BigEndian.Uint16(payload[0:2]))
	if 2+sidLen+8 > len(payload) {
		return "", 0, nil, ErrMalformedPayload
	}
	sessionID = string(payload[2 : 2+sidLen])
	endCursor = binary.BigEndian.Uint64(payload[2+sidLen : 2+sidLen+8])
	raw = payload[2+sidLen+8:]
	return sessionID, endCursor, raw, nil
}

func ReadFrame(r io.Reader) (Frame, error) {
	var hdr [FrameHeaderSize]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return Frame{}, err
	}
	ver := hdr[0] >> 4
	if ver != FrameVersion {
		return Frame{}, fmt.Errorf("%w: got %d", ErrUnsupportedVersion, ver)
	}
	frameType := hdr[0] & 0x0F
	length := binary.BigEndian.Uint32(hdr[1:5])
	if length > MaxFramePayload {
		return Frame{}, fmt.Errorf("%w: %d", ErrFrameTooLarge, length)
	}
	payload := make([]byte, length)
	if length > 0 {
		if _, err := io.ReadFull(r, payload); err != nil {
			return Frame{}, err
		}
	}
	return Frame{Type: frameType, Payload: payload}, nil
}

type CtrlRequest struct {
	ReqID           string            `json:"req_id,omitempty"`
	Op              string            `json:"op"`
	ID              string            `json:"id,omitempty"`
	Command         string            `json:"command,omitempty"`
	Args            []string          `json:"args,omitempty"`
	Cwd             string            `json:"cwd,omitempty"`
	Env             map[string]string `json:"env,omitempty"`
	Cols            int               `json:"cols,omitempty"`
	Rows            int               `json:"rows,omitempty"`
	ScrollbackBytes int               `json:"scrollback_bytes,omitempty"`
	LastCursor      uint64            `json:"last_cursor,omitempty"`
	Mode            string            `json:"mode,omitempty"`
	Signal          json.RawMessage   `json:"signal,omitempty"`
	Remove          bool              `json:"remove,omitempty"`
}

type SessionInfo struct {
	ID              string   `json:"id"`
	PID             int      `json:"pid"`
	Command         string   `json:"command"`
	Args            []string `json:"args"`
	Cwd             string   `json:"cwd"`
	Cols            int      `json:"cols"`
	Rows            int      `json:"rows"`
	Cursor          uint64   `json:"cursor"`
	ValidStart      uint64   `json:"valid_start"`
	ScrollbackBytes int      `json:"scrollback_bytes"`
	Exited          bool     `json:"exited"`
	ExitCode        *int     `json:"exit_code"`
	SemanticState   string   `json:"semantic_state"`
	CreatedAt       string   `json:"created_at"`
	UpdatedAt       string   `json:"updated_at"`
}

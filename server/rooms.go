package main

import (
	"bytes"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"net"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
)

const (
	maxPinFailures      = 10
	maxGlobalIPFailures = 20
	maxRoomFailures     = 20
	pinWindow           = 5 * time.Minute
	roomLockWindow      = 15 * time.Minute
	staleRoomTTL        = 1 * time.Hour
	sweepInterval       = 30 * time.Second
	writeTimeout        = 10 * time.Second
	maxMobilesPerRoom   = 5
	maxRooms            = 1000
	maxConnsPerIP       = 25
	maxRateLimitBuckets = 10000
)

// RoomStatus represents the JSON response of GET /status.
type RoomStatus struct {
	Exists             bool `json:"exists"`
	DesktopConnected   bool `json:"desktopConnected"`
	MobileClientsCount int  `json:"mobileClientsCount"`
}

type rateLimitBucket struct {
	failures int
	resetAt  time.Time
}

type roomEntry struct {
	roomCode       string
	pinHash        string
	desktop        *clientConn
	mobiles        map[*clientConn]struct{}
	lastActivityAt time.Time
}

type clientConn struct {
	conn      *websocket.Conn
	writeMu   sync.Mutex
	alive     atomic.Bool
	ipCounted atomic.Bool
	roomCode  string
	role      string
	cid       string
	ip        string
}

func (c *clientConn) writeText(data []byte) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_ = c.conn.SetWriteDeadline(time.Now().Add(writeTimeout))
	return c.conn.WriteMessage(websocket.TextMessage, data)
}

func (c *clientConn) writeJSON(v any) error {
	raw, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return c.writeText(raw)
}

func (c *clientConn) writePing() error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.conn.WriteControl(websocket.PingMessage, nil, time.Now().Add(writeTimeout))
}

func (c *clientConn) closeWith(code int, reason string) {
	c.writeMu.Lock()
	_ = c.conn.WriteControl(
		websocket.CloseMessage,
		websocket.FormatCloseMessage(code, reason),
		time.Now().Add(writeTimeout),
	)
	c.writeMu.Unlock()
	_ = c.conn.Close()
}

// HashPin returns the lowercase SHA-256 hex digest of a trimmed PIN.
func HashPin(pin string) string {
	sum := sha256.Sum256([]byte(strings.TrimSpace(pin)))
	return hex.EncodeToString(sum[:])
}

// TimingSafeTokenEqual checks bearer/access tokens in constant time.
func TimingSafeTokenEqual(expected, provided string) bool {
	if expected == "" {
		return true
	}
	if len(expected) != len(provided) {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(expected), []byte(provided)) == 1
}

// RoomManager coordinates WebSocket pairing, E2EE blind relay, and heartbeats.
type RoomManager struct {
	mu                sync.Mutex
	rooms             map[string]*roomEntry
	failedAttempts    map[string]*rateLimitBucket
	ipConns           map[string]int
	accessToken       string
	pushService       *PushService
	maxPayloadBytes   int64
	maxMobilesPerRoom int
	maxRooms          int
	maxConnsPerIP     int
	upgrader          websocket.Upgrader
	stopCh            chan struct{}
	closeOnce         sync.Once
}

// NewRoomManager constructs a RoomManager and starts its background heartbeat sweeper.
func NewRoomManager(accessToken string, pushService *PushService, maxPayloadBytes int64) *RoomManager {
	if maxPayloadBytes <= 0 {
		maxPayloadBytes = 4 * 1024 * 1024
	}
	rm := &RoomManager{
		rooms:             make(map[string]*roomEntry),
		failedAttempts:    make(map[string]*rateLimitBucket),
		ipConns:           make(map[string]int),
		accessToken:       accessToken,
		pushService:       pushService,
		maxPayloadBytes:   maxPayloadBytes,
		maxMobilesPerRoom: maxMobilesPerRoom,
		maxRooms:          maxRooms,
		maxConnsPerIP:     maxConnsPerIP,
		upgrader: websocket.Upgrader{
			CheckOrigin: func(*http.Request) bool { return true },
		},
		stopCh: make(chan struct{}),
	}
	go rm.sweepLoop()
	return rm
}

// Close terminates all active sockets and stops the background sweeper.
func (rm *RoomManager) Close() {
	rm.closeOnce.Do(func() {
		close(rm.stopCh)

		rm.mu.Lock()
		var conns []*clientConn
		for _, room := range rm.rooms {
			if room.desktop != nil {
				conns = append(conns, room.desktop)
			}
			for m := range room.mobiles {
				conns = append(conns, m)
			}
		}
		rm.rooms = make(map[string]*roomEntry)
		rm.ipConns = make(map[string]int)
		rm.mu.Unlock()

		for _, c := range conns {
			c.closeWith(websocket.CloseGoingAway, "Server shutting down")
		}
	})
}

// GetActiveRoomCount returns the number of currently tracked rooms.
func (rm *RoomManager) GetActiveRoomCount() int {
	rm.mu.Lock()
	defer rm.mu.Unlock()
	return len(rm.rooms)
}

// GetRoomStatus returns connection state for a room code.
func (rm *RoomManager) GetRoomStatus(roomCode string) RoomStatus {
	code := strings.ToUpper(strings.TrimSpace(roomCode))
	rm.mu.Lock()
	defer rm.mu.Unlock()

	room := rm.rooms[code]
	if room == nil {
		return RoomStatus{Exists: false, DesktopConnected: false, MobileClientsCount: 0}
	}
	return RoomStatus{
		Exists:             true,
		DesktopConnected:   room.desktop != nil,
		MobileClientsCount: len(room.mobiles),
	}
}

// VerifyRoomPin checks whether a live room matches the given PIN.
func (rm *RoomManager) VerifyRoomPin(roomCode, pin string) bool {
	code := strings.ToUpper(strings.TrimSpace(roomCode))
	if code == "" || strings.TrimSpace(pin) == "" {
		return false
	}
	pinHash := HashPin(pin)
	rm.mu.Lock()
	defer rm.mu.Unlock()

	room := rm.rooms[code]
	if room == nil {
		return false
	}
	return room.pinHash == pinHash
}

func getClientIP(r *http.Request) string {
	if cfIP := strings.TrimSpace(r.Header.Get("CF-Connecting-IP")); cfIP != "" {
		return cfIP
	}
	if xff := r.Header.Get("X-Forwarded-For"); strings.TrimSpace(xff) != "" {
		parts := strings.Split(xff, ",")
		for i := len(parts) - 1; i >= 0; i-- {
			if ip := strings.TrimSpace(parts[i]); ip != "" {
				return ip
			}
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil && host != "" {
		return host
	}
	if r.RemoteAddr != "" {
		return r.RemoteAddr
	}
	return "unknown"
}

// IsRateLimited reports whether the client IP or target room has exceeded allowed PIN/probe failures.
func (rm *RoomManager) IsRateLimited(ip, roomCode string) bool {
	code := strings.ToUpper(strings.TrimSpace(roomCode))
	rm.mu.Lock()
	defer rm.mu.Unlock()
	return rm.isRateLimitedLocked(ip, code)
}

// RecordIPFailure records a global IP failure (e.g. probing a non-existent room).
func (rm *RoomManager) RecordIPFailure(ip string) {
	rm.mu.Lock()
	rm.bumpBucketLocked("ip:"+ip, pinWindow)
	rm.mu.Unlock()
}

// RecordPinFailure records a failed PIN attempt for rate-limiting.
func (rm *RoomManager) RecordPinFailure(ip, roomCode string) {
	code := strings.ToUpper(strings.TrimSpace(roomCode))
	rm.mu.Lock()
	rm.recordFailureLocked(ip, code)
	rm.mu.Unlock()
}

// ClearPinFailures resets failed PIN attempt tracking for an IP/room pair.
func (rm *RoomManager) ClearPinFailures(ip, roomCode string) {
	code := strings.ToUpper(strings.TrimSpace(roomCode))
	rm.mu.Lock()
	rm.clearFailuresLocked(ip, code)
	rm.mu.Unlock()
}

func (rm *RoomManager) isBucketLimitedLocked(key string, limit int) bool {
	bucket := rm.failedAttempts[key]
	if bucket == nil {
		if len(rm.failedAttempts) >= maxRateLimitBuckets {
			now := time.Now()
			for k, b := range rm.failedAttempts {
				if now.After(b.resetAt) {
					delete(rm.failedAttempts, k)
				}
			}
			if len(rm.failedAttempts) >= maxRateLimitBuckets {
				return true
			}
		}
		return false
	}
	if time.Now().After(bucket.resetAt) {
		delete(rm.failedAttempts, key)
		return false
	}
	return bucket.failures >= limit
}

func (rm *RoomManager) bumpBucketLocked(key string, window time.Duration) {
	now := time.Now()
	bucket := rm.failedAttempts[key]
	if bucket == nil || now.After(bucket.resetAt) {
		if bucket == nil && len(rm.failedAttempts) >= maxRateLimitBuckets {
			for k, b := range rm.failedAttempts {
				if now.After(b.resetAt) {
					delete(rm.failedAttempts, k)
				}
			}
			if len(rm.failedAttempts) >= maxRateLimitBuckets {
				return
			}
		}
		rm.failedAttempts[key] = &rateLimitBucket{
			failures: 1,
			resetAt:  now.Add(window),
		}
		return
	}
	bucket.failures++
}

func (rm *RoomManager) isIPRateLimitedLocked(ip, roomCode string) bool {
	if rm.isBucketLimitedLocked("ip:"+ip, maxGlobalIPFailures) {
		return true
	}
	if roomCode != "" && rm.isBucketLimitedLocked("iproom:"+ip+":"+roomCode, maxPinFailures) {
		return true
	}
	return false
}

func (rm *RoomManager) isRoomRateLimitedLocked(roomCode string) bool {
	if roomCode == "" {
		return false
	}
	return rm.isBucketLimitedLocked("room:"+roomCode, maxRoomFailures)
}

func (rm *RoomManager) isRateLimitedLocked(ip, roomCode string) bool {
	return rm.isIPRateLimitedLocked(ip, roomCode) || rm.isRoomRateLimitedLocked(roomCode)
}

func (rm *RoomManager) recordFailureLocked(ip, roomCode string) {
	rm.bumpBucketLocked("ip:"+ip, pinWindow)
	if roomCode != "" {
		rm.bumpBucketLocked("iproom:"+ip+":"+roomCode, pinWindow)
		rm.bumpBucketLocked("room:"+roomCode, roomLockWindow)
	}
}

func (rm *RoomManager) clearFailuresLocked(ip, roomCode string) {
	if roomCode != "" {
		delete(rm.failedAttempts, "iproom:"+ip+":"+roomCode)
	}
}

func (rm *RoomManager) snapshotBroadcastLocked(room *roomEntry) (targets []*clientConn, payload any) {
	targets = make([]*clientConn, 0, len(room.mobiles)+1)
	if room.desktop != nil {
		targets = append(targets, room.desktop)
	}
	for m := range room.mobiles {
		targets = append(targets, m)
	}
	payload = map[string]any{
		"type":               "system_status",
		"desktopConnected":   room.desktop != nil,
		"mobileClientsCount": len(room.mobiles),
	}
	return targets, payload
}

var e2eePrefix = []byte(`{"type":"e2ee",`)

func detectMessageType(raw []byte) string {
	trimmed := bytes.TrimLeft(raw, " \t\r\n")
	if bytes.HasPrefix(trimmed, e2eePrefix) {
		return "e2ee"
	}
	var env struct {
		Type string `json:"type"`
	}
	if err := json.Unmarshal(trimmed, &env); err != nil {
		return ""
	}
	return env.Type
}

// HandleWS upgrades and manages a desktop or mobile relay WebSocket session.
func (rm *RoomManager) HandleWS(w http.ResponseWriter, r *http.Request) {
	conn, err := rm.upgrader.Upgrade(w, r, nil)
	if err != nil {
		return
	}

	client := &clientConn{conn: conn}
	client.alive.Store(true)

	conn.SetReadLimit(16 * 1024)
	_ = conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	msgType, raw, readErr := conn.ReadMessage()
	_ = conn.SetReadDeadline(time.Time{})
	if readErr != nil || msgType != websocket.TextMessage {
		_ = client.writeJSON(map[string]any{
			"type":    "error",
			"code":    "BAD_REQUEST",
			"message": "auth frame required.",
		})
		client.closeWith(4000, "Missing auth frame")
		return
	}

	var authMsg struct {
		Type  string `json:"type"`
		Role  string `json:"role"`
		Room  string `json:"room"`
		Pin   string `json:"pin"`
		Token string `json:"token"`
		Cid   string `json:"cid"`
	}
	if err := json.Unmarshal(raw, &authMsg); err != nil || authMsg.Type != "auth" {
		_ = client.writeJSON(map[string]any{
			"type":    "error",
			"code":    "BAD_REQUEST",
			"message": "valid auth frame is required.",
		})
		client.closeWith(4000, "Invalid auth frame")
		return
	}

	roleRaw := strings.ToLower(strings.TrimSpace(authMsg.Role))
	roomCode := strings.ToUpper(strings.TrimSpace(authMsg.Room))
	pin := strings.TrimSpace(authMsg.Pin)
	providedToken := strings.TrimSpace(authMsg.Token)
	if providedToken == "" {
		providedToken = strings.TrimSpace(r.Header.Get("X-Access-Token"))
	}
	rawCid := strings.TrimSpace(authMsg.Cid)

	var role string
	if roleRaw == "desktop" || roleRaw == "mobile" {
		role = roleRaw
	}

	if rm.accessToken != "" && !TimingSafeTokenEqual(rm.accessToken, providedToken) {
		_ = client.writeJSON(map[string]any{
			"type":    "error",
			"code":    "UNAUTHORIZED",
			"message": "Invalid access token.",
		})
		client.closeWith(4001, "Invalid access token")
		return
	}

	if role == "" || roomCode == "" || pin == "" || len(roomCode) > 64 {
		_ = client.writeJSON(map[string]any{
			"type":    "error",
			"code":    "BAD_REQUEST",
			"message": "valid role, room, and pin are required.",
		})
		client.closeWith(4000, "Missing or invalid role, room, or pin")
		return
	}

	client.roomCode = roomCode
	client.role = role
	if role == "mobile" {
		if rawCid != "" {
			var b strings.Builder
			for i := 0; i < len(rawCid) && b.Len() < 32; i++ {
				ch := rawCid[i]
				if (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '-' || ch == '_' {
					b.WriteByte(ch)
				}
			}
			client.cid = b.String()
		}
	}
	clientIP := getClientIP(r)
	client.ip = clientIP
	pinHash := HashPin(pin)

	var prevDesktop *clientConn
	var notifyDesktopOnJoin *clientConn
	var broadcastTargets []*clientConn
	var statusPayload any

	rm.mu.Lock()
	if rm.isIPRateLimitedLocked(clientIP, roomCode) {
		rm.mu.Unlock()
		_ = client.writeJSON(map[string]any{
			"type":    "error",
			"code":    "RATE_LIMITED",
			"message": "Too many failed PIN attempts. Try again later.",
		})
		client.closeWith(4029, "Too many failed PIN attempts")
		return
	}

	room := rm.rooms[roomCode]
	replacingSameIP := role == "desktop" && room != nil && room.desktop != nil && room.desktop.ip == clientIP
	if rm.maxConnsPerIP > 0 && !replacingSameIP && rm.ipConns[clientIP] >= rm.maxConnsPerIP {
		rm.mu.Unlock()
		_ = client.writeJSON(map[string]any{
			"type":    "error",
			"code":    "TOO_MANY_CONNECTIONS",
			"message": "Too many active connections from this IP.",
		})
		client.closeWith(4029, "Too many connections from this IP")
		return
	}

	if role == "desktop" {
		matchingExistingDesktop := room != nil && room.pinHash == pinHash
		if !matchingExistingDesktop && rm.isRoomRateLimitedLocked(roomCode) {
			rm.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"type":    "error",
				"code":    "RATE_LIMITED",
				"message": "Room is temporarily locked due to too many failed PIN attempts.",
			})
			client.closeWith(4029, "Too many failed PIN attempts")
			return
		}
		if room != nil && room.pinHash != pinHash {
			roomIsExpiredEmpty := room.desktop == nil && len(room.mobiles) == 0 && time.Since(room.lastActivityAt) > staleRoomTTL
			if !roomIsExpiredEmpty {
				rm.recordFailureLocked(clientIP, roomCode)
				rm.mu.Unlock()
				_ = client.writeJSON(map[string]any{
					"type":    "error",
					"code":    "INVALID_PIN",
					"message": "Room already active with a different PIN.",
				})
				client.closeWith(4003, "Invalid room PIN")
				return
			}
		}

		if room == nil && rm.maxRooms > 0 && len(rm.rooms) >= rm.maxRooms {
			rm.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"type":    "error",
				"code":    "SERVER_FULL",
				"message": "Server room capacity reached. Try again later.",
			})
			client.closeWith(4029, "Server room capacity reached")
			return
		}

		rm.clearFailuresLocked(clientIP, roomCode)
		if room == nil {
			room = &roomEntry{
				roomCode:       roomCode,
				pinHash:        pinHash,
				mobiles:        make(map[*clientConn]struct{}),
				lastActivityAt: time.Now(),
			}
			rm.rooms[roomCode] = room
		} else {
			room.pinHash = pinHash
		}

		if room.desktop != nil && room.desktop != client {
			prevDesktop = room.desktop
		}
		room.desktop = client
		room.lastActivityAt = time.Now()
	} else {
		if rm.isRoomRateLimitedLocked(roomCode) {
			rm.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"type":    "error",
				"code":    "RATE_LIMITED",
				"message": "Room is temporarily locked due to too many failed PIN attempts.",
			})
			client.closeWith(4029, "Too many failed PIN attempts")
			return
		}

		if room == nil {
			rm.bumpBucketLocked("ip:"+clientIP, pinWindow)
			rm.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"type":    "error",
				"code":    "DESKTOP_OFFLINE",
				"message": "Desktop IDE is not connected to this room.",
			})
			client.closeWith(4004, "Desktop offline")
			return
		}

		if room.pinHash != pinHash {
			rm.recordFailureLocked(clientIP, roomCode)
			rm.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"type":    "error",
				"code":    "INVALID_PIN",
				"message": "Incorrect room PIN.",
			})
			client.closeWith(4003, "Invalid room PIN")
			return
		}

		if rm.maxMobilesPerRoom > 0 && len(room.mobiles) >= rm.maxMobilesPerRoom {
			rm.mu.Unlock()
			_ = client.writeJSON(map[string]any{
				"type":    "error",
				"code":    "ROOM_FULL",
				"message": "Room reached maximum connected mobile devices.",
			})
			client.closeWith(4029, "Room mobile device limit reached")
			return
		}

		rm.clearFailuresLocked(clientIP, roomCode)
		room.mobiles[client] = struct{}{}
		room.lastActivityAt = time.Now()
		notifyDesktopOnJoin = room.desktop
	}

	rm.ipConns[clientIP]++
	client.ipCounted.Store(true)
	broadcastTargets, statusPayload = rm.snapshotBroadcastLocked(room)
	rm.mu.Unlock()

	if prevDesktop != nil {
		prevDesktop.closeWith(websocket.CloseNormalClosure, "Replaced by new desktop session")
	}
	if notifyDesktopOnJoin != nil {
		joinedMsg := map[string]any{
			"type": "peer_joined",
			"role": "mobile",
		}
		if client.cid != "" {
			joinedMsg["cid"] = client.cid
		}
		_ = notifyDesktopOnJoin.writeJSON(joinedMsg)
	}
	for _, target := range broadcastTargets {
		_ = target.writeJSON(statusPayload)
	}

	defer rm.handleDisconnect(client)

	conn.SetReadLimit(rm.maxPayloadBytes)
	conn.SetPongHandler(func(string) error {
		client.alive.Store(true)
		return nil
	})

	for {
		msgType, raw, readErr := conn.ReadMessage()
		if readErr != nil {
			break
		}
		if msgType != websocket.TextMessage {
			continue
		}

		msgTypeStr := detectMessageType(raw)
		if msgTypeStr == "" {
			continue
		}

		switch msgTypeStr {
		case "ping":
			rm.touchRoom(roomCode)
			_ = client.writeJSON(map[string]any{"type": "pong"})

		case "e2ee":
			var targets []*clientConn
			rm.mu.Lock()
			if rEntry := rm.rooms[roomCode]; rEntry != nil {
				rEntry.lastActivityAt = time.Now()
				if role == "desktop" {
					for m := range rEntry.mobiles {
						targets = append(targets, m)
					}
				} else if rEntry.desktop != nil {
					targets = append(targets, rEntry.desktop)
				}
			}
			rm.mu.Unlock()

			for _, t := range targets {
				_ = t.writeText(raw)
			}

		case "e2ee_hello":
			if role != "mobile" {
				rm.touchRoom(roomCode)
				continue
			}
			var desktopTarget *clientConn
			rm.mu.Lock()
			if rEntry := rm.rooms[roomCode]; rEntry != nil {
				rEntry.lastActivityAt = time.Now()
				desktopTarget = rEntry.desktop
			}
			rm.mu.Unlock()
			if desktopTarget != nil {
				_ = desktopTarget.writeText(raw)
			}

		case "e2ee_welcome", "e2ee_rekey", "e2ee_rejected":
			if role != "desktop" {
				rm.touchRoom(roomCode)
				continue
			}
			var targets []*clientConn
			rm.mu.Lock()
			if rEntry := rm.rooms[roomCode]; rEntry != nil {
				rEntry.lastActivityAt = time.Now()
				for m := range rEntry.mobiles {
					targets = append(targets, m)
				}
			}
			rm.mu.Unlock()
			for _, t := range targets {
				_ = t.writeText(raw)
			}

		case "notify":
			rm.touchRoom(roomCode)
			if role == "desktop" && rm.pushService != nil {
				var notifyEnv struct {
					Title string         `json:"title"`
					Body  string         `json:"body"`
					Data  map[string]any `json:"data"`
				}
				if err := json.Unmarshal(raw, &notifyEnv); err == nil {
					title := notifyEnv.Title
					if title == "" {
						title = "AGY Mobile"
					}
					rm.pushService.EnqueueNotify(roomCode, title, notifyEnv.Body, notifyEnv.Data)
				}
			}

		case "kick_mobile":
			if role != "desktop" {
				rm.touchRoom(roomCode)
				continue
			}
			var kickEnv struct {
				Cid string `json:"cid"`
			}
			if err := json.Unmarshal(raw, &kickEnv); err != nil {
				continue
			}
			targetCid := strings.TrimSpace(kickEnv.Cid)
			if targetCid == "" {
				continue
			}
			var toKick []*clientConn
			rm.mu.Lock()
			if rEntry := rm.rooms[roomCode]; rEntry != nil {
				rEntry.lastActivityAt = time.Now()
				for m := range rEntry.mobiles {
					if m.cid == targetCid {
						toKick = append(toKick, m)
					}
				}
			}
			rm.mu.Unlock()
			for _, m := range toKick {
				_ = m.writeJSON(map[string]any{
					"type":    "error",
					"code":    "KICKED",
					"message": "Disconnected by desktop IDE.",
				})
				m.closeWith(4008, "Kicked by desktop")
			}

		default:
			rm.touchRoom(roomCode)
		}
	}
}

func (rm *RoomManager) touchRoom(roomCode string) {
	rm.mu.Lock()
	if rEntry := rm.rooms[roomCode]; rEntry != nil {
		rEntry.lastActivityAt = time.Now()
	}
	rm.mu.Unlock()
}

func (rm *RoomManager) handleDisconnect(client *clientConn) {
	var peerTargets []*clientConn
	var peerLeftPayload any
	var broadcastTargets []*clientConn
	var statusPayload any

	rm.mu.Lock()
	if client.ipCounted.Swap(false) {
		if rm.ipConns[client.ip] <= 1 {
			delete(rm.ipConns, client.ip)
		} else {
			rm.ipConns[client.ip]--
		}
	}
	room := rm.rooms[client.roomCode]
	if room != nil {
		if client.role == "desktop" {
			if room.desktop == client {
				room.desktop = nil
				room.lastActivityAt = time.Now()
				for m := range room.mobiles {
					peerTargets = append(peerTargets, m)
				}
				peerLeftPayload = map[string]any{"type": "peer_left", "role": "desktop"}
				broadcastTargets, statusPayload = rm.snapshotBroadcastLocked(room)
			}
		} else {
			if _, ok := room.mobiles[client]; ok {
				delete(room.mobiles, client)
				room.lastActivityAt = time.Now()
				if room.desktop != nil {
					peerTargets = append(peerTargets, room.desktop)
				}
				leftMsg := map[string]any{"type": "peer_left", "role": "mobile"}
				if client.cid != "" {
					leftMsg["cid"] = client.cid
				}
				peerLeftPayload = leftMsg
				broadcastTargets, statusPayload = rm.snapshotBroadcastLocked(room)
			}
		}
	}
	rm.mu.Unlock()

	_ = client.conn.Close()

	if peerLeftPayload != nil {
		for _, t := range peerTargets {
			_ = t.writeJSON(peerLeftPayload)
		}
	}
	if statusPayload != nil {
		for _, t := range broadcastTargets {
			_ = t.writeJSON(statusPayload)
		}
	}
}

func (rm *RoomManager) sweepLoop() {
	ticker := time.NewTicker(sweepInterval)
	defer ticker.Stop()

	for {
		select {
		case <-rm.stopCh:
			return
		case <-ticker.C:
			rm.sweep()
		}
	}
}

func (rm *RoomManager) sweep() {
	now := time.Now()
	var toClose []*clientConn
	var toPing []*clientConn

	rm.mu.Lock()
	for code, room := range rm.rooms {
		if room.desktop != nil {
			if !room.desktop.alive.Load() {
				toClose = append(toClose, room.desktop)
			} else {
				room.desktop.alive.Store(false)
				toPing = append(toPing, room.desktop)
			}
		}

		for m := range room.mobiles {
			if !m.alive.Load() {
				toClose = append(toClose, m)
			} else {
				m.alive.Store(false)
				toPing = append(toPing, m)
			}
		}

		if room.desktop == nil && len(room.mobiles) == 0 && now.Sub(room.lastActivityAt) > staleRoomTTL {
			delete(rm.rooms, code)
		}
	}

	for key, bucket := range rm.failedAttempts {
		if now.After(bucket.resetAt) {
			delete(rm.failedAttempts, key)
		}
	}
	rm.mu.Unlock()

	for _, c := range toClose {
		_ = c.conn.Close()
	}
	for _, c := range toPing {
		_ = c.writePing()
	}
}

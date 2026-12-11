package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
)

func wsURLFromHTTP(httpURL, pathAndQuery string) string {
	return strings.Replace(httpURL, "http://", "ws://", 1) + pathAndQuery
}

func dialWSAuth(t *testing.T, httpURL, role, room, pin, token, cid string, hdr http.Header) *websocket.Conn {
	t.Helper()
	conn, _, err := websocket.DefaultDialer.Dial(wsURLFromHTTP(httpURL, "/ws"), hdr)
	if err != nil {
		t.Fatalf("ws dial failed: %v", err)
	}
	auth := map[string]any{
		"type": "auth",
		"role": role,
		"room": room,
		"pin":  pin,
	}
	if token != "" {
		auth["token"] = token
	}
	if cid != "" {
		auth["cid"] = cid
	}
	if err := conn.WriteJSON(auth); err != nil {
		_ = conn.Close()
		t.Fatalf("ws auth send failed: %v", err)
	}
	return conn
}

func readWSJSON(t *testing.T, conn *websocket.Conn) map[string]any {
	t.Helper()
	_ = conn.SetReadDeadline(time.Now().Add(3 * time.Second))
	_, raw, err := conn.ReadMessage()
	if err != nil {
		t.Fatalf("readWSJSON failed: %v", err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("invalid json from ws: %v (%s)", err, string(raw))
	}
	return out
}

func readWSUntilType(t *testing.T, conn *websocket.Conn, wantType string) map[string]any {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		_ = conn.SetReadDeadline(deadline)
		_, raw, err := conn.ReadMessage()
		if err != nil {
			t.Fatalf("readWSUntilType(%s) failed: %v", wantType, err)
		}
		var out map[string]any
		if err := json.Unmarshal(raw, &out); err != nil {
			continue
		}
		if typ, _ := out["type"].(string); typ == wantType {
			return out
		}
	}
	t.Fatalf("timed out waiting for message type %q", wantType)
	return nil
}

func newTestServer(t *testing.T, accessToken string) (*App, *httptest.Server, string) {
	t.Helper()
	tmpDir := t.TempDir()
	webDist := filepath.Join(tmpDir, "web-dist")
	if err := os.MkdirAll(webDist, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(webDist, "index.html"), []byte("<html>ok</html>"), 0o644); err != nil {
		t.Fatal(err)
	}

	app, err := NewApp(ServerConfig{
		Port:            0,
		Host:            "127.0.0.1",
		AccessToken:     accessToken,
		DataDir:         filepath.Join(tmpDir, "data"),
		VapidSubject:    "mailto:test@agymobile.local",
		WebDistDir:      webDist,
		MaxPayloadBytes: 4 * 1024 * 1024,
	})
	if err != nil {
		t.Fatalf("NewApp failed: %v", err)
	}
	ts := httptest.NewServer(app.Handler)
	t.Cleanup(func() {
		ts.Close()
		app.Close()
	})
	return app, ts, tmpDir
}

func TestHealthConfigAndAccessToken(t *testing.T) {
	_, ts, _ := newTestServer(t, "secret-token-123")

	resp, err := http.Get(ts.URL + "/health")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("expected /health 200, got %d", resp.StatusCode)
	}
	var health map[string]any
	if err := json.NewDecoder(resp.Body).Decode(&health); err != nil {
		t.Fatal(err)
	}
	if health["ok"] != true || health["authRequired"] != true {
		t.Fatalf("unexpected /health payload: %+v", health)
	}

	cfgResp, err := http.Get(ts.URL + "/api/config")
	if err != nil {
		t.Fatal(err)
	}
	defer cfgResp.Body.Close()
	var cfgBody map[string]any
	if err := json.NewDecoder(cfgResp.Body).Decode(&cfgBody); err != nil {
		t.Fatal(err)
	}
	if cfgBody["name"] != "AGY Mobile" {
		t.Fatalf("unexpected name: %v", cfgBody["name"])
	}
	pub, _ := cfgBody["vapidPublicKey"].(string)
	if len(pub) < 20 {
		t.Fatalf("expected non-empty vapidPublicKey, got %q", pub)
	}

	unauthResp, err := http.Get(ts.URL + "/status?room=AGY-1111")
	if err != nil {
		t.Fatal(err)
	}
	_ = unauthResp.Body.Close()
	if unauthResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 without token, got %d", unauthResp.StatusCode)
	}

	desktop := dialWSAuth(t, ts.URL, "desktop", "AGY-1111", "123456", "secret-token-123", "", nil)
	defer desktop.Close()
	_ = readWSUntilType(t, desktop, "system_status")

	// /status with token in query string (not header) must be rejected with 401
	reqQueryTok, _ := http.NewRequest(http.MethodGet, ts.URL+"/status?room=AGY-1111&token=secret-token-123", nil)
	reqQueryTok.Header.Set("X-Room-Pin", "123456")
	queryTokResp, err := http.DefaultClient.Do(reqQueryTok)
	if err != nil {
		t.Fatal(err)
	}
	_ = queryTokResp.Body.Close()
	if queryTokResp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("expected 401 when token only in query string, got %d", queryTokResp.StatusCode)
	}

	// /status with token but no X-Room-Pin returns 403
	reqNoPin, _ := http.NewRequest(http.MethodGet, ts.URL+"/status?room=AGY-1111&pin=123456", nil)
	reqNoPin.Header.Set("Authorization", "Bearer secret-token-123")
	noPinResp, err := http.DefaultClient.Do(reqNoPin)
	if err != nil {
		t.Fatal(err)
	}
	_ = noPinResp.Body.Close()
	if noPinResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when PIN only in query string, got %d", noPinResp.StatusCode)
	}

	req, _ := http.NewRequest(http.MethodGet, ts.URL+"/status?room=AGY-1111", nil)
	req.Header.Set("Authorization", "Bearer secret-token-123")
	req.Header.Set("X-Room-Pin", "123456")
	authResp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	_ = authResp.Body.Close()
	if authResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 with bearer token and X-Room-Pin, got %d", authResp.StatusCode)
	}

	wsConn := dialWSAuth(t, ts.URL, "desktop", "AGY-1111", "1234", "wrong", "", nil)
	defer wsConn.Close()
	errMsg := readWSJSON(t, wsConn)
	if errMsg["code"] != "UNAUTHORIZED" {
		t.Fatalf("expected UNAUTHORIZED, got %+v", errMsg)
	}
	_ = wsConn.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, closeErr := wsConn.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(closeErr, &ce) || ce.Code != 4001 {
		t.Fatalf("expected close code 4001, got %v", closeErr)
	}
}

func TestE2EERelayPinPushAndDesktopReplacement(t *testing.T) {
	_, ts, _ := newTestServer(t, "")

	desktop1 := dialWSAuth(t, ts.URL, "desktop", "AGY-TEST", "4321", "", "", nil)
	defer desktop1.Close()
	status1 := readWSUntilType(t, desktop1, "system_status")
	if status1["desktopConnected"] != true {
		t.Fatalf("expected desktopConnected true, got %+v", status1)
	}

	// Wrong PIN mobile gets rejected with 4003
	badMobile := dialWSAuth(t, ts.URL, "mobile", "AGY-TEST", "9999", "", "", nil)
	defer badMobile.Close()
	_ = readWSUntilType(t, badMobile, "error")
	_ = badMobile.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, badCloseErr := badMobile.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(badCloseErr, &ce) || ce.Code != 4003 {
		t.Fatalf("expected 4003 for wrong PIN, got %v", badCloseErr)
	}

	// Valid mobile connects
	mobile := dialWSAuth(t, ts.URL, "mobile", "AGY-TEST", "4321", "", "", nil)
	defer mobile.Close()
	mStatus := readWSUntilType(t, mobile, "system_status")
	if mStatus["desktopConnected"] != true || mStatus["mobileClientsCount"] != float64(1) {
		t.Fatalf("unexpected mobile system_status: %+v", mStatus)
	}

	// Bidirectional E2EE blind forward
	env := map[string]any{"type": "e2ee", "v": 1, "iv": "abc", "ct": "ciphertext"}
	if err := mobile.WriteJSON(env); err != nil {
		t.Fatal(err)
	}
	gotOnDesktop := readWSUntilType(t, desktop1, "e2ee")
	if gotOnDesktop["ct"] != "ciphertext" {
		t.Fatalf("expected ciphertext on desktop, got %+v", gotOnDesktop)
	}

	replyEnv := map[string]any{"type": "e2ee", "v": 1, "iv": "def", "ct": "reply-cipher"}
	if err := desktop1.WriteJSON(replyEnv); err != nil {
		t.Fatal(err)
	}
	gotOnMobile := readWSUntilType(t, mobile, "e2ee")
	if gotOnMobile["ct"] != "reply-cipher" {
		t.Fatalf("expected reply-cipher on mobile, got %+v", gotOnMobile)
	}

	// Web Push subscribe & unsubscribe
	subBody, _ := json.Marshal(map[string]any{
		"roomCode": "AGY-TEST",
		"roomPin":  "4321",
		"subscription": map[string]any{
			"endpoint": "https://push.example.com/sub/1",
			"keys": map[string]string{
				"p256dh": "BTestKey123",
				"auth":   "TestAuth123",
			},
		},
	})
	subResp, err := http.Post(ts.URL+"/api/push/subscribe", "application/json", bytes.NewReader(subBody))
	if err != nil {
		t.Fatal(err)
	}
	defer subResp.Body.Close()
	if subResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on subscribe, got %d", subResp.StatusCode)
	}

	// Desktop replacement closes previous desktop with 1000 & exact reason
	desktop2 := dialWSAuth(t, ts.URL, "desktop", "AGY-TEST", "4321", "", "", nil)
	defer desktop2.Close()

	_ = desktop1.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, d1CloseErr := desktop1.ReadMessage()
	var d1CE *websocket.CloseError
	if !errors.As(d1CloseErr, &d1CE) || d1CE.Code != 1000 || d1CE.Text != "Replaced by new desktop session" {
		t.Fatalf("expected desktop1 closed with 1000 'Replaced by new desktop session', got %v", d1CloseErr)
	}
}

func TestEcdhHandshakeForwarding(t *testing.T) {
	_, ts, _ := newTestServer(t, "")

	desktop := dialWSAuth(t, ts.URL, "desktop", "AGY-ECDH", "5555", "", "", nil)
	defer desktop.Close()
	_ = readWSUntilType(t, desktop, "system_status")

	mobile := dialWSAuth(t, ts.URL, "mobile", "AGY-ECDH", "5555", "", "", nil)
	defer mobile.Close()
	_ = readWSUntilType(t, mobile, "system_status")

	// Mobile sends e2ee_hello -> forwarded verbatim to desktop
	hello := map[string]any{"type": "e2ee_hello", "sid": "sess-1", "clientPub": "BPubMobile=="}
	if err := mobile.WriteJSON(hello); err != nil {
		t.Fatal(err)
	}
	gotHello := readWSUntilType(t, desktop, "e2ee_hello")
	if gotHello["sid"] != "sess-1" || gotHello["clientPub"] != "BPubMobile==" {
		t.Fatalf("unexpected forwarded e2ee_hello: %+v", gotHello)
	}

	// Desktop sends e2ee_welcome -> forwarded verbatim to mobile
	welcome := map[string]any{"type": "e2ee_welcome", "sid": "sess-1", "serverPub": "BPubDesktop=="}
	if err := desktop.WriteJSON(welcome); err != nil {
		t.Fatal(err)
	}
	gotWelcome := readWSUntilType(t, mobile, "e2ee_welcome")
	if gotWelcome["sid"] != "sess-1" || gotWelcome["serverPub"] != "BPubDesktop==" {
		t.Fatalf("unexpected forwarded e2ee_welcome: %+v", gotWelcome)
	}

	// Encrypted envelope with sid forwards cleanly
	enc := map[string]any{"type": "e2ee", "v": 1, "sid": "sess-1", "iv": "iv1", "ct": "ct1"}
	if err := mobile.WriteJSON(enc); err != nil {
		t.Fatal(err)
	}
	gotEnc := readWSUntilType(t, desktop, "e2ee")
	if gotEnc["sid"] != "sess-1" || gotEnc["ct"] != "ct1" {
		t.Fatalf("unexpected forwarded sid e2ee: %+v", gotEnc)
	}
}

func TestVapidFilePersistenceAndSubjectNormalization(t *testing.T) {
	if got := normalizeSubscriber("mailto:admin@example.com"); got != "admin@example.com" {
		t.Fatalf("expected stripped mailto, got %q", got)
	}
	if got := normalizeSubscriber("https://agy.example.com"); got != "https://agy.example.com" {
		t.Fatalf("expected https URL untouched, got %q", got)
	}

	tmpDir := t.TempDir()
	vapidPath := filepath.Join(tmpDir, "vapid.json")
	preExisting := `{"publicKey":"BPersistedPub123","privateKey":"PersistedPriv123","subject":"mailto:admin@example.com"}`
	if err := os.WriteFile(vapidPath, []byte(preExisting), 0o600); err != nil {
		t.Fatal(err)
	}

	ps, err := NewPushService(PushOptions{DataDir: tmpDir})
	if err != nil {
		t.Fatal(err)
	}
	if ps.GetPublicKey() != "BPersistedPub123" || ps.GetSubject() != "mailto:admin@example.com" {
		t.Fatalf("existing vapid.json was not preserved: pub=%q subj=%q", ps.GetPublicKey(), ps.GetSubject())
	}
}

func TestSecurityHardening(t *testing.T) {
	_, ts, _ := newTestServer(t, "")

	// 1. Verify security headers on /health and /
	for _, p := range []string{"/health", "/"} {
		resp, err := http.Get(ts.URL + p)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.Header.Get("X-Content-Type-Options") != "nosniff" {
			t.Fatalf("%s missing X-Content-Type-Options", p)
		}
		if resp.Header.Get("X-Frame-Options") != "DENY" {
			t.Fatalf("%s missing X-Frame-Options", p)
		}
		if resp.Header.Get("Referrer-Policy") != "no-referrer" {
			t.Fatalf("%s missing Referrer-Policy", p)
		}
		if resp.Header.Get("Content-Security-Policy") == "" {
			t.Fatalf("%s missing Content-Security-Policy", p)
		}
	}

	// Connect a desktop room
	desktop1 := dialWSAuth(t, ts.URL, "desktop", "AGY-SEC1", "4321", "", "", nil)
	defer desktop1.Close()
	_ = readWSUntilType(t, desktop1, "system_status")

	// Connect a mobile so room remains active even if desktop drops briefly
	mobile := dialWSAuth(t, ts.URL, "mobile", "AGY-SEC1", "4321", "", "", nil)
	defer mobile.Close()
	_ = readWSUntilType(t, mobile, "system_status")

	// 2. Verify SSRF endpoints rejected on /api/push/subscribe
	ssrfTargets := []string{
		"http://127.0.0.1:8787/hook",
		"https://169.254.169.254/latest/meta-data",
		"https://localhost/push",
		"https://10.0.0.1/push",
	}
	for _, ep := range ssrfTargets {
		body, _ := json.Marshal(map[string]any{
			"roomCode": "AGY-SEC1",
			"roomPin":  "4321",
			"subscription": map[string]any{
				"endpoint": ep,
				"keys":     map[string]string{"p256dh": "BKey", "auth": "Auth"},
			},
		})
		resp, reqErr := http.Post(ts.URL+"/api/push/subscribe", "application/json", bytes.NewReader(body))
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("expected 400 SSRF rejection for %s, got %d", ep, resp.StatusCode)
		}
	}

	// 3. Verify /api/push/subscribe PIN rate-limiting triggers 429 and X-Forwarded-For spoofing cannot bypass CF-Connecting-IP
	for i := 0; i < 10; i++ {
		badBody, _ := json.Marshal(map[string]any{
			"roomCode": "AGY-SEC1",
			"roomPin":  "0000",
			"subscription": map[string]any{
				"endpoint": "https://fcm.googleapis.com/fcm/send/test",
				"keys":     map[string]string{"p256dh": "BKey", "auth": "Auth"},
			},
		})
		req, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/push/subscribe", bytes.NewReader(badBody))
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("CF-Connecting-IP", "203.0.113.50")
		req.Header.Set("X-Forwarded-For", "198.51.100."+string(rune('1'+i)))
		resp, reqErr := http.DefaultClient.Do(req)
		if reqErr != nil {
			t.Fatal(reqErr)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("attempt %d: expected 403, got %d", i+1, resp.StatusCode)
		}
	}
	// 11th attempt must be rate-limited (429) even with different leftmost X-Forwarded-For
	limitBody, _ := json.Marshal(map[string]any{
		"roomCode": "AGY-SEC1",
		"roomPin":  "4321",
		"subscription": map[string]any{
			"endpoint": "https://fcm.googleapis.com/fcm/send/test",
			"keys":     map[string]string{"p256dh": "BKey", "auth": "Auth"},
		},
	})
	limitReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/push/subscribe", bytes.NewReader(limitBody))
	limitReq.Header.Set("Content-Type", "application/json")
	limitReq.Header.Set("CF-Connecting-IP", "203.0.113.50")
	limitReq.Header.Set("X-Forwarded-For", "198.51.100.99")
	limitResp, err := http.DefaultClient.Do(limitReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = limitResp.Body.Close()
	if limitResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 rate-limited on 11th attempt, got %d", limitResp.StatusCode)
	}

	// 4. Verify room PIN takeover prevention when desktop disconnects momentarily
	_ = desktop1.Close()
	_ = readWSUntilType(t, mobile, "peer_left")

	badDesktop := dialWSAuth(t, ts.URL, "desktop", "AGY-SEC1", "9999", "", "", nil)
	defer badDesktop.Close()
	_ = readWSUntilType(t, badDesktop, "error")
	_ = badDesktop.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, closeErr := badDesktop.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(closeErr, &ce) || ce.Code != 4003 {
		t.Fatalf("expected desktop takeover attempt with wrong PIN rejected with 4003, got %v", closeErr)
	}
}

func TestOptimizations(t *testing.T) {
	_, ts, tmpDir := newTestServer(t, "")
	assetsDir := filepath.Join(tmpDir, "web-dist", "assets")
	if err := os.MkdirAll(assetsDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(assetsDir, "chunk-test.js"), []byte("console.log(1);"), 0o644); err != nil {
		t.Fatal(err)
	}

	assetResp, err := http.Get(ts.URL + "/assets/chunk-test.js")
	if err != nil {
		t.Fatal(err)
	}
	_ = assetResp.Body.Close()
	if got := assetResp.Header.Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
		t.Fatalf("expected immutable Cache-Control for /assets/, got %q", got)
	}

	desktop := dialWSAuth(t, ts.URL, "desktop", "AGY-OPT1", "1234", "", "", nil)
	defer desktop.Close()
	_ = readWSUntilType(t, desktop, "system_status")

	mobile := dialWSAuth(t, ts.URL, "mobile", "AGY-OPT1", "1234", "", "", nil)
	defer mobile.Close()
	_ = readWSUntilType(t, mobile, "system_status")

	// Fast-path JSON prefix: {"type":"e2ee",...}
	if err := mobile.WriteMessage(websocket.TextMessage, []byte(`{"type":"e2ee","v":1,"iv":"a","ct":"fast"}`)); err != nil {
		t.Fatal(err)
	}
	got1 := readWSUntilType(t, desktop, "e2ee")
	if got1["ct"] != "fast" {
		t.Fatalf("expected fast-path forward, got %+v", got1)
	}

	// Fallback key order: {"v":1,"type":"e2ee",...}
	if err := mobile.WriteMessage(websocket.TextMessage, []byte(`{"v":1,"type":"e2ee","iv":"c","ct":"fallback"}`)); err != nil {
		t.Fatal(err)
	}
	got2 := readWSUntilType(t, desktop, "e2ee")
	if got2["ct"] != "fallback" {
		t.Fatalf("expected fallback forward, got %+v", got2)
	}

	// Verify peer_joined and peer_left carry cid
	mobileWithCid := dialWSAuth(t, ts.URL, "mobile", "AGY-OPT1", "1234", "", "tab-123", nil)
	joinedMsg := readWSUntilType(t, desktop, "peer_joined")
	if joinedMsg["cid"] != "tab-123" {
		t.Fatalf("expected peer_joined cid=tab-123, got %+v", joinedMsg)
	}
	_ = mobileWithCid.Close()
	leftMsg := readWSUntilType(t, desktop, "peer_left")
	if leftMsg["cid"] != "tab-123" {
		t.Fatalf("expected peer_left cid=tab-123, got %+v", leftMsg)
	}
}

func TestPublicServerLimits(t *testing.T) {
	// 1. Max 5 mobile devices per room
	_, ts1, _ := newTestServer(t, "")
	desktop1 := dialWSAuth(t, ts1.URL, "desktop", "AGY-LIM1", "1234", "", "", nil)
	defer desktop1.Close()
	_ = readWSUntilType(t, desktop1, "system_status")

	mobiles := make([]*websocket.Conn, 0, maxMobilesPerRoom)
	for i := 0; i < maxMobilesPerRoom; i++ {
		m := dialWSAuth(t, ts1.URL, "mobile", "AGY-LIM1", "1234", "", "", nil)
		mobiles = append(mobiles, m)
		_ = readWSUntilType(t, m, "system_status")
	}
	defer func() {
		for _, m := range mobiles {
			if m != nil {
				_ = m.Close()
			}
		}
	}()

	// 6th mobile should be rejected with ROOM_FULL + 4029
	extraMob := dialWSAuth(t, ts1.URL, "mobile", "AGY-LIM1", "1234", "", "", nil)
	defer extraMob.Close()
	errMsg := readWSUntilType(t, extraMob, "error")
	if errMsg["code"] != "ROOM_FULL" {
		t.Fatalf("expected ROOM_FULL, got %+v", errMsg)
	}
	_ = extraMob.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, closeErr := extraMob.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(closeErr, &ce) || ce.Code != 4029 {
		t.Fatalf("expected close code 4029 on ROOM_FULL, got %v", closeErr)
	}

	// Closing 1 mobile frees a slot for a new mobile
	_ = mobiles[0].Close()
	mobiles[0] = nil
	_ = readWSUntilType(t, desktop1, "peer_left")
	replacementMob := dialWSAuth(t, ts1.URL, "mobile", "AGY-LIM1", "1234", "", "", nil)
	defer replacementMob.Close()
	st := readWSUntilType(t, replacementMob, "system_status")
	if int(st["mobileClientsCount"].(float64)) != maxMobilesPerRoom {
		t.Fatalf("expected mobileClientsCount=%d, got %+v", maxMobilesPerRoom, st)
	}

	// 2. Max rooms limit
	app2, ts2, _ := newTestServer(t, "")
	app2.Rooms.maxRooms = 2
	dA := dialWSAuth(t, ts2.URL, "desktop", "AGY-RM1", "1234", "", "", nil)
	defer dA.Close()
	_ = readWSUntilType(t, dA, "system_status")

	dB := dialWSAuth(t, ts2.URL, "desktop", "AGY-RM2", "1234", "", "", nil)
	defer dB.Close()
	_ = readWSUntilType(t, dB, "system_status")

	dC := dialWSAuth(t, ts2.URL, "desktop", "AGY-RM3", "1234", "", "", nil)
	defer dC.Close()
	errMsg2 := readWSUntilType(t, dC, "error")
	if errMsg2["code"] != "SERVER_FULL" {
		t.Fatalf("expected SERVER_FULL, got %+v", errMsg2)
	}

	// 3. Max connections per IP limit
	app3, ts3, _ := newTestServer(t, "")
	app3.Rooms.maxConnsPerIP = 2
	dIP := dialWSAuth(t, ts3.URL, "desktop", "AGY-IP1", "1234", "", "", nil)
	defer dIP.Close()
	_ = readWSUntilType(t, dIP, "system_status")

	mIP1 := dialWSAuth(t, ts3.URL, "mobile", "AGY-IP1", "1234", "", "", nil)
	_ = readWSUntilType(t, mIP1, "system_status")

	mIP2 := dialWSAuth(t, ts3.URL, "mobile", "AGY-IP1", "1234", "", "", nil)
	defer mIP2.Close()
	errMsg3 := readWSUntilType(t, mIP2, "error")
	if errMsg3["code"] != "TOO_MANY_CONNECTIONS" {
		t.Fatalf("expected TOO_MANY_CONNECTIONS, got %+v", errMsg3)
	}

	// Closing mIP1 frees the IP slot
	_ = mIP1.Close()
	_ = readWSUntilType(t, dIP, "peer_left")
	mIP3 := dialWSAuth(t, ts3.URL, "mobile", "AGY-IP1", "1234", "", "", nil)
	defer mIP3.Close()
	_ = readWSUntilType(t, mIP3, "system_status")
}

func TestKickMobileClient(t *testing.T) {
	_, ts, _ := newTestServer(t, "")

	desktop := dialWSAuth(t, ts.URL, "desktop", "AGY-KICK", "1234", "", "", nil)
	defer desktop.Close()
	_ = readWSUntilType(t, desktop, "system_status")

	mob1 := dialWSAuth(t, ts.URL, "mobile", "AGY-KICK", "1234", "", "mob-1", nil)
	defer mob1.Close()
	_ = readWSUntilType(t, mob1, "system_status")

	mob2 := dialWSAuth(t, ts.URL, "mobile", "AGY-KICK", "1234", "", "mob-2", nil)
	defer mob2.Close()
	_ = readWSUntilType(t, mob2, "system_status")

	// Mobile trying to kick another mobile must be ignored
	if err := mob2.WriteJSON(map[string]any{"type": "kick_mobile", "cid": "mob-1"}); err != nil {
		t.Fatal(err)
	}
	if err := mob1.WriteJSON(map[string]any{"type": "ping"}); err != nil {
		t.Fatal(err)
	}
	_ = readWSUntilType(t, mob1, "pong")

	// Desktop kicking mob-1 closes mob-1 with 4008 and notifies desktop with peer_left
	if err := desktop.WriteJSON(map[string]any{"type": "kick_mobile", "cid": "mob-1"}); err != nil {
		t.Fatal(err)
	}
	kickErr := readWSUntilType(t, mob1, "error")
	if kickErr["code"] != "KICKED" {
		t.Fatalf("expected KICKED error, got %+v", kickErr)
	}
	_ = mob1.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, closeErr := mob1.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(closeErr, &ce) || ce.Code != 4008 {
		t.Fatalf("expected close code 4008 on mob-1, got %v", closeErr)
	}

	leftMsg := readWSUntilType(t, desktop, "peer_left")
	if leftMsg["cid"] != "mob-1" {
		t.Fatalf("expected peer_left cid=mob-1, got %+v", leftMsg)
	}

	// mob-2 stays connected
	if err := mob2.WriteJSON(map[string]any{"type": "ping"}); err != nil {
		t.Fatal(err)
	}
	_ = readWSUntilType(t, mob2, "pong")
}

func TestBruteForceAndEnumerationProtection(t *testing.T) {
	_, ts, _ := newTestServer(t, "")

	// 1. /status room enumeration from a single IP triggers 429 after maxGlobalIPFailures (20)
	for i := 0; i < maxGlobalIPFailures; i++ {
		code := "AGY-EN" + string(rune('A'+i/10)) + string(rune('0'+i%10)) + "00"
		req, _ := http.NewRequest(http.MethodGet, ts.URL+"/status?room="+code, nil)
		req.Header.Set("CF-Connecting-IP", "203.0.113.70")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("enum probe %d: expected 403, got %d", i+1, resp.StatusCode)
		}
	}
	blockedReq, _ := http.NewRequest(http.MethodGet, ts.URL+"/status?room=AGY-ENZZ99", nil)
	blockedReq.Header.Set("CF-Connecting-IP", "203.0.113.70")
	blockedResp, err := http.DefaultClient.Do(blockedReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = blockedResp.Body.Close()
	if blockedResp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("expected 429 after global IP probe limit, got %d", blockedResp.StatusCode)
	}

	// 2. Distributed proxy PIN brute-force against a single room triggers room-global lock (4029)
	desktop := dialWSAuth(t, ts.URL, "desktop", "AGY-DIST01", "654321", "", "", nil)
	defer desktop.Close()
	_ = readWSUntilType(t, desktop, "system_status")

	for i := 0; i < maxRoomFailures; i++ {
		hdr := http.Header{}
		hdr.Set("CF-Connecting-IP", "198.51.100."+string([]byte{byte('1' + i/10), byte('0' + i%10)}))
		badMob := dialWSAuth(t, ts.URL, "mobile", "AGY-DIST01", "000000", "", "", hdr)
		errMsg := readWSUntilType(t, badMob, "error")
		if errMsg["code"] != "INVALID_PIN" {
			t.Fatalf("dist attempt %d: expected INVALID_PIN, got %+v", i+1, errMsg)
		}
		_ = badMob.Close()
	}

	// 21st attempt from a fresh IP — even with the correct PIN — is blocked by room-global lock
	freshHdr := http.Header{}
	freshHdr.Set("CF-Connecting-IP", "198.51.100.99")
	lockedMob := dialWSAuth(t, ts.URL, "mobile", "AGY-DIST01", "654321", "", "", freshHdr)
	defer lockedMob.Close()
	lockMsg := readWSUntilType(t, lockedMob, "error")
	if lockMsg["code"] != "RATE_LIMITED" {
		t.Fatalf("expected RATE_LIMITED on locked room, got %+v", lockMsg)
	}
	_ = lockedMob.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, closeErr := lockedMob.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(closeErr, &ce) || ce.Code != 4029 {
		t.Fatalf("expected close code 4029 on locked room, got %v", closeErr)
	}

	// Legitimate desktop with matching PIN can still reconnect while room mobile lock is active
	desktop2 := dialWSAuth(t, ts.URL, "desktop", "AGY-DIST01", "654321", "", "", nil)
	defer desktop2.Close()
	st := readWSUntilType(t, desktop2, "system_status")
	if st["desktopConnected"] != true {
		t.Fatalf("expected desktopConnected=true on reconnect, got %+v", st)
	}
}

func TestSecurityAuditFixes(t *testing.T) {
	app, ts, _ := newTestServer(t, "tok-audit")

	// 0. Legacy query-string WS auth must be rejected with BAD_REQUEST + 4000
	legacyWs, _, err := websocket.DefaultDialer.Dial(
		wsURLFromHTTP(ts.URL, "/ws?role=desktop&room=AGY-LEGACY&pin=654321&token=tok-audit"),
		nil,
	)
	if err != nil {
		t.Fatal(err)
	}
	defer legacyWs.Close()
	if err := legacyWs.WriteJSON(map[string]any{"type": "ping"}); err != nil {
		t.Fatal(err)
	}
	legResp := readWSUntilType(t, legacyWs, "error")
	if legResp["code"] != "BAD_REQUEST" {
		t.Fatalf("expected BAD_REQUEST for legacy query auth, got %+v", legResp)
	}
	_ = legacyWs.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, legClose := legacyWs.ReadMessage()
	var legCE *websocket.CloseError
	if !errors.As(legClose, &legCE) || legCE.Code != 4000 {
		t.Fatalf("expected close code 4000 for legacy query auth, got %v", legClose)
	}

	// 1. Missing/invalid first auth frame closes with 4000
	badWs, _, err := websocket.DefaultDialer.Dial(wsURLFromHTTP(ts.URL, "/ws"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer badWs.Close()
	if err := badWs.WriteJSON(map[string]any{"type": "not_auth"}); err != nil {
		t.Fatal(err)
	}
	badResp := readWSUntilType(t, badWs, "error")
	if badResp["code"] != "BAD_REQUEST" {
		t.Fatalf("expected BAD_REQUEST for invalid auth frame, got %+v", badResp)
	}
	_ = badWs.SetReadDeadline(time.Now().Add(2 * time.Second))
	_, _, badClose := badWs.ReadMessage()
	var ce *websocket.CloseError
	if !errors.As(badClose, &ce) || ce.Code != 4000 {
		t.Fatalf("expected close code 4000, got %v", badClose)
	}

	// 2. First-frame WS auth works for desktop & mobile without query secrets
	desktop, _, err := websocket.DefaultDialer.Dial(wsURLFromHTTP(ts.URL, "/ws"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer desktop.Close()
	if err := desktop.WriteJSON(map[string]any{
		"type":  "auth",
		"role":  "desktop",
		"room":  "AGY-AUD001",
		"pin":   "654321",
		"token": "tok-audit",
	}); err != nil {
		t.Fatal(err)
	}
	dSt := readWSUntilType(t, desktop, "system_status")
	if dSt["desktopConnected"] != true {
		t.Fatalf("expected desktopConnected=true via first-frame auth, got %+v", dSt)
	}

	mobile, _, err := websocket.DefaultDialer.Dial(wsURLFromHTTP(ts.URL, "/ws"), nil)
	if err != nil {
		t.Fatal(err)
	}
	defer mobile.Close()
	if err := mobile.WriteJSON(map[string]any{
		"type":  "auth",
		"role":  "mobile",
		"room":  "AGY-AUD001",
		"pin":   "654321",
		"token": "tok-audit",
		"cid":   "aud-mob",
	}); err != nil {
		t.Fatal(err)
	}
	mSt := readWSUntilType(t, mobile, "system_status")
	if mSt["mobileClientsCount"] != float64(1) {
		t.Fatalf("expected mobileClientsCount=1 via first-frame auth, got %+v", mSt)
	}

	// 3. e2ee_rejected forwards from desktop to mobile
	if err := desktop.WriteJSON(map[string]any{
		"type":    "e2ee_rejected",
		"sid":     "sid-1",
		"message": "denied",
	}); err != nil {
		t.Fatal(err)
	}
	rej := readWSUntilType(t, mobile, "e2ee_rejected")
	if rej["sid"] != "sid-1" || rej["message"] != "denied" {
		t.Fatalf("expected forwarded e2ee_rejected, got %+v", rej)
	}

	// 4. Push subscribe & offline unsubscribe require roomPin
	subBody, _ := json.Marshal(map[string]any{
		"roomCode": "AGY-AUD001",
		"roomPin":  "654321",
		"subscription": map[string]any{
			"endpoint": "https://fcm.googleapis.com/fcm/send/aud-sub-1",
			"keys":     map[string]string{"p256dh": "BTestPub", "auth": "TestAuth"},
		},
	})
	subReq, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/push/subscribe", bytes.NewReader(subBody))
	subReq.Header.Set("Content-Type", "application/json")
	subReq.Header.Set("X-Access-Token", "tok-audit")
	subResp, err := http.DefaultClient.Do(subReq)
	if err != nil {
		t.Fatal(err)
	}
	_ = subResp.Body.Close()
	if subResp.StatusCode != http.StatusOK {
		t.Fatalf("expected 200 on subscribe, got %d", subResp.StatusCode)
	}

	// Disconnect desktop & mobile so room leaves memory; persisted PinHash still authorizes unsubscribe
	_ = mobile.Close()
	_ = desktop.Close()
	time.Sleep(30 * time.Millisecond)

	// Missing roomPin -> 400
	unsubNoPin, _ := json.Marshal(map[string]any{
		"roomCode": "AGY-AUD001",
		"endpoint": "https://fcm.googleapis.com/fcm/send/aud-sub-1",
	})
	req400, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/push/unsubscribe", bytes.NewReader(unsubNoPin))
	req400.Header.Set("Content-Type", "application/json")
	req400.Header.Set("X-Access-Token", "tok-audit")
	resp400, err := http.DefaultClient.Do(req400)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp400.Body.Close()
	if resp400.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for unsubscribe without PIN, got %d", resp400.StatusCode)
	}

	// Wrong roomPin -> 403
	unsubBadPin, _ := json.Marshal(map[string]any{
		"roomCode": "AGY-AUD001",
		"roomPin":  "000000",
		"endpoint": "https://fcm.googleapis.com/fcm/send/aud-sub-1",
	})
	req403, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/push/unsubscribe", bytes.NewReader(unsubBadPin))
	req403.Header.Set("Content-Type", "application/json")
	req403.Header.Set("X-Access-Token", "tok-audit")
	resp403, err := http.DefaultClient.Do(req403)
	if err != nil {
		t.Fatal(err)
	}
	_ = resp403.Body.Close()
	if resp403.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 for unsubscribe with wrong PIN, got %d", resp403.StatusCode)
	}

	// Valid roomPin -> 200 even offline
	unsubOk, _ := json.Marshal(map[string]any{
		"roomCode": "AGY-AUD001",
		"roomPin":  "654321",
		"endpoint": "https://fcm.googleapis.com/fcm/send/aud-sub-1",
	})
	req200, _ := http.NewRequest(http.MethodPost, ts.URL+"/api/push/unsubscribe", bytes.NewReader(unsubOk))
	req200.Header.Set("Content-Type", "application/json")
	req200.Header.Set("X-Access-Token", "tok-audit")
	resp200, err := http.DefaultClient.Do(req200)
	if err != nil {
		t.Fatal(err)
	}
	var unsubRes map[string]any
	_ = json.NewDecoder(resp200.Body).Decode(&unsubRes)
	_ = resp200.Body.Close()
	if resp200.StatusCode != http.StatusOK || unsubRes["removed"] != true {
		t.Fatalf("expected 200 removed=true on offline unsubscribe, got %d (%+v)", resp200.StatusCode, unsubRes)
	}

	// 5. EnqueueNotify enforces per-room rate limit (max 10 / 60s)
	for i := 0; i < maxNotifyPerRoomWindow; i++ {
		if !app.PushService.EnqueueNotify("AGY-AUD001", "t", "b", nil) {
			t.Fatalf("expected EnqueueNotify %d to succeed", i+1)
		}
	}
	if app.PushService.EnqueueNotify("AGY-AUD001", "t", "b", nil) {
		t.Fatalf("expected 11th rapid EnqueueNotify to be rate-limited")
	}

	// 6. Fail-closed rate limit when failedAttempts reaches maxRateLimitBuckets
	app.Rooms.mu.Lock()
	future := time.Now().Add(5 * time.Minute)
	for i := 0; i < maxRateLimitBuckets; i++ {
		app.Rooms.failedAttempts["fill:"+string(rune(i))] = &rateLimitBucket{failures: 1, resetAt: future}
	}
	app.Rooms.mu.Unlock()
	if !app.Rooms.IsRateLimited("192.0.2.55", "AGY-NEW123") {
		t.Fatalf("expected fail-closed rate limit when bucket table is saturated")
	}
}

func TestLandingPageAndAppPwaRoutes(t *testing.T) {
	distWithLanding := t.TempDir()
	if err := os.WriteFile(filepath.Join(distWithLanding, "index.html"), []byte("PWA_INDEX_HTML"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(distWithLanding, "landing.html"), []byte("LANDING_HTML"), 0o644); err != nil {
		t.Fatal(err)
	}

	app, err := NewApp(ServerConfig{
		DataDir:    t.TempDir(),
		WebDistDir: distWithLanding,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer app.Close()
	ts := httptest.NewServer(app.Handler)
	defer ts.Close()

	assertBody := func(path string, expected string) {
		t.Helper()
		resp, err := http.Get(ts.URL + path)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		if resp.StatusCode != http.StatusOK || string(b) != expected {
			t.Fatalf("GET %s: expected 200 %q, got %d %q", path, expected, resp.StatusCode, string(b))
		}
	}

	assertBody("/", "LANDING_HTML")
	assertBody("/?session=abc", "PWA_INDEX_HTML")
	assertBody("/app", "PWA_INDEX_HTML")
	assertBody("/app/", "PWA_INDEX_HTML")
	assertBody("/pwa", "PWA_INDEX_HTML")
	assertBody("/pwa/", "PWA_INDEX_HTML")

	distNoLanding := t.TempDir()
	if err := os.WriteFile(filepath.Join(distNoLanding, "index.html"), []byte("PWA_ONLY_HTML"), 0o644); err != nil {
		t.Fatal(err)
	}
	app2, err := NewApp(ServerConfig{
		DataDir:    t.TempDir(),
		WebDistDir: distNoLanding,
	})
	if err != nil {
		t.Fatal(err)
	}
	defer app2.Close()
	ts2 := httptest.NewServer(app2.Handler)
	defer ts2.Close()

	resp, err := http.Get(ts2.URL + "/")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, _ := io.ReadAll(resp.Body)
	if resp.StatusCode != http.StatusOK || string(b) != "PWA_ONLY_HTML" {
		t.Fatalf("GET / without landing.html: expected PWA_ONLY_HTML, got %d %q", resp.StatusCode, string(b))
	}
}


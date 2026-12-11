package main

import (
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"strings"
)

// App wires together HTTP endpoints, WebSocket relay, Web Push, and static PWA serving.
type App struct {
	Handler     http.Handler
	Rooms       *RoomManager
	PushService *PushService
}

// Close shuts down the RoomManager and PushService cleanly.
func (a *App) Close() {
	if a.Rooms != nil {
		a.Rooms.Close()
	}
	if a.PushService != nil {
		a.PushService.Close()
	}
}

func writeJSONResponse(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

func extractRequestToken(r *http.Request) string {
	auth := r.Header.Get("Authorization")
	if len(auth) > 7 && strings.EqualFold(auth[:7], "bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return strings.TrimSpace(r.Header.Get("X-Access-Token"))
}

func securityHeadersMiddleware(next http.Handler) http.Handler {
	const csp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' ws: wss: https:; worker-src 'self'; manifest-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'"
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("X-Frame-Options", "DENY")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("Permissions-Policy", "camera=(self), microphone=(self), geolocation=(), payment=(), usb=()")
		h.Set("Content-Security-Policy", csp)
		next.ServeHTTP(w, r)
	})
}

// NewApp creates the HTTP handler and initializes PushService and RoomManager.
func NewApp(cfg ServerConfig) (*App, error) {
	pushService, err := NewPushService(PushOptions{
		DataDir:         cfg.DataDir,
		VapidPublicKey:  cfg.VapidPublicKey,
		VapidPrivateKey: cfg.VapidPrivateKey,
		VapidSubject:    cfg.VapidSubject,
	})
	if err != nil {
		return nil, err
	}

	rooms := NewRoomManager(cfg.AccessToken, pushService, cfg.MaxPayloadBytes)

	requireToken := func(next http.HandlerFunc) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if cfg.AccessToken != "" && !TimingSafeTokenEqual(cfg.AccessToken, extractRequestToken(r)) {
				writeJSONResponse(w, http.StatusUnauthorized, map[string]string{
					"error": "Unauthorized: invalid or missing access token.",
				})
				return
			}
			next(w, r)
		}
	}

	mux := http.NewServeMux()

	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		writeJSONResponse(w, http.StatusOK, map[string]any{
			"ok":           true,
			"rooms":        rooms.GetActiveRoomCount(),
			"authRequired": cfg.AccessToken != "",
		})
	})

	mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, r *http.Request) {
		writeJSONResponse(w, http.StatusOK, map[string]any{
			"name":           "AGY Mobile",
			"version":        "0.2.0",
			"authRequired":   cfg.AccessToken != "",
			"vapidPublicKey": pushService.GetPublicKey(),
		})
	})

	mux.HandleFunc("GET /status", requireToken(func(w http.ResponseWriter, r *http.Request) {
		room := strings.ToUpper(strings.TrimSpace(r.URL.Query().Get("room")))
		if room == "" || len(room) > 64 {
			writeJSONResponse(w, http.StatusBadRequest, map[string]string{
				"error": "room query parameter is required.",
			})
			return
		}
		clientIP := getClientIP(r)
		if rooms.IsRateLimited(clientIP, room) {
			writeJSONResponse(w, http.StatusTooManyRequests, map[string]string{
				"error": "Too many failed attempts. Try again later.",
			})
			return
		}
		pin := strings.TrimSpace(r.Header.Get("X-Room-Pin"))
		status := rooms.GetRoomStatus(room)
		if !status.Exists {
			rooms.RecordIPFailure(clientIP)
			writeJSONResponse(w, http.StatusForbidden, map[string]string{
				"error": "Invalid room code or PIN.",
			})
			return
		}
		if pin == "" || !rooms.VerifyRoomPin(room, pin) {
			rooms.RecordPinFailure(clientIP, room)
			writeJSONResponse(w, http.StatusForbidden, map[string]string{
				"error": "Invalid room code or PIN.",
			})
			return
		}
		rooms.ClearPinFailures(clientIP, room)
		writeJSONResponse(w, http.StatusOK, status)
	}))

	mux.HandleFunc("POST /api/push/subscribe", requireToken(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 512*1024)
		var body struct {
			RoomCode     string                  `json:"roomCode"`
			RoomPin      string                  `json:"roomPin"`
			Subscription *StoredPushSubscription `json:"subscription"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSONResponse(w, http.StatusBadRequest, map[string]string{
				"error": "Invalid JSON body.",
			})
			return
		}

		roomCode := strings.ToUpper(strings.TrimSpace(body.RoomCode))
		roomPin := strings.TrimSpace(body.RoomPin)
		if roomCode == "" || len(roomCode) > 64 || roomPin == "" || body.Subscription == nil {
			writeJSONResponse(w, http.StatusBadRequest, map[string]string{
				"error": "roomCode, roomPin, and subscription are required.",
			})
			return
		}

		clientIP := getClientIP(r)
		if rooms.IsRateLimited(clientIP, roomCode) {
			writeJSONResponse(w, http.StatusTooManyRequests, map[string]string{
				"error": "Too many failed PIN attempts. Try again later.",
			})
			return
		}

		status := rooms.GetRoomStatus(roomCode)
		if !status.Exists || !rooms.VerifyRoomPin(roomCode, roomPin) {
			rooms.RecordPinFailure(clientIP, roomCode)
			writeJSONResponse(w, http.StatusForbidden, map[string]string{
				"error": "Invalid room code or PIN, or desktop room is offline.",
			})
			return
		}
		rooms.ClearPinFailures(clientIP, roomCode)

		count, subErr := pushService.Subscribe(roomCode, HashPin(roomPin), *body.Subscription)
		if subErr != nil {
			writeJSONResponse(w, http.StatusBadRequest, map[string]string{
				"error": subErr.Error(),
			})
			return
		}
		writeJSONResponse(w, http.StatusOK, map[string]any{
			"ok":            true,
			"subscriptions": count,
		})
	}))

	mux.HandleFunc("POST /api/push/unsubscribe", requireToken(func(w http.ResponseWriter, r *http.Request) {
		r.Body = http.MaxBytesReader(w, r.Body, 512*1024)
		var body struct {
			RoomCode string `json:"roomCode"`
			RoomPin  string `json:"roomPin"`
			Endpoint string `json:"endpoint"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			writeJSONResponse(w, http.StatusBadRequest, map[string]string{
				"error": "Invalid JSON body.",
			})
			return
		}

		roomCode := strings.ToUpper(strings.TrimSpace(body.RoomCode))
		roomPin := strings.TrimSpace(body.RoomPin)
		endpoint := strings.TrimSpace(body.Endpoint)
		if roomCode == "" || len(roomCode) > 64 || roomPin == "" || endpoint == "" {
			writeJSONResponse(w, http.StatusBadRequest, map[string]string{
				"error": "roomCode, roomPin, and endpoint are required.",
			})
			return
		}

		clientIP := getClientIP(r)
		if rooms.IsRateLimited(clientIP, roomCode) {
			writeJSONResponse(w, http.StatusTooManyRequests, map[string]string{
				"error": "Too many failed PIN attempts. Try again later.",
			})
			return
		}

		if !rooms.VerifyRoomPin(roomCode, roomPin) && !pushService.VerifyRoomPin(roomCode, HashPin(roomPin)) {
			rooms.RecordPinFailure(clientIP, roomCode)
			writeJSONResponse(w, http.StatusForbidden, map[string]string{
				"error": "Invalid room code or PIN.",
			})
			return
		}
		rooms.ClearPinFailures(clientIP, roomCode)

		removed := pushService.Unsubscribe(roomCode, endpoint)
		writeJSONResponse(w, http.StatusOK, map[string]any{
			"ok":      true,
			"removed": removed,
		})
	}))

	mux.HandleFunc("/ws", rooms.HandleWS)

	staticHandler := newStaticPWAHandler(cfg.WebDistDir)
	mux.Handle("/", staticHandler)

	return &App{
		Handler:     securityHeadersMiddleware(mux),
		Rooms:       rooms,
		PushService: pushService,
	}, nil
}

func newStaticPWAHandler(webDistDir string) http.Handler {
	absDist, err := filepath.Abs(webDistDir)
	if err != nil {
		absDist = webDistDir
	}
	info, statErr := os.Stat(absDist)
	hasDist := statErr == nil && info.IsDir()

	if !hasDist {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.URL.Path == "/" && r.Method == http.MethodGet {
				writeJSONResponse(w, http.StatusOK, map[string]string{
					"name":   "AGY Mobile Relay Server",
					"status": "running",
					"note":   "Web PWA build not found. Run `npm run build:web` to serve the PWA.",
				})
				return
			}
			http.NotFound(w, r)
		})
	}

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet && r.Method != http.MethodHead {
			http.NotFound(w, r)
			return
		}
		p := r.URL.Path
		if strings.HasPrefix(p, "/api/") || p == "/ws" || p == "/health" || p == "/status" {
			http.NotFound(w, r)
			return
		}

		if p == "/" && r.URL.Query().Get("session") == "" && r.URL.Query().Get("code") == "" {
			landingFile := filepath.Join(absDist, "landing.html")
			if st, err := os.Stat(landingFile); err == nil && !st.IsDir() {
				w.Header().Set("Cache-Control", "no-cache")
				http.ServeFile(w, r, landingFile)
				return
			}
		}

		cleanRel := filepath.FromSlash(strings.TrimPrefix(filepath.ToSlash(p), "/"))
		candidate := filepath.Clean(filepath.Join(absDist, cleanRel))

		// Prevent escaping absDist via path traversal.
		if candidate != absDist && !strings.HasPrefix(candidate, absDist+string(filepath.Separator)) {
			http.NotFound(w, r)
			return
		}

		if st, err := os.Stat(candidate); err == nil && !st.IsDir() {
			base := filepath.Base(candidate)
			if strings.HasPrefix(p, "/assets/") {
				w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
			} else if base == "sw.js" || base == "index.html" || base == "manifest.webmanifest" || base == "landing.html" || base == "landing.js" {
				w.Header().Set("Cache-Control", "no-cache")
			}
			http.ServeFile(w, r, candidate)
			return
		}

		indexFile := filepath.Join(absDist, "index.html")
		if _, err := os.Stat(indexFile); err == nil {
			w.Header().Set("Cache-Control", "no-cache")
			http.ServeFile(w, r, indexFile)
			return
		}

		http.NotFound(w, r)
	})
}

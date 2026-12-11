package main

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// ServerConfig holds runtime configuration loaded from environment variables.
type ServerConfig struct {
	Port            int
	Host            string
	AccessToken     string
	DataDir         string
	VapidPublicKey  string
	VapidPrivateKey string
	VapidSubject    string
	WebDistDir      string
	MaxPayloadBytes int64
}

// LoadConfig reads ServerConfig from environment variables with sensible defaults.
func LoadConfig() ServerConfig {
	port := 8787
	if raw := strings.TrimSpace(os.Getenv("PORT")); raw != "" {
		if parsed, err := strconv.Atoi(raw); err == nil && parsed > 0 {
			port = parsed
		}
	}

	host := os.Getenv("HOST")
	if host == "" {
		host = "0.0.0.0"
	}

	dataDir := os.Getenv("DATA_DIR")
	if dataDir == "" {
		dataDir = "./data"
	}
	if abs, err := filepath.Abs(dataDir); err == nil {
		dataDir = abs
	}

	vapidSubject := strings.TrimSpace(os.Getenv("VAPID_SUBJECT"))
	if vapidSubject == "" {
		vapidSubject = "mailto:admin@agymobile.local"
	}

	webDistDir := os.Getenv("WEB_DIST_DIR")
	if webDistDir == "" {
		webDistDir = filepath.Join("..", "web", "dist")
	}
	if abs, err := filepath.Abs(webDistDir); err == nil {
		webDistDir = abs
	}

	var maxPayload int64 = 4 * 1024 * 1024 // 4 MiB
	if raw := strings.TrimSpace(os.Getenv("MAX_PAYLOAD_BYTES")); raw != "" {
		if parsed, err := strconv.ParseInt(raw, 10, 64); err == nil && parsed > 0 {
			maxPayload = parsed
		}
	}

	return ServerConfig{
		Port:            port,
		Host:            host,
		AccessToken:     strings.TrimSpace(os.Getenv("ACCESS_TOKEN")),
		DataDir:         dataDir,
		VapidPublicKey:  strings.TrimSpace(os.Getenv("VAPID_PUBLIC_KEY")),
		VapidPrivateKey: strings.TrimSpace(os.Getenv("VAPID_PRIVATE_KEY")),
		VapidSubject:    vapidSubject,
		WebDistDir:      webDistDir,
		MaxPayloadBytes: maxPayload,
	}
}

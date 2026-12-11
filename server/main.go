package main

import (
	"context"
	"log"
	"net"
	"net/http"
	"os/signal"
	"strconv"
	"syscall"
	"time"
)

func main() {
	cfg := LoadConfig()
	app, err := NewApp(cfg)
	if err != nil {
		log.Fatalf("[AGY Server] Failed to initialize: %v", err)
	}

	addr := net.JoinHostPort(cfg.Host, strconv.Itoa(cfg.Port))
	srv := &http.Server{
		Addr:              addr,
		Handler:           app.Handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
		MaxHeaderBytes:    64 * 1024,
	}

	go func() {
		log.Printf("[AGY Server] Go server listening on http://%s", addr)
		if cfg.AccessToken != "" {
			log.Printf("[AGY Server] Access token protection: ENABLED")
		} else {
			log.Printf("[AGY Server] Access token protection: DISABLED (public relay mode)")
		}
		log.Printf("[AGY Server] Data directory: %s", cfg.DataDir)
		log.Printf("[AGY Server] Web PWA directory: %s", cfg.WebDistDir)

		if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
			log.Fatalf("[AGY Server] Listen error: %v", err)
		}
	}()

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	<-ctx.Done()

	log.Printf("[AGY Server] Shutting down...")
	shutdownCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_ = srv.Shutdown(shutdownCtx)
	app.Close()
}

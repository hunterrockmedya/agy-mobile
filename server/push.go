package main

import (
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

// PushKeys stores the client subscription curve key and auth secret.
type PushKeys struct {
	P256dh string `json:"p256dh"`
	Auth   string `json:"auth"`
}

// StoredPushSubscription matches the browser PushSubscription.toJSON() payload.
type StoredPushSubscription struct {
	Endpoint       string   `json:"endpoint"`
	ExpirationTime *int64   `json:"expirationTime,omitempty"`
	Keys           PushKeys `json:"keys"`
}

type roomPushRecord struct {
	PinHash       string                   `json:"pinHash"`
	Subscriptions []StoredPushSubscription `json:"subscriptions"`
}

type vapidKeysFile struct {
	PublicKey  string `json:"publicKey"`
	PrivateKey string `json:"privateKey"`
	Subject    string `json:"subject"`
}

// PushOptions configures PushService initialization.
type PushOptions struct {
	DataDir         string
	VapidPublicKey  string
	VapidPrivateKey string
	VapidSubject    string
}

const (
	maxPushSubscriptionsPerRoom = 20
	maxNotifyPerRoomWindow      = 10
	notifyWindow                = 60 * time.Second
	maxNotifyQueue              = 64
	notifyWorkers               = 4
	maxConcurrentPushSends      = 16
)

type notifyJob struct {
	roomCode string
	title    string
	body     string
	data     map[string]any
}

var cgnatCIDR = func() *net.IPNet {
	_, cidr, _ := net.ParseCIDR("100.64.0.0/10")
	return cidr
}()

// PushService manages VAPID keys, persisted subscriptions, and Web Push delivery.
type PushService struct {
	mu            sync.RWMutex
	dataDir       string
	subsFile      string
	vapidFile     string
	publicKey     string
	privateKey    string
	subject       string
	httpClient    *http.Client
	rooms         map[string]*roomPushRecord
	notifyMu      sync.Mutex
	notifyBuckets map[string]*rateLimitBucket
	notifyQueue   chan notifyJob
	sendSem       chan struct{}
	stopCh        chan struct{}
	closeOnce     sync.Once
}

func isDisallowedIP(ip net.IP) bool {
	if ip == nil {
		return true
	}
	if v4 := ip.To4(); v4 != nil {
		ip = v4
	}
	if ip.IsLoopback() ||
		ip.IsPrivate() ||
		ip.IsLinkLocalUnicast() ||
		ip.IsLinkLocalMulticast() ||
		ip.IsInterfaceLocalMulticast() ||
		ip.IsMulticast() ||
		ip.IsUnspecified() {
		return true
	}
	if cgnatCIDR != nil && cgnatCIDR.Contains(ip) {
		return true
	}
	return false
}

func validatePushEndpoint(rawURL string) error {
	u, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return errors.New("Invalid Web Push endpoint URL.")
	}
	if !strings.EqualFold(u.Scheme, "https") {
		return errors.New("Web Push endpoint must use https://.")
	}
	if u.User != nil {
		return errors.New("Web Push endpoint must not contain userinfo.")
	}
	host := strings.ToLower(strings.TrimSuffix(u.Hostname(), "."))
	if host == "" {
		return errors.New("Web Push endpoint host is required.")
	}
	if host == "localhost" || strings.HasSuffix(host, ".localhost") ||
		strings.HasSuffix(host, ".local") || strings.HasSuffix(host, ".internal") {
		return errors.New("Web Push endpoint host is not allowed.")
	}
	if ip := net.ParseIP(host); ip != nil && isDisallowedIP(ip) {
		return errors.New("Web Push endpoint IP address is not allowed.")
	}
	return nil
}

func newSafePushHTTPClient() *http.Client {
	dialer := &net.Dialer{Timeout: 10 * time.Second}
	transport := &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			host, port, err := net.SplitHostPort(addr)
			if err != nil {
				return nil, err
			}
			ips, err := net.DefaultResolver.LookupIPAddr(ctx, host)
			if err != nil {
				return nil, err
			}
			if len(ips) == 0 {
				return nil, errors.New("no IP addresses resolved for push host")
			}
			for _, ipAddr := range ips {
				if isDisallowedIP(ipAddr.IP) {
					return nil, errors.New("blocked connection to disallowed IP address")
				}
			}
			return dialer.DialContext(ctx, network, net.JoinHostPort(ips[0].IP.String(), port))
		},
	}
	return &http.Client{
		Timeout:   15 * time.Second,
		Transport: transport,
		CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
			return errors.New("redirects are disabled for web push endpoints")
		},
	}
}

// NewPushService initializes VAPID details and loads persisted subscriptions.
func NewPushService(opts PushOptions) (*PushService, error) {
	if err := os.MkdirAll(opts.DataDir, 0o700); err != nil {
		return nil, err
	}

	ps := &PushService{
		dataDir:       opts.DataDir,
		subsFile:      filepath.Join(opts.DataDir, "subscriptions.json"),
		vapidFile:     filepath.Join(opts.DataDir, "vapid.json"),
		subject:       opts.VapidSubject,
		httpClient:    newSafePushHTTPClient(),
		rooms:         make(map[string]*roomPushRecord),
		notifyBuckets: make(map[string]*rateLimitBucket),
		notifyQueue:   make(chan notifyJob, maxNotifyQueue),
		sendSem:       make(chan struct{}, maxConcurrentPushSends),
		stopCh:        make(chan struct{}),
	}
	if ps.subject == "" {
		ps.subject = "mailto:admin@agymobile.local"
	}

	if err := ps.initVapid(opts); err != nil {
		return nil, err
	}
	ps.loadSubscriptions()
	for i := 0; i < notifyWorkers; i++ {
		go ps.notifyWorker()
	}
	return ps, nil
}

// Close shuts down the background push notification workers.
func (ps *PushService) Close() {
	ps.closeOnce.Do(func() {
		close(ps.stopCh)
	})
}

func (ps *PushService) notifyWorker() {
	for {
		select {
		case <-ps.stopCh:
			return
		case job := <-ps.notifyQueue:
			ps.NotifyRoom(job.roomCode, job.title, job.body, job.data)
		}
	}
}

func (ps *PushService) initVapid(opts PushOptions) error {
	if opts.VapidPublicKey != "" && opts.VapidPrivateKey != "" {
		ps.publicKey = opts.VapidPublicKey
		ps.privateKey = opts.VapidPrivateKey
	} else if raw, err := os.ReadFile(ps.vapidFile); err == nil {
		var stored vapidKeysFile
		if jsonErr := json.Unmarshal(raw, &stored); jsonErr == nil {
			if stored.PublicKey != "" && stored.PrivateKey != "" {
				ps.publicKey = stored.PublicKey
				ps.privateKey = stored.PrivateKey
				if stored.Subject != "" {
					ps.subject = stored.Subject
				}
			}
		}
	}

	if ps.publicKey == "" || ps.privateKey == "" {
		// webpush.GenerateVAPIDKeys returns (privateKey, publicKey, err).
		priv, pub, err := webpush.GenerateVAPIDKeys()
		if err != nil {
			return err
		}
		ps.privateKey = priv
		ps.publicKey = pub

		payload, err := json.MarshalIndent(vapidKeysFile{
			PublicKey:  ps.publicKey,
			PrivateKey: ps.privateKey,
			Subject:    ps.subject,
		}, "", "  ")
		if err != nil {
			return err
		}
		if err := writeFileAtomic(ps.vapidFile, payload, 0o600); err != nil {
			return err
		}
	}

	return nil
}

// normalizeSubscriber strips any leading "mailto:" because webpush-go prepends
// "mailto:" automatically whenever Subscriber does not start with "https:".
func normalizeSubscriber(subject string) string {
	trimmed := strings.TrimSpace(subject)
	if strings.HasPrefix(strings.ToLower(trimmed), "mailto:") {
		return trimmed[len("mailto:"):]
	}
	return trimmed
}

func writeFileAtomic(target string, data []byte, perm os.FileMode) error {
	dir := filepath.Dir(target)
	tmp, err := os.CreateTemp(dir, ".tmp-*")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := true
	defer func() {
		if cleanup {
			_ = os.Remove(tmpName)
		}
	}()

	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(perm); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		return err
	}
	cleanup = false
	return nil
}

func (ps *PushService) loadSubscriptions() {
	raw, err := os.ReadFile(ps.subsFile)
	if err != nil {
		ps.rooms = make(map[string]*roomPushRecord)
		return
	}
	var parsed map[string]*roomPushRecord
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed == nil {
		ps.rooms = make(map[string]*roomPushRecord)
		return
	}
	ps.rooms = parsed
}

func (ps *PushService) persistLocked() {
	payload, err := json.MarshalIndent(ps.rooms, "", "  ")
	if err != nil {
		return
	}
	_ = writeFileAtomic(ps.subsFile, payload, 0o600)
}

// GetPublicKey returns the base64url VAPID public key.
func (ps *PushService) GetPublicKey() string {
	ps.mu.RLock()
	defer ps.mu.RUnlock()
	return ps.publicKey
}

// GetSubject returns the configured VAPID subject string.
func (ps *PushService) GetSubject() string {
	ps.mu.RLock()
	defer ps.mu.RUnlock()
	return ps.subject
}

// Subscribe stores or updates a push subscription for a room.
func (ps *PushService) Subscribe(roomCode, pinHash string, sub StoredPushSubscription) (int, error) {
	code := strings.ToUpper(strings.TrimSpace(roomCode))
	if code == "" || sub.Endpoint == "" || sub.Keys.P256dh == "" || sub.Keys.Auth == "" {
		return 0, errors.New("Invalid Web Push subscription payload.")
	}
	if err := validatePushEndpoint(sub.Endpoint); err != nil {
		return 0, err
	}

	ps.mu.Lock()
	defer ps.mu.Unlock()

	existing := ps.rooms[code]
	if existing == nil || existing.PinHash != pinHash {
		ps.rooms[code] = &roomPushRecord{
			PinHash:       pinHash,
			Subscriptions: []StoredPushSubscription{sub},
		}
	} else {
		updated := false
		for i := range existing.Subscriptions {
			if existing.Subscriptions[i].Endpoint == sub.Endpoint {
				existing.Subscriptions[i] = sub
				updated = true
				break
			}
		}
		if !updated {
			if len(existing.Subscriptions) >= maxPushSubscriptionsPerRoom {
				return 0, errors.New("Too many push subscriptions for this room.")
			}
			existing.Subscriptions = append(existing.Subscriptions, sub)
		}
	}

	ps.persistLocked()
	return len(ps.rooms[code].Subscriptions), nil
}

// Unsubscribe removes a push subscription endpoint from a room.
func (ps *PushService) Unsubscribe(roomCode, endpoint string) bool {
	code := strings.ToUpper(strings.TrimSpace(roomCode))

	ps.mu.Lock()
	defer ps.mu.Unlock()

	record := ps.rooms[code]
	if record == nil {
		return false
	}

	before := len(record.Subscriptions)
	filtered := make([]StoredPushSubscription, 0, before)
	for _, s := range record.Subscriptions {
		if s.Endpoint != endpoint {
			filtered = append(filtered, s)
		}
	}
	if len(filtered) == before {
		return false
	}

	if len(filtered) == 0 {
		delete(ps.rooms, code)
	} else {
		record.Subscriptions = filtered
	}
	ps.persistLocked()
	return true
}

// GetSubscriptionCount returns the number of registered push subscriptions for a room.
func (ps *PushService) GetSubscriptionCount(roomCode string) int {
	code := strings.ToUpper(strings.TrimSpace(roomCode))
	ps.mu.RLock()
	defer ps.mu.RUnlock()
	if rec := ps.rooms[code]; rec != nil {
		return len(rec.Subscriptions)
	}
	return 0
}

// VerifyRoomPin verifies a hashed PIN against the persisted room push record.
func (ps *PushService) VerifyRoomPin(roomCode, pinHash string) bool {
	code := strings.ToUpper(strings.TrimSpace(roomCode))
	if code == "" || pinHash == "" {
		return false
	}
	ps.mu.RLock()
	rec := ps.rooms[code]
	expected := ""
	if rec != nil {
		expected = rec.PinHash
	}
	ps.mu.RUnlock()
	if expected == "" {
		return false
	}
	return TimingSafeTokenEqual(expected, pinHash)
}

// EnqueueNotify rate-limits per room and queues a push notification on bounded workers.
func (ps *PushService) EnqueueNotify(roomCode, title, body string, data map[string]any) bool {
	code := strings.ToUpper(strings.TrimSpace(roomCode))
	if code == "" {
		return false
	}
	now := time.Now()
	ps.notifyMu.Lock()
	b := ps.notifyBuckets[code]
	if b == nil || now.After(b.resetAt) {
		if b == nil && len(ps.notifyBuckets) >= 10000 {
			for k, v := range ps.notifyBuckets {
				if now.After(v.resetAt) {
					delete(ps.notifyBuckets, k)
				}
			}
			if len(ps.notifyBuckets) >= 10000 {
				ps.notifyMu.Unlock()
				return false
			}
		}
		ps.notifyBuckets[code] = &rateLimitBucket{failures: 1, resetAt: now.Add(notifyWindow)}
	} else if b.failures >= maxNotifyPerRoomWindow {
		ps.notifyMu.Unlock()
		return false
	} else {
		b.failures++
	}
	ps.notifyMu.Unlock()

	select {
	case <-ps.stopCh:
		return false
	case ps.notifyQueue <- notifyJob{roomCode: code, title: title, body: body, data: data}:
		return true
	default:
		return false
	}
}

// NotifyRoom delivers a Web Push notification to all subscriptions in the given room.
func (ps *PushService) NotifyRoom(roomCode, title, body string, data map[string]any) (sent int, removed int) {
	code := strings.ToUpper(strings.TrimSpace(roomCode))

	ps.mu.RLock()
	record := ps.rooms[code]
	if record == nil || len(record.Subscriptions) == 0 {
		ps.mu.RUnlock()
		return 0, 0
	}
	subs := make([]StoredPushSubscription, len(record.Subscriptions))
	copy(subs, record.Subscriptions)
	pubKey := ps.publicKey
	privKey := ps.privateKey
	subscriber := normalizeSubscriber(ps.subject)
	ps.mu.RUnlock()

	if title == "" {
		title = "AGY Mobile"
	}
	dataCopy := make(map[string]any, len(data)+1)
	for k, v := range data {
		dataCopy[k] = v
	}
	dataCopy["roomCode"] = code

	notifPayload, err := json.Marshal(map[string]any{
		"title": title,
		"body":  body,
		"data":  dataCopy,
	})
	if err != nil {
		return 0, 0
	}

	var resMu sync.Mutex
	dead := make(map[string]struct{})
	var wg sync.WaitGroup

	for _, s := range subs {
		wg.Add(1)
		go func(sub StoredPushSubscription) {
			defer wg.Done()
			select {
			case ps.sendSem <- struct{}{}:
			case <-ps.stopCh:
				return
			}
			defer func() { <-ps.sendSem }()
			resp, sendErr := webpush.SendNotification(notifPayload, &webpush.Subscription{
				Endpoint: sub.Endpoint,
				Keys: webpush.Keys{
					P256dh: sub.Keys.P256dh,
					Auth:   sub.Keys.Auth,
				},
			}, &webpush.Options{
				Subscriber:      subscriber,
				VAPIDPublicKey:  pubKey,
				VAPIDPrivateKey: privKey,
				TTL:             300,
				HTTPClient:      ps.httpClient,
			})
			if resp != nil {
				_ = resp.Body.Close()
				if resp.StatusCode == http.StatusNotFound || resp.StatusCode == http.StatusGone {
					resMu.Lock()
					dead[sub.Endpoint] = struct{}{}
					resMu.Unlock()
					return
				}
				if resp.StatusCode >= 200 && resp.StatusCode < 300 && sendErr == nil {
					resMu.Lock()
					sent++
					resMu.Unlock()
				}
			}
		}(s)
	}
	wg.Wait()

	if len(dead) > 0 {
		ps.mu.Lock()
		if rec := ps.rooms[code]; rec != nil {
			kept := make([]StoredPushSubscription, 0, len(rec.Subscriptions))
			for _, s := range rec.Subscriptions {
				if _, isDead := dead[s.Endpoint]; !isDead {
					kept = append(kept, s)
				}
			}
			if len(kept) == 0 {
				delete(ps.rooms, code)
			} else {
				rec.Subscriptions = kept
			}
			ps.persistLocked()
		}
		ps.mu.Unlock()
		removed = len(dead)
	}

	return sent, removed
}

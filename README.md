# AGY Mobile

Self-hosted, **End-to-End Encrypted (AES-256-GCM)** mobile companion for **Antigravity IDE**.

Control your local Antigravity IDE sessions from your phone (iOS / Android PWA) or browser over the public relay (`https://agymobile.cv`) or your own self-hosted Docker server — no third-party workers or external push services required.

---

## Features

- **End-to-End Encryption (`AES-256-GCM` + Ephemeral `ECDH P-256`):** Prompts, replies, diffs, artifacts, and terminal output are encrypted on your PC using dedicated **per-device 256-bit keys** and decrypted only on your paired devices.
- **Flexible Pairing & Desktop Approval:** Pair via **QR code**, **Pairing Link** (`#hash` fragment keeps secrets out of server logs), or manual **6-char Room Code (`AGY-XXXXXX`) + 6-digit PIN** with a 45-second desktop IDE approval dialog and live web countdown.
- **Multi-PC & Per-Device Revocation:** Switch between multiple paired computers in the PWA, and view or permanently revoke individual connected/paired devices directly from the IDE sidebar.
- **Live Chat & Agent Control:** Stream thoughts and tool steps, send messages with **Slash Commands (`/`)** and **`@file` mentions**, toggle **Plan / Fast** mode, run `/btw` side questions, approve/reject tool & plan interactions, revert steps, and send interactive terminal input.
- **Git Working Tree & Artifacts:** Inspect working tree diffs, stage/unstage/commit changes, switch branches, and preview Markdown, Mermaid diagrams, sandboxed HTML artifacts, images, and browser recordings.
- **Quotas & Web Push Notifications:** Monitor account model quotas with reset timers and receive background **Web Push** notifications (TR / EN) with configurable privacy levels.

---

## Architecture

- **`shared/`**: Shared TypeScript protocol types, `AES-256-GCM` E2EE crypto (`Web Crypto API`), and URL `#hash` pairing encoder/parser.
- **`server/`**: Self-hosted **Go** relay server providing:
  - Blind WebSocket relay (`/ws`) with first-frame auth, room/PIN verification, rate limiting, ECDH handshake forwarding, and optional `ACCESS_TOKEN` gate.
  - Self-hosted **VAPID Web Push** (`webpush-go`) persisted in `DATA_DIR`.
  - Static hosting for the Mobile PWA (~3–10 MB RAM static binary in Alpine).
- **`extension/`**: Antigravity / VS Code extension (`agy-mobile`) that connects locally to Antigravity's language server hubs, watches `brain/` transcripts, enforces workspace sandboxing, encrypts traffic end-to-end, and shows QR pairing + connected devices in the sidebar.
- **`web/`**: Mobile-first PWA (React + Vite + Tailwind CSS) with QR camera scanner, Multi-PC switcher, chat/thinking/tools, Git diffs, artifacts, quotas, and Web Push (TR / EN).

---

## Quick Start

### Option A — Instant Setup (Default Public Relay)

No server setup is required. The extension defaults to `https://agymobile.cv`, which acts strictly as a blind E2EE relay:

1. Install the **AGY Mobile** extension in Antigravity IDE (from **GitHub Releases** `.vsix` or Open VSX).
2. Open the **AGY Mobile** sidebar icon, then scan the QR code from your phone or click **Open Mobile Web App**.

### Option B — Self-Hosted Docker

1. Copy `.env.example` to `.env`:
   ```bash
   cp .env.example .env
   ```
   - **Private mode (recommended for personal / friends use):** set `ACCESS_TOKEN=your-strong-secret` in `.env`.
   - **Public mode:** leave `ACCESS_TOKEN=` empty so anyone can pair through your server.

2. Start the server + PWA (pulls the multi-arch GHCR image for `amd64` / `arm64`):
   ```bash
   docker compose pull && docker compose up -d
   ```
   *(Prefer building locally from source instead? Run `docker compose up -d --build`.)*
   `docker-compose.yml` binds strictly to `127.0.0.1:8787` by design. Place a TLS reverse proxy (**Caddy**, **Nginx**, **Traefik**, or **Cloudflare Tunnel**) in front of `127.0.0.1:8787` so the PWA runs over `https://` and `wss://` (required for camera QR scanning and Web Push on mobile).

---

## Environment Variables (`.env`)

| Variable | Default | Description |
| --- | --- | --- |
| `PORT` | `8787` | Internal HTTP/WebSocket port inside the container (`docker-compose.yml` maps `127.0.0.1:${PORT:-8787}:8787`). |
| `ACCESS_TOKEN` | `""` | Optional shared secret for private hosting; leave empty for open relay mode. |
| `DATA_DIR` | `./data` (`/data` in Docker) | Persistent directory for auto-generated VAPID keys (`vapid.json`) and push subscriptions. |
| `VAPID_SUBJECT` | `mailto:admin@agymobile.local` | Contact URI (`mailto:...` or `https://...`) included in Web Push VAPID claims. |
| `VAPID_PUBLIC_KEY` | `""` | Optional pre-generated VAPID public key (auto-generated if omitted). |
| `VAPID_PRIVATE_KEY` | `""` | Optional pre-generated VAPID private key (auto-generated if omitted). |
| `MAX_PAYLOAD_BYTES` | `4194304` (4 MiB) | Maximum WebSocket message payload size in bytes. |

---

## Installing the IDE Extension

- **From GitHub Releases (Recommended):** Download `agy-mobile-0.0.1.vsix` from the repository's **Releases** page.
- **Or build `.vsix` from source:**
  ```bash
  npm install
  npm run package:extension
  ```
  Output: `extension/agy-mobile-0.0.1.vsix`.

Then in Antigravity IDE:
1. Open **Extensions** → `...` → **Install from VSIX...** and select the `.vsix` file.
2. Open the **AGY Mobile** sidebar icon.
3. Keep the default **Server URL** (`https://agymobile.cv`) or enter your self-hosted **Server URL** (and **Access Token** if set), click **Save & Reconnect**, and scan the QR code from your phone.

---

## Local Development

**Prerequisites:** `Node.js 22+`, `Go 1.23+` (plus optional `python3`/`python` on PATH for reading IDE SQLite conversation metadata).

```bash
npm install
npm run generate:icons
npm run build
npm test
npm run test:server
```

Run server and web dev servers in two terminals:
```bash
npm run dev:server
npm run dev:web
```

---

## Security Notes

- **E2EE & Per-Device Keys:** Prompt text, replies, code diffs, and tool outputs are encrypted on your PC (`AES-256-GCM`) using dedicated per-device 256-bit keys and decrypted only on your paired devices. The relay server only forwards opaque ciphertexts.
- **Room Auth, Desktop Approval & Limits:** Rooms use a 6-character code (`AGY-XXXXXX`) and 6-digit PIN with server-side rate limiting and a limit of **5 mobile devices per room**. Manual Code + PIN logins trigger an ephemeral `ECDH P-256` key exchange that requires explicit approval inside your Antigravity IDE window (45s timeout) before provisioning the device key.
- **Per-Device Revocation:** Removing a connected or offline paired device from the IDE sidebar permanently deletes its key and disconnects it immediately without affecting your other devices.
- **URL Fragment Pairing:** Room PIN, E2EE key, and optional token are placed inside the URL `#hash` fragment, never in query parameters, so web servers and proxies do not log them.
- **IDE Workspace Sandbox:** File read and Git working-tree access from the extension is strictly confined to active Antigravity workspace roots.
- **Push Privacy Mode:** In the extension settings (`agyMobile.pushPrivacyMode`), `private` (default) sends generic push notifications (*"Task Completed"* / *"Approval Needed"*) without leaking conversation titles or code snippets to the push service.

---

## License

GNU Affero General Public License v3.0 (AGPL-3.0) — see [LICENSE](./LICENSE).

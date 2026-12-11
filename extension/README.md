# AGY Mobile

Self-hosted, **End-to-End Encrypted (AES-256-GCM)** mobile companion bridge for **Antigravity IDE**.

Control your local Antigravity IDE sessions from your phone or browser (iOS / Android / Desktop PWA) through your own self-hosted relay server or the default public relay — no third-party workers required.

---

## Features

- **End-to-End Encryption (`AES-256-GCM` + Ephemeral `ECDH P-256`):** Prompts, replies, diffs, artifacts, and terminal output are encrypted on your PC using dedicated per-device 256-bit keys and decrypted only on your paired devices.
- **QR, Link & Code+PIN Setup:** Pair instantly by scanning the sidebar QR code, pasting the pairing link (`#hash` fragment keeps keys out of server logs), or entering the 6-character Room Code + 6-digit PIN with a 45-second IDE approval prompt.
- **Multi-PC & Device Management:** Switch seamlessly between multiple paired computers from the mobile PWA, and view or revoke individual devices directly from the IDE sidebar.
- **Live Chat & Agent Control:** Stream thoughts and tool steps, send messages with **Slash Commands (`/`)** and **`@file` mentions**, toggle **Plan / Fast** mode, run `/btw` side questions, approve/reject tool & plan interactions, revert steps, and send interactive terminal input.
- **Git Working Tree & Artifacts:** Inspect working tree diffs, stage/unstage/commit changes, switch branches, and preview Markdown, Mermaid diagrams, sandboxed HTML artifacts, images, and browser recordings.
- **Quotas & Web Push Notifications:** Monitor account model quotas with reset timers and receive background Web Push notifications with configurable privacy levels.

---

## Quick Start

1. Open the **AGY Mobile** icon in the Antigravity Activity Bar.
2. Keep the default **Server URL** (`https://agymobile.cv`) or enter your self-hosted **Server URL** (and optional **Access Token**) and click **Save & Reconnect**.
3. Click **Open Mobile Web App** or scan the QR code from your phone to pair.

---

## Extension Settings

| Setting | Default | Description |
| --- | --- | --- |
| `agyMobile.serverUrl` | `https://agymobile.cv` | URL of your self-hosted AGY Mobile relay & PWA server. |
| `agyMobile.accessToken` | `""` | Optional access token configured on a private AGY Mobile server. |
| `agyMobile.deviceName` | `""` | Friendly PC name shown in the mobile app (defaults to hostname). |
| `agyMobile.autoStart` | `true` | Automatically start the AGY Mobile bridge when the IDE launches. |
| `agyMobile.idleTimeoutMinutes` | `0` | Disconnect bridge after N minutes with no mobile device connected (`0` = disabled). |
| `agyMobile.ideInactivitySleepHours` | `0` | Sleep bridge after N hours of IDE/agent inactivity (`0` = disabled, 24/7). |
| `agyMobile.pushPrivacyMode` | `"private"` | Web Push detail level: `private` hides titles/snippets; `detailed` includes titles. |

---

## Security

- **Per-Device 256-bit Keys (`AES-256-GCM`):** Each paired browser or PWA receives a unique 256-bit key; all room keys, PIN checks, and payloads remain strictly between your IDE extension and paired devices.
- **45s Desktop Approval:** Manual Code + PIN logins trigger an ephemeral `ECDH P-256` handshake requiring explicit **Allow** confirmation inside your Antigravity IDE window before issuing a device key.
- **Instant Single-Device Revocation:** Removing a device in the **Connected Devices** list deletes its key permanently and disconnects it without affecting other devices.
- **Workspace Sandbox:** File reading and Git working-tree access are strictly restricted to active Antigravity workspace roots.

## License

GNU Affero General Public License v3.0 (AGPL-3.0).

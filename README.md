# FlowEra InterConnectX

[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/gxmq-ux/flowera-interconnectx)

Cross-ecosystem continuity platform uniting Apple (`macOS`, `iOS`, `iPadOS`), `Windows`, `Android`, `Linux`, and any modern web browser with end-to-end encrypted (`ECDH P-256` + `HKDF-SHA256` + `AES-GCM-256`) signaling and direct `WebRTC` peer-to-peer streaming.

## Architecture

- **`packages/shared`** — Wire protocol contracts and isomorphic Web Crypto E2EE primitives (`ECDH P-256`, `HKDF-SHA256`, `AES-GCM-256`).
- **`apps/api`** — Fastify 5 + Socket.IO signaling & REST server, Argon2id password authentication, PKCE OAuth 2.0 / OIDC (`Google`, `Apple`, `GitHub`, `Microsoft`), PostgreSQL schema (runs embedded `PGlite` out of the box or external PostgreSQL via `DATABASE_URL`), Redis / in-process TTL store (`REDIS_URL`), VAPID Web Push, and zero-knowledge encrypted chunk relay.
- **`apps/web`** — React 19 + TypeScript + Vite SPA built on a strict 3-color Swiss palette (`#F4F3EF`, `#141517`, `#FF3B1D`) and continuous-curvature superellipse Liquid Glass squircles.
- **`apps/agent`** — Cross-platform Node Companion Agent (`macOS`, `Windows`, `Linux`) streaming native OS CPU, RAM, disk, GPU, and network throughput via `systeminformation` plus system clipboard sync via `clipboardy` and encrypted relay file reception.

## Quick Start

```powershell
# 1. Build the production frontend bundle
npm run build

# 2. Start the unified HTTP (:4000) + LAN HTTPS (:4443) API, WebSocket & Web server
npm run start
```

Open `http://localhost:4000` on your workstation (or `https://<your-lan-ip>:4443` on a phone on the same Wi-Fi).

### Pairing the Native Companion Agent

1. Sign in at `http://localhost:4000/auth`, land on `/platform`, and click the **+** button to generate an 8-digit pairing code.
2. Pair and start the agent:

```powershell
npm run agent -- pair XXXX-XXXX --server http://localhost:4000
npm run agent -- run
```

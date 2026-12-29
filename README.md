# Hearth

[Deutsch](README.de.md)

Hearth is a self-hosted chat for large language models. Several people share one server, each with their own API keys. A chat can also hand its work to a coding agent on your own computer: in an isolated sandbox (a Linux VM on Windows, Podman on Linux and macOS), or in the direct mode right in the project folder, with every command approved on the computer.

- **Your keys, your server:** Anthropic, OpenAI, Gemini, Mistral, OpenRouter, Ollama and any OpenAI-compatible endpoint such as DeepSeek. Keys are stored encrypted and only serve their owner.
- **Research:** web search with sources per paragraph, approval for hosts you did not name, warnings for text that looks like a prompt injection.
- **Files, skills, flashcards and memory:** documents and images in the chat, instructions for kinds of tasks, decks to study and export.
- **Agents with guard rails:** network rules per project, API keys never in the sandbox, every change reviewed before it reaches your branch.
- **An app for phone and desktop** (PWA) that stays in step across devices and reads offline.

All features: [`docs/features.md`](docs/features.md).

## How it fits together

```
Browser ──HTTPS──► Server (API, web app, SQLite or Postgres)
                     ▲
                     │ WebSocket tunnel, device token
                     │
Your PC: hearth background service ──► sandbox (VM with Podman) or direct mode
                                          ├─ gateway (network rules, approvals)
                                          └─ the agent with a copy of the project
```

[`docs/how-it-works.md`](docs/how-it-works.md) explains the parts and the reasoning behind them (German).

## Requirements

- **Server:** Docker with Compose 2.24 or newer, on amd64 or arm64. A Raspberry Pi with 4 GB of RAM is enough.
- **Client (optional, for agents):** Windows 11 (x64 or ARM64), Linux or macOS. The sandbox on Windows needs Hyper-V (Pro, Enterprise or Education) and about 16 GB of RAM; the direct mode needs neither.

## Quick start

### Server

```sh
mkdir hearth && cd hearth
curl -LO https://raw.githubusercontent.com/johnnyjack123/hearth/main/docker-compose.yml
mkdir -p data && sudo chown 1000:1000 data
echo "PUBLIC_URL=http://<address-of-this-machine>:8080" > .env
docker compose up -d
docker compose logs server | grep "setup code"
```

Open `PUBLIC_URL`, create the first account with the setup code from the log (it becomes the admin) and add an API key under Settings → API keys. Postgres, web search, HTTPS, updates and backups: [`docs/deploy.md`](docs/deploy.md).

#### Settings (`.env`)

All settings go into `.env` next to `docker-compose.yml`. Only `PUBLIC_URL` is required; an empty value means the default.

<details>
<summary>All settings with explanations</summary>

<!-- env-template -->
```sh
# --- Required ---

# The address at which browsers and computers reach the server, exactly as
# it appears in the browser. It is part of the pairing link, and sign-in
# cookies only work for it (with https:// they are "Secure", so signing in
# over http://<ip> in the LAN stops working).
PUBLIC_URL=http://192.168.1.50:8080

# --- Docker Compose (read by docker-compose.yml, not by the server) ---

# Port on the host.
HEARTH_PORT=8080

# Host address the port is bound to. Empty: all addresses (needed when the
# reverse proxy runs on another machine, or there is no proxy). 127.0.0.1:
# only this machine, when the proxy runs here or reaches the server through
# a Docker network.
HEARTH_BIND=

# Image version for server and markitdown: latest (state of main) or a
# version number such as 0.5.0.
HEARTH_IMAGE_TAG=latest

# Optional services: postgres, search, or both (postgres,search).
# COMPOSE_PROFILES=postgres,search

# --- Security ---

# Secret for sessions and the encryption of API keys, at least 32
# characters (openssl rand -base64 48). Empty: the server creates one in
# data/server-secret. Lose it and the stored keys are gone; back it up
# together with the database.
HEARTH_SECRET=

# Behind a reverse proxy: exactly its address (several separated by
# commas), never a whole network. Only from there does the server believe
# X-Forwarded-For, i.e. the browser's address (sign-in lockout, pairing).
# If the proxy shares a Docker network with the server, its address there,
# fixed in the proxy's compose file. Empty: the address of the connection.
TRUSTED_PROXIES=

# Further addresses the web app is reached at, separated by commas (for
# example the LAN address next to the public one).
TRUSTED_ORIGINS=

# Setup code for the first account. Empty: the server creates one and
# writes it to the log as long as there is no account.
HEARTH_SETUP_CODE=

# --- Database (default: SQLite in ./data) ---

# Postgres: switch on the postgres profile (COMPOSE_PROFILES) and set both.
# Characters such as / ? # @ : % in the password are percent-encoded in
# the URL.
POSTGRES_PASSWORD=
# DATABASE_URL=postgres://hearth:<POSTGRES_PASSWORD>@postgres:5432/hearth

# --- Web search ---

# Secret of the bundled SearXNG (profile search), openssl rand -hex 32.
# Then set up the search in the web app: Administration → Server → Web
# search, SearXNG, http://searxng:8080.
SEARXNG_SECRET=

# --- Limits per account ---

# Web searches per account and day, chats and agents together. Stops a
# model that searches without end (search engines then block the server's
# IP for an hour). Empty: 200, 0: no limit.
SEARCHES_PER_DAY=

# Megabytes of imported chats (without their files) per account and day.
# Protects disk and database from huge imports. Empty: 512, 0: no limit.
IMPORT_MB_PER_DAY=
```
<!-- /env-template -->

</details>

After changing `.env`: `docker compose up -d` (Compose recreates the containers whose settings changed).

### Windows client

1. Download `hearth-setup-x64.exe` or `hearth-setup-arm64.exe` from the [latest release](https://github.com/johnnyjack123/hearth/releases/latest) and run it. It installs the programs for your user and Git if needed, and on request the sandbox: Podman and a VM (up to about 1.4 GB of downloads).
2. Near the end it asks for the server's address (`PUBLIC_URL`), shows a code and opens a confirmation page: sign in there and confirm. The PC's agents then use your account's models; the API keys never leave the server.
3. In a project folder, run `hearth init`. The project appears in the web chat under the gear menu → Environment. `hearth` alone starts the agent in the terminal.

Details and troubleshooting: [`docs/client.md`](docs/client.md).

### Linux and macOS

```sh
curl -fsSL https://github.com/johnnyjack123/hearth/releases/latest/download/install.sh | sh
```

Installs `hearth`, its background service and the desktop app for your user and runs `hearth setup`. Details: [`docs/client-unix.md`](docs/client-unix.md).

## Documentation

The detailed documentation is in German.

| Document | Contents |
|---|---|
| [`docs/features.md`](docs/features.md) | Everything Hearth does (English) |
| [`docs/deploy.md`](docs/deploy.md) | Server: installation, updates, backups, HTTPS, internet exposure |
| [`docs/client.md`](docs/client.md) | Windows client: setup, projects, web chat and terminal, troubleshooting |
| [`docs/client-unix.md`](docs/client-unix.md) | Linux and macOS: installation, sandbox, direct mode, approvals |
| [`docs/security/concept.md`](docs/security/concept.md) | Security concept: sandbox and direct mode |
| [`docs/how-it-works.md`](docs/how-it-works.md) | How the parts work and why they were built this way |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | Versions and what comes next |

## Development

```sh
pnpm install
pnpm --filter @hearth/server dev     # API on :8080
pnpm --filter @hearth/web dev        # web app on :5173
pnpm --filter @hearth/server test
cargo build && cargo test
```

The server and web app are TypeScript (Hono, React, AI SDK); the client, the VM service and the network gateway are Rust.

## Status and license

Hearth is in active development and has not reached 1.0. The Windows programs are not code-signed yet, so SmartScreen and Microsoft Defender may warn about them.

Hearth is free software under the [GNU Affero General Public License v3.0 or later](LICENSE.md). If you run a modified version as a service for others, you must offer them its source code.

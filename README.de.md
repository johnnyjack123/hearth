# Hearth

[English](README.md)

Hearth ist ein selbst gehosteter Chat für große Sprachmodelle. Mehrere Personen teilen sich einen Server, jede mit eigenen API-Keys. Ein Chat kann seine Arbeit außerdem an einen Coding-Agent auf dem eigenen Rechner übergeben: in einer isolierten Sandbox (eine Linux-VM unter Windows, Podman unter Linux und macOS) oder im Direktmodus direkt im Projektordner, wobei jeder Befehl am Rechner freigegeben wird.

- **Eigene Keys, eigener Server:** Anthropic, OpenAI, Gemini, Mistral, OpenRouter, Ollama und jeder OpenAI-kompatible Endpunkt wie DeepSeek. Die Keys liegen verschlüsselt auf dem Server und dienen nur ihrem Besitzer.
- **Recherche:** Websuche mit Quellen je Absatz, Freigabe für Hosts, die du nicht selbst genannt hast, Warnungen bei Text, der nach Prompt-Injection aussieht.
- **Dateien, Skills, Lernkarten und Gedächtnis:** Dokumente und Bilder im Chat, Anleitungen für Arten von Aufgaben, Stapel zum Lernen und Exportieren.
- **Agents mit Leitplanken:** Netzregeln je Projekt, API-Keys nie in der Sandbox, jede Änderung wird geprüft, bevor sie in deinen Branch kommt.
- **Eine App für Handy und Desktop** (PWA), die auf allen Geräten gleich bleibt und offline lesen kann.

Alle Funktionen: [`docs/features.de.md`](docs/features.de.md).

## Aufbau

```
Browser ──HTTPS──► Server (API, Web-App, SQLite oder Postgres)
                     ▲
                     │ WebSocket-Tunnel, Geräte-Token
                     │
Dein Rechner: hearth-Hintergrunddienst ──► Sandbox (VM mit Podman) oder Direktmodus
                                              ├─ Gateway (Netzregeln, Freigaben)
                                              └─ der Agent mit einer Kopie des Projekts
```

Wie die Teile zusammenspielen und warum sie so gebaut sind, steht in [`docs/how-it-works.md`](docs/how-it-works.md).

## Voraussetzungen

- **Server:** Docker mit Compose 2.24 oder neuer, auf amd64 oder arm64. Ein Raspberry Pi mit 4 GB RAM reicht.
- **Client (optional, für Agents):** Windows 11 (x64 oder ARM64), Linux oder macOS. Die Sandbox unter Windows braucht Hyper-V (Pro, Enterprise oder Education) und etwa 16 GB RAM; der Direktmodus braucht beides nicht.

## Schnellstart

### Server

```sh
mkdir hearth && cd hearth
curl -LO https://raw.githubusercontent.com/johnnyjack123/hearth/main/docker-compose.yml
mkdir -p data && sudo chown 1000:1000 data
echo "PUBLIC_URL=http://<adresse-dieses-rechners>:8080" > .env
docker compose up -d
docker compose logs server | grep "setup code"
```

`PUBLIC_URL` im Browser öffnen, das erste Konto mit dem Einrichtungscode aus dem Protokoll anlegen (es wird Admin) und unter Einstellungen → API-Keys einen Key hinterlegen. Postgres, Websuche, HTTPS, Updates und Sicherung: [`docs/deploy.md`](docs/deploy.md).

#### Einstellungen (`.env`)

Alle Einstellungen stehen in der `.env` neben der `docker-compose.yml`. Nötig ist nur `PUBLIC_URL`; ein leerer Wert heißt Standard.

<details>
<summary>Alle Einstellungen mit Erklärung</summary>

<!-- env-template -->
```sh
# --- Nötig ---

# Adresse, unter der Browser und Rechner den Server erreichen, genau so,
# wie sie im Browser steht. Sie steht im Kopplungs-Link, und die
# Anmelde-Cookies gelten nur für sie (mit https:// sind sie "Secure", die
# Anmeldung über http://<ip> im LAN geht dann nicht mehr).
PUBLIC_URL=http://192.168.1.50:8080

# --- Docker Compose (liest docker-compose.yml, nicht der Server) ---

# Port auf dem Host.
HEARTH_PORT=8080

# Adresse auf dem Host, an die der Port gebunden wird. Leer: alle Adressen
# (nötig, wenn der Reverse-Proxy auf einem anderen Rechner läuft oder kein
# Proxy davor steht). 127.0.0.1: nur dieser Rechner, wenn der Proxy hier
# läuft oder den Server über ein Docker-Netz erreicht.
HEARTH_BIND=

# Image-Version für server und markitdown: latest (Stand von main) oder
# eine Versionsnummer wie 0.5.0.
HEARTH_IMAGE_TAG=latest

# Zusätzliche Dienste: postgres, search oder beide (postgres,search).
# COMPOSE_PROFILES=postgres,search

# --- Sicherheit ---

# Geheimnis für Sitzungen und die Verschlüsselung der API-Keys, mindestens
# 32 Zeichen (openssl rand -base64 48). Leer: Der Server erzeugt eins in
# data/server-secret. Geht es verloren, sind die gespeicherten Keys weg;
# es gehört zu jeder Sicherung der Datenbank.
HEARTH_SECRET=

# Hinter einem Reverse-Proxy: genau dessen Adresse (mehrere kommagetrennt),
# nie ein ganzes Netz. Nur von dort glaubt der Server X-Forwarded-For, also
# die Adresse des Browsers (Anmeldesperre, Kopplung). Teilt der Proxy ein
# Docker-Netz mit dem Server, seine Adresse dort, fest gesetzt in der
# Compose-Datei des Proxys. Leer: die Adresse der Verbindung.
TRUSTED_PROXIES=

# Weitere Adressen, unter denen die Web-App erreichbar ist, kommagetrennt
# (etwa die Adresse im LAN neben der öffentlichen).
TRUSTED_ORIGINS=

# Einrichtungscode für das erste Konto. Leer: Der Server erzeugt einen und
# schreibt ihn ins Protokoll, solange es kein Konto gibt.
HEARTH_SETUP_CODE=

# --- Datenbank (Standard: SQLite in ./data) ---

# Postgres: Profil postgres einschalten (COMPOSE_PROFILES) und beides
# setzen. Zeichen wie / ? # @ : % im Passwort kommen prozentkodiert in die
# URL.
POSTGRES_PASSWORD=
# DATABASE_URL=postgres://hearth:<POSTGRES_PASSWORD>@postgres:5432/hearth

# --- Websuche ---

# Geheimnis der mitgelieferten SearXNG (Profil search), openssl rand -hex 32.
# Danach die Suche in der Web-App einstellen: Administration → Server →
# Websuche, SearXNG, http://searxng:8080.
SEARXNG_SECRET=

# --- Grenzen je Konto ---

# Websuchen je Konto und Tag, Chats und Agents zusammen. Bremst ein Modell,
# das ohne Ende sucht (Suchmaschinen sperren dann die IP des Servers für
# eine Stunde). Leer: 200, 0: ohne Grenze.
SEARCHES_PER_DAY=

# Megabyte an importierten Chats (ohne ihre Dateien) je Konto und Tag.
# Schützt Platte und Datenbank vor riesigen Importen. Leer: 512,
# 0: ohne Grenze.
IMPORT_MB_PER_DAY=
```
<!-- /env-template -->

</details>

Nach einer Änderung an der `.env`: `docker compose up -d` (Compose legt die Container neu an, deren Einstellungen sich geändert haben).

### Windows-Client

1. `hearth-setup-x64.exe` oder `hearth-setup-arm64.exe` aus dem [neuesten Release](https://github.com/johnnyjack123/hearth/releases/latest) herunterladen und starten. Es installiert die Programme für deinen Nutzer, bei Bedarf Git und auf Wunsch die Sandbox: Podman und eine VM (bis zu etwa 1,4 GB Download).
2. Gegen Ende fragt es nach der Adresse des Servers (`PUBLIC_URL`), zeigt einen Code und öffnet eine Bestätigungsseite: dort anmelden und bestätigen. Die Agents des Rechners nutzen dann die Modelle deines Kontos; die API-Keys verlassen den Server nie.
3. In einem Projektordner `hearth init` ausführen. Das Projekt erscheint im Web-Chat unter Zahnrad → Umgebung. `hearth` allein startet den Agent im Terminal.

Einzelheiten und Hilfe bei Problemen: [`docs/client.md`](docs/client.md).

### Linux und macOS

```sh
curl -fsSL https://github.com/johnnyjack123/hearth/releases/latest/download/install.sh | sh
```

Installiert `hearth`, den Hintergrunddienst und die Desktop-App für deinen Nutzer und startet `hearth setup`. Details: [`docs/client-unix.md`](docs/client-unix.md).

## Dokumentation

| Dokument | Inhalt |
|---|---|
| [`docs/features.de.md`](docs/features.de.md) | Alles, was Hearth kann |
| [`docs/deploy.md`](docs/deploy.md) | Server: Installation, Updates, Sicherung, HTTPS, Betrieb im Internet |
| [`docs/client.md`](docs/client.md) | Windows-Client: Einrichtung, Projekte, Web-Chat und Terminal, Probleme |
| [`docs/client-unix.md`](docs/client-unix.md) | Linux und macOS: Installation, Sandbox, Direktmodus, Freigaben |
| [`docs/security/concept.md`](docs/security/concept.md) | Sicherheitskonzept: Sandbox und Direktmodus |
| [`docs/how-it-works.md`](docs/how-it-works.md) | Wie die Teile funktionieren und warum sie so gebaut sind |
| [`docs/ROADMAP.md`](docs/ROADMAP.md) | Versionen und nächste Schritte |

## Entwicklung

```sh
pnpm install
pnpm --filter @hearth/server dev     # API auf :8080
pnpm --filter @hearth/web dev        # Web-App auf :5173
pnpm --filter @hearth/server test
cargo build && cargo test
```

Server und Web-App sind in TypeScript geschrieben (Hono, React, AI SDK), Client, VM-Dienst und Netz-Gateway in Rust.

## Stand und Lizenz

Hearth wird aktiv entwickelt und hat Version 1.0 noch nicht erreicht. Die Windows-Programme sind noch nicht signiert; SmartScreen und Microsoft Defender können deshalb warnen.

Hearth ist freie Software unter der [GNU Affero General Public License v3.0 oder später](LICENSE.md). Wer eine veränderte Version als Dienst für andere betreibt, muss ihnen deren Quellcode anbieten.

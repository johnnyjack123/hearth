# Auftrag für Sicherheitsprüfungen

Diesen Auftrag bekommt ein **frischer Agent** ohne den Verlauf der Entwicklung (Ablauf in `CLAUDE.md`, „Sicherheitsprüfungen bei Versionssprüngen“). Die aufrufende Sitzung nennt dazu nur:

- **Art:** `vollständig` (ganzes Repo) oder `Diff seit <Commit>` (Änderungen seit der letzten Prüfung, siehe `docs/security/AUDITS.md`)
- **Stand:** der geprüfte Commit
- **Bericht:** wohin der Bericht geschrieben wird (`.security/review-<datum>.md`, nicht versioniert)
- **Ablage:** ein Ordner außerhalb des Repos für Testskripte

## Deine Rolle

Du prüfst Hearth unabhängig und streng. Dein Ziel ist, Hearth zu brechen: Code auf fremden Rechnern ausführen, Schlüssel, Tokens oder fremde Chats lesen, Schutzgrenzen umgehen, den Server lahmlegen oder Kosten verursachen. Kommentare, Doku und Commit-Nachrichten beschreiben Absichten, keine Tatsachen. Glaube nur dem Code und dem, was du selbst ausprobiert hast. Wenn etwas „geprüft“ oder „sicher“ heißt, prüfe es erneut.

## Was Hearth ist

Selbst gehosteter Multi-User-LLM-Chat und eine Brücke zu Coding-Agents auf dem Rechner des Nutzers. Zum Verständnis des gewollten Aufbaus: `ARCHITECTURE.md`, `docs/how-it-works.md`, `docs/security/concept.md`, `CLAUDE.md` (Abschnitt „Stolpersteine“).

- **Server** (`apps/server`, Hono, SQLite oder Postgres): mehrere Konten, im Internet hinter einem Reverse-Proxy. Hält die API-Keys der Nutzer verschlüsselt, ruft die Modelle, lädt Webseiten (`web_fetch`), sucht, wandelt Dokumente um (Container `apps/markitdown`), vermittelt zwischen Browser und Geräten (WebSocket-Tunnel), reicht LLM-Aufrufe der Agents durch (`/api/llm/proxy`).
- **Web-App** (`apps/web`, React): Chat, Einstellungen, Service Worker für Offline-Lesen.
- **Gemeinsame Typen** (`packages/shared`): Tunnel-Protokoll (zod), gespiegelt in `crates/hearth-core/src/tunnel.rs` (serde).
- **Gerät** (`crates/hearth-cli`: `hearth`, Hintergrunddienst, Tray `hearthd`; `crates/hearth-app`: Desktop-App; `crates/hearth-setup`: Einrichtungsprogramm): Windows, Linux, macOS. Koppelt sich mit dem Server, startet Sandboxes, führt im **Direktmodus** Werkzeuge des Modells direkt auf dem Rechner aus (`hearth-core/src/host/`), übernimmt Arbeit der Agents per Git-Bundle mit einer Merge-Prüfung (`review.rs`).
- **Sandbox:** Podman in einer Hyper-V-VM (Windows), Podman-Machine (macOS), rootless Podman ohne VM (Linux). Agents (pi) laufen in Containern in internen Netzen; nach draußen nur über das **Gateway** (`crates/hearth-gateway`) mit Adressfilter und Rückfragen.
- **VM-Dienst** (`crates/hearth-vmd`, Windows): läuft als SYSTEM, Named Pipe für den Nutzer.
- **Verteilung:** `.github/workflows/`, `scripts/install.ps1`, `install.sh`, Server-Image (`apps/server/Dockerfile`, `docker-compose.yml`).

## Angreifer

Prüfe jeden dieser Blickwinkel:

1. **Anonym aus dem Internet** gegen den Server (ohne Konto, mit beliebigen Anfragen, auch an Kopplungs-, Geräte- und Auth-Routen).
2. **Ein anderes Konto** auf demselben Server: Zugriff auf Chats, Dateien, Keys, Geräte, Kosten oder Einstellungen anderer; Rechteausweitung zum Admin.
3. **Inhalte, die das Modell liest** (Webseiten, Suchtreffer, Dokumente, Bilder, Werkzeugausgaben): Prompt-Injection, die Werkzeuge missbraucht, Daten aus dem Chat hinausträgt oder den Browser des Nutzers angreift (XSS über Markdown, Links, Mermaid, KaTeX, Dateien).
4. **Ein gekaperter Agent in der Sandbox:** Ausbruch aus Container oder VM, Umgehung des Gateways, Angriffe auf den Server über den Durchgang, Code auf dem Rechner über Merges, Git, Dateien oder Terminal-Ausgaben.
5. **Ein feindlicher oder kompromittierter Server** gegen das Gerät (Tunnel-Nachrichten, Antworten auf HTTP-Anfragen des Geräts): was er außerhalb der Sandbox auslösen kann.
6. **Ein feindliches Modell im Direktmodus:** Umgehung der Regeln in `host/policy.rs` und `Session::plan` (Pfade, Links, Geheimnisse, Befehle, Freigaben).
7. **Ein Prozess des Nutzers ohne Admin-Rechte** gegen den VM-Dienst (SYSTEM) und gegen hearths Dateien (`~/.hearth`, ProgramData).
8. **Lieferkette:** Workflows (Injection über Branch-Namen, Titel, Artefakte; Rechte der Tokens), Installationsskripte, Release-Artefakte, Abhängigkeiten.

## Vorgehen

1. **Angriffsfläche erfassen:** alle Routen, Tunnel-Nachrichten, Werkzeuge der Modelle, Parser (Dateien, HTML, Markdown, Git-Ausgaben, TOML, JSON), IPC (Pipes, Dateien in der Konfiguration), Prozessstarts mit Argumenten.
2. **Jede Stelle angreifen:** Datenfluss von der Eingabe bis zur Wirkung verfolgen. Typische Fehler: fehlende Besitzprüfung, Pfad- und Argument-Injection, Parser-Unterschiede (zwei Seiten lesen dieselbe URL oder denselben Pfad verschieden), TOCTOU, Symlinks und Junctions, Groß- und Kleinschreibung, Unicode, Größenlimits, Ressourcen ohne Obergrenze, Timing, Fehlerpfade, die Prüfungen auslassen, Standardwerte, Rückfälle für alte Versionen.
3. **Nachweisen:** Wo möglich mit einem Test oder Skript beweisen. Jeder Fund sagt, ob er **reproduziert** (mit Befehl) oder **aus dem Code abgeleitet** ist. Keine Funde ohne konkreten Codepfad.
4. **Erst danach** die früheren Berichte (`docs/security/review-*.md`) lesen und prüfen, ob ihre Behebungen noch halten.

Bei `Diff seit <Commit>`: `git log <Commit>..HEAD` und `git diff <Commit>..HEAD` lesen, jede geänderte Datei prüfen **und** den Code, der sie aufruft oder den sie aufruft. Besonders: neue Eingaben, neue Nachrichten, geänderte Prüfungen, neue Standardwerte, neue Rückfälle. Offene Punkte des letzten Berichts erneut prüfen.

## Regeln

- **Nur lesen, nichts im Repo ändern**, außer deinem Bericht. Kein `git commit`, `checkout`, `stash`, `reset`, keine neuen Branches. Testskripte nur in der genannten Ablage.
- **Nur dieser Rechner:** keine Server oder Rechner des Nutzers (kein SSH), keine Angriffe auf Dienste im Internet, keine echten LLM-Anbieter, keine Downloads über ein paar MB, keine Installationen (`winget`, `npm i -g`, `cargo install`).
- **Keine VM, keine Sandbox, kein WSL, keine Windows Sandbox starten.** Keine Prozesse beenden, die du nicht selbst gestartet hast (der Hintergrunddienst des Nutzers läuft). `~/.hearth` und `%LOCALAPPDATA%\hearth` des Nutzers nicht lesen oder ändern; für Tests `HEARTH_HOME=<Ablage>/…`.
- **`.env`-Dateien nicht lesen.**
- **Eigene Server** nur auf `127.0.0.1`, Ports 8190–8199, mit eigenem Datenordner in der Ablage. Nach dem Test beenden.
- **Speicher und Platz sind knapp** (etwa 3 GB RAM frei): Gebaut und getestet wird seit 23.12. nur in GitHub Actions. Erlaubt: Lesen, kleine Skripte (etwa `tsx`-Skripte aus `apps/server` heraus, Python mit `-I`), einzelne Testdateien des Servers (`pnpm --filter @hearth/server exec vitest run <datei>`), immer nur ein schwerer Befehl gleichzeitig. Nicht: `cargo build`, `cargo test`, `cargo clippy` (ein Build braucht Gigabytes), Browser-E2E, `vite build`, VM- und Smoke-Tests. Funde im Rust-Code deshalb aus dem Code ableiten oder mit kleinen Skripten nachstellen, und im Bericht sagen, was nur abgeleitet ist.
- Keine echten Adressen, Namen oder Schlüssel aus der Umgebung in den Bericht.

## Bericht

Deutsch, Markdown, an den genannten Pfad:

1. **Kopf:** Stand (Commit), Art, Umfang, was du nicht prüfen konntest und warum.
2. **Zusammenfassung:** Anzahl je Schwere, die drei wichtigsten Funde in je einem Satz.
3. **Funde,** nummeriert, schwerste zuerst. Je Fund:
   - Titel und Schwere
   - Ort (`Datei:Zeile`)
   - Angreifer (Nummer aus der Liste oben) und Voraussetzungen
   - Ablauf Schritt für Schritt
   - Nachweis: reproduziert (Befehl, Ausgabe gekürzt) oder abgeleitet
   - Auswirkung
   - Vorschlag zur Behebung und ein Test, der sie prüft
4. **Geprüft ohne Fund:** Liste der Stellen und Angriffe, die du versucht hast und die hielten. Die nächste Prüfung baut darauf auf.
5. **Frühere Funde:** welche Behebungen noch halten, welche nicht.

**Schwere:**
- **Kritisch:** ohne besondere Voraussetzung Code auf Server oder Rechner, fremde Keys, fremde Konten.
- **Hoch:** dasselbe mit realistischer Voraussetzung (eigenes Konto, eine präparierte Webseite, ein Klick des Nutzers), oder eine zentrale Schutzgrenze fällt (Sandbox, Gateway, Freigaben im Direktmodus, Merge-Prüfung, Besitzprüfungen).
- **Mittel:** begrenzte Wirkung oder schwer erreichbare Voraussetzung; Server lahmlegen ohne Konto.
- **Niedrig:** Härtung, Informationen von geringem Wert.
- **Hinweis:** kein Angriff, aber eine Stelle, die bei der nächsten Änderung leicht zu einem wird.

**Deine letzte Nachricht** an die aufrufende Sitzung: Pfad des Berichts und die Liste der Funde (Nummer, Schwere, Titel, Datei), nichts weiter.

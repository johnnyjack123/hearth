# Progress

_Last updated: 2026-12-29 · Release 0.5.0 veröffentlicht (28./29.12.), der Server des Nutzers läuft damit: fsguard überall, Kopieren eigener Nachrichten, Schalter für frühere Denkblöcke, Export und Import von Chats, die restlichen niedrigen Funde vom 1.12., dazu die Behebungen der Diff-Prüfung seit v0.4.2 und ihrer Gegenprüfung (Berichte in `docs/security/`). Danach (29.12.): `.env`-Vorlage mit Erklärungen in beiden READMEs statt `.env.example`, Funktionsliste in `docs/features.md`. Davor (27.12.): fsguard überall: `hearth-core` samt Direktmodus, CLI, `hearthd`, VM-Dienst, Einrichtungsprogramm und Dokument-Umwandler gehen durch den Guard. Davor (24.12.): Jeder Dateizugriff der Desktop-App und des Servers geht durch den Guard von fsguard (Stolpersteine „fsguard“ in CLAUDE.md). Davor Release v0.4.6: Die Desktop-App und das Einrichtungsprogramm tragen das Hearth-Symbol (Startmenü, Taskleiste, Einstellungen). Davor (23.12.) Release v0.4.5: Deinstallieren über die Windows-Einstellungen (`hearth uninstall`, entfernt auch Sandbox, Kopplung und Ordner), Builds und Prüfungen nur noch in GitHub Actions (`web.yml`, `windows-checks.yml`). Davor (21.12.) Release v0.4.4: `hearth setup` richtet unter Windows zuerst den Direktmodus ein, die Sandbox nur auf Wunsch (Frage mit Erklärung, `--sandbox`), `hearth init` legt Direkt-Projekte an; Steuerzeichen-Filter auch unter Linux und macOS (eigenes Pseudo-Terminal, Fund 10), dazu C1-Zeichen; Desktop-App neu gestaltet (RAM gleich); Schreib-Rückfragen zeigen den Inhalt (Fund 48). Im Server-Image: gesendete Nachrichten verschwinden in der PWA nicht mehr, Fuß mit Kosten unter jeder Antwort, Anthropic und Google zählen zum Kostendeckel. Davor (20.12.) Release v0.4.3: Skills aus Vorlagen heißen `…-flow` und folgen neuen Fassungen (Obsidian, Lernkarten, Mathe Schritt für Schritt, Dokumente, Diagramme, Mails, Git, Code), Skills vom Admin für alle, Skill je Nachricht mit `/`, Export und Import als Markdown, pi lädt Skills selbst (Tunnel-Protokoll 14); Artefakte mit Lernkarten (Seitenleiste, Lernen mit Runden und Stufen, Export nach Anki, Obsidian Spaced Repetition und Markdown). Davor (19.12.): Seitenleiste zeigt laufende und ungesehene Antworten (Spinner, Punkt, Punkt am Menüknopf auf dem Handy); Skills (Einstellungen → Skills, Anleitungen für Arten von Aufgaben, Chat-Modelle laden sie mit `use_skill`, Agents bekommen sie ganz), jedes Konto startet mit dem Skill für Obsidian- und Markdown-Notizen. Davor (13.12.): Zitieren wie in einem Messenger (Karte über dem Eingabefeld, beim Modell als markiertes Zitat), Formeln kopieren als TeX, KaTeX-Darstellung repariert (CSS aus 0.19 auf HTML aus 0.16: Vektorpfeile unter dem Buchstaben, `\boxed` als Strich). Davor: Liste des Nutzers vom 7.12. abgearbeitet (PWA nach App-Wechsel, Modellwahl in der Kopfzeile auf dem Handy, Enter = neue Zeile, Kontext nach dem Zusammenfassen, Überschriften, Jev fragt nichts doppelt, Zitieren, tägliche Vorschläge, Merge im Terminal erreicht den Chat mit Tunnel-Protokoll 13). Alles in `main`, noch kein Release. Davor: Release v0.4.2 mit den Behebungen der Sicherheitsprüfung vom 1.12. (Berichte bis zum Update des Servers in `.security/`)._

## Where we are

Hearth ist ein selbst gehosteter Chat für LLMs (Server + Web-App) mit einem Windows-Client, der Coding-Agents (pi) in einer Podman-VM unter Hyper-V laufen lässt. Was es kann, steht in `README.md`. Wie es gebaut ist, steht in `ARCHITECTURE.md`. Die Stolpersteine je Bereich stehen in `CLAUDE.md`, und dort steht unter „Stand“ auch, was wann dazukam.

- **Server des Nutzers:** läuft auf seinem Heimserver hinter Nginx Proxy Manager mit HTTPS, also im Internet (Details nur in `CLAUDE.local.md`). Das Image `ghcr.io/johnnyjack123/hearth-server` baut `.github/workflows/server-image.yml` bei jedem Push auf `main`. Der Nutzer aktualisiert selbst: `docker compose pull`, dann `docker compose up -d --no-deps server`.
- **Client:** zuletzt Release v0.4.6 (24.12.; Linux und macOS seit v0.4.0), unter Windows `hearth-setup-<arch>.exe` aus den GitHub-Releases, unter Linux und macOS `install.sh` (erstmals). Der Nutzer koppelt mit `hearth setup --server <adresse>`, Projekte meldet `hearth init`.
- **Web-App** auch als PWA auf dem Handy:
  - Abstand zu Notch und Home-Balken, Tastatur verkleinert die Seite, Modellname läuft von selbst durch
  - Foto-Auswahl beim Anhängen
  - gleicher Chat auf mehreren Geräten (`GET /api/events`)
  - Hinweis „Neu laden“ nach einem Server-Update
- **Repo:** `github.com/johnnyjack123/hearth`, seit 17.11. öffentlich. Feature-Branch je Block, nach jedem geprüften Stück per `--no-ff` in `main` gemergt und gepusht (Freigabe des Nutzers).

Gebaut und geprüft wird seit 23.12. nur in GitHub Actions (CLAUDE.md, Arbeitsweise): Feature-Branch pushen, Läufe mit `gh run list --branch <branch>` ansehen, erst bei Grün nach `main` mergen.

## Next step

0i. **Erledigt (28./29.12.): Release 0.5.0.** In `main` seit 27./28.12.: fsguard überall (0h), Kopieren eigener Nachrichten, Schalter „Frühere Gedankengänge mitschicken“ (Einstellungen → Chat), Export und Import ausgewählter Chats (Einstellungen → Chat → „Chats übertragen“; danach kann die alte Pi-Instanz weg, Ablauf in `docs/deploy.md`), die restlichen niedrigen Funde vom 1.12. (Server: 30, 37, 38; Client: 46, 47, 50 mit `hearth restore`, 51 mit Ports in den Netzregeln) und ein Kostendeckel, der eine Antwort zählt, die während des Nachlesens endet. Diff-Prüfung seit v0.4.2 (1 hoch, 6 mittel, 7 niedrig, 8 Hinweise) und Gegenprüfung (1 mittel, 2 niedrig, 4 Hinweise) sind behoben bis auf die Hinweise 15 (erhöhter Code aus dem Benutzerordner), 20 (Import verrät vergebene Chat-IDs) und 22 (Renovate merged fsguard-Patches selbst, Entscheidung des Nutzers). Berichte in `docs/security/review-2026-12-28.md` und `…-fixes.md` (veröffentlicht 29.12., nachdem der Server des Nutzers 0.5.0 hatte). Nur auf dem Rechner des Nutzers prüfbar: `hearth vmd install` mit dem neuen Sperren von `C:\ProgramData\hearth`, `hearth uninstall` mit VM, Titel und Fortschritt von pi mit dem neuen Terminal-Filter, Filter in mintty. `.env.example` gibt es nicht mehr: Die Vorlage steht mit Erklärungen in beiden READMEs, ein Server-Test hält sie vollständig (29.12., Wunsch des Nutzers). Verhalten im Direktmodus geändert (Werkzeuge sehen kein `.git`, Schreiben ist atomar, `grep` auf einen fehlenden Pfad ist ein Fehler).
0h. **Erledigt (27.12.): fsguard überall** (Wunsch des Nutzers: „alles einmal clean auf fsguard“, danach 0.5.0 mit Prüfung). In `main`: Dokument-Umwandler (Python, eigener Lint-Job). Auf `feat/fsguard-all`: `hearth-core` (ein Guard je Prozess, Programme melden ihre Ordner an), Direktmodus mit eigenem Guard je Sitzung (Projektordner ohne `.git`, Pfade außerhalb nur für einen Aufruf), VM-Dienst, Einrichtungsprogramm, Desktop-App mit den Rechten für `hearth-core`, Gateway nur mit begründeten Ausnahmen (Steuer-Socket), `clippy.toml` für den ganzen Workspace. Dazu CLI und `hearthd` (eigener Guard). Offen: CI grün, Merge, Diff-Prüfung für 0.5.0 (Basis: letzte Zeile in `docs/security/AUDITS.md`), Behebungen, Release nach Rückfrage. Nur in CI geprüft; was auf dem Rechner des Nutzers anders läuft (VM-Dienst als SYSTEM, Umbenennen laufender Programme beim Update, Direktmodus mit Pfaden außerhalb), prüft er mit dem Release.
0g. **Erledigt (24.12.): fsguard in Desktop-App und Server** (Wunsch des Nutzers, Skill `fsguard`). Die App liest die Konfiguration nur noch über einen Guard (lesend, ohne `tokens.json`), Sperre und Fokus liegen in `desktop/` der Konfiguration; der Server liest und schreibt Datenordner, Uploads, SQLite und Web-Build nur über einen Guard. Kommt mit dem nächsten Release bzw. Server-Image. Renovate öffnet PRs für neue fsguard-Versionen nur, wenn die Renovate-App für das Repo installiert ist.
0f. **Neu (24.12.): Hearth-Symbol für `hearth-app.exe` und `hearth-setup.exe`** (Wunsch des Nutzers; CLAUDE.md, Desktop-App, „Programmsymbol unter Windows“). Kam mit Release v0.4.6 (24.12.); der Nutzer prüft Startmenü und Taskleiste. Ein schon angeheftetes Taskleisten-Symbol muss er eventuell einmal lösen und neu anheften.
0e. **Neu (23.12.): Deinstallieren über die Windows-Einstellungen** (Wunsch des Nutzers). Der Nutzer hat seine alte Installation am 23.12. von Hand entfernt (geprüft: nichts übrig außer zwei leeren `.lock`-Dateien unter `.config\containers\podman\machine\hyperv`). Der Eintrag kam mit Release v0.4.5 (23.12.); er erscheint, sobald `hearth setup` aus diesem Release lief. Der UAC-Teil mit echter VM ist nur auf seinem Rechner prüfbar.
0d. **Neu (21.12.): Rückmeldung des Nutzers zu v0.4.4** (Setup mit Direktmodus als Standard, neue App, Vorschau in Schreib-Rückfragen; im Server-Image die verschwindenden Nachrichten und der Fuß unter jeder Antwort). Der Filter unter Linux und macOS ist nur in der CI geprüft (Linux-Laptop war nicht erreichbar). Offen bis 0.5.0: niedrige Funde 47, 50, 51 und Reste von 30, 37, 38, 46; vor 0.5.0 die Diff-Prüfung durch einen frischen Agenten (Wunsch des Nutzers).
0c. **Neu (20.12.): Rückmeldung des Nutzers zu v0.4.3** (Skills mit `-flow`, Skill je Nachricht, Lernkarten unter Artefakte, pi lädt Skills selbst). Server per `docker compose pull` und `docker compose up -d --no-deps server`, Client per Einrichtungsprogramm des Releases. Ein unveränderter Obsidian-Skill heißt danach von selbst `obsidian-flow`. Noch nie echt gelaufen: `use_skill` in pi (braucht die VM; geprüft sind Server-Route, Gateway-Pfad und die Erweiterung als Datei), ebenso der Schritt „Merge im Terminal erreicht den Chat“ in `scripts/smoke-connect.sh`.
0b. **Erledigt (19./20.12.): Seitenleiste und Skills.** Vorlagen folgen jetzt neuen Fassungen, solange der Nutzer sie nicht ändert; Agents laden Skills ab Protokoll 14 selbst.
0a. **Neu (13.12.): Rückmeldung des Nutzers zu Zitieren und Formeln.** Kommt mit dem nächsten Server-Image (nur Web und Server, kein Client).
0. **Neu (7.12.): Rückmeldung des Nutzers zur Liste vom 7.12.** Alles ist in `main`, der Server bekommt es mit dem nächsten Image (`docker compose pull`, `docker compose up -d --no-deps server`). Zwei Teile laufen auf dem Rechner und brauchen ein neues hearth-Release: der Jev-Speicher für den Diff (`jev_cache.rs`) und die Meldung nach einem Merge im Terminal (`workspaces.rs`, Protokoll 13). Release nur auf Wunsch des Nutzers; 0.4.3 ohne eigene Prüfung, 0.5.0 erst nach einer Diff-Prüfung (CLAUDE.md „Sicherheitsprüfungen“). Der neue Schritt „Merge im Terminal erreicht den Chat“ in `scripts/smoke-connect.sh` ist noch nie gelaufen (braucht die VM und ein aktuelles Gateway-Image; vorher den Stand des Nutzers sichern, Stolpersteine „TLS im Gateway“).
1. **Rückmeldung des Nutzers von echten Geräten:** Der Live-Abgleich zwischen Handy und Laptop geht (18.11.). Die Foto-Auswahl war ausgegraut, weil im Chat DeepSeek V4 Pro gewählt war; laut models.dev liest es nur Text. Seit `fix/photo-hint` steht der Grund im Menü (gemergt 18.11.). Offen ist noch die Tastatur auf dem iPhone.
2. **Erledigt (21.11.): Standardmodell für neue Chats.** Einstellungen → Chat, gilt auf allen Geräten. Der Nutzer stellt dort einmal DeepSeek V4.1 Flash über OpenRouter ein, sobald der Server aktualisiert ist.
3. **Erledigt (21.11.): Kleine Client-Texte** (`pi.toml`-Kommentar, Hinweis in `hearth init`) sind in v0.4.0.
3a. **Erledigt (24./25.11.): Rechte des Direktmodus** (Wunsch des Nutzers): Geheimnisse nie lesbar (auch nicht per Befehl, der sie nennt), Systemordner, hearths Ordner und Startdateien gesperrt, Jev bewertet jeden Befehl, Freigaben „für diesen Chat“ sichtbar und zurücknehmbar (App, `hearth host revoke`, Browser), Übersicht „Was darf der Agent?“. Tunnel-Protokoll 12. Am 26.11. auf dem Linux-Laptop geprüft: Kern-Tests (24) und `smoke-host.sh` (40 Prüfungen) grün, App rendert offscreen wie unter Windows. Veröffentlicht mit v0.4.1 (1.12.); der Server des Nutzers bekommt es mit dem nächsten `docker compose pull`.
3c. **Erledigt (1.12.): Recherche ohne Antwort** (Meldung des Nutzers): Fünf Antworten in zwei Wochen endeten nach genau 12 Recherche-Schritten auf einem Werkzeugaufruf, ohne Text (lesend in der Datenbank des Servers geprüft). Der letzte Schritt läuft jetzt ohne Werkzeuge mit der Bitte um die Antwort.
3d. **Erledigt (3.12.): Sicherheitsprüfung, Behebungen, Gegenprüfung, Release 0.4.2.** Berichte veröffentlicht am 8.12. (Server des Nutzers lief 0.4.2): `docs/security/review-2026-12-01.md`, `review-2026-12-03-fixes.md`, je mit „Stand der Behebung“. Offen aus den Prüfungen: Fund 10 vom 3.12. (OSC-Filter unter Linux/macOS, 0.5.0), Teile von 29/30/37/38, niedrige Funde 47, 48, 50, 51 und Hinweise (Tabelle im Bericht).
3b. **Erledigt (26.11.): Offline lesen und Entwürfe** (Wünsche des Nutzers): Service Worker hält App und zuletzt geladene Chats vor (nur über HTTPS), ohne Server zeigt die App sie mit einem Hinweis und sperrt das Senden; der Text im Eingabefeld bleibt je Chat im Browser (Neuladen, Chatwechsel). Abmelden löscht beides. Die Desktop-App nennt die Sandbox unter Linux jetzt „Container“ statt „VM“. Offen: Rückmeldung des Nutzers auf dem Handy (PWA über HTTPS).
4. **Phase 6 (ROADMAP, Plan vom 21.11., Konzept `docs/security/concept.md`):**
   - ✅ Schritt 1: Unix-Build (Workflow `unix.yml` grün auf Linux x64/arm64 und macOS, Tests auf dem Linux-Laptop grün).
   - ✅ Schritt 2: Proxy-Kern `hearth-core/src/host/`.
   - ✅ Schritt 3: Tunnel-Protokoll 11, Server-Schleife, Web-Karten, `hearth project host`, `hearth host`. Geprüft: Server-Tests, Browser-E2E (25/25), `scripts/smoke-host.sh` unter Windows (26/26). Auf dem Linux-Laptop mit dem Paket aus v0.4.0 ebenfalls 26/26 (21.11. abends; Server und Mock unter Windows, `ssh -R 8097:127.0.0.1:8097 linux-laptop`, dort `SERVER_URL=http://127.0.0.1:8097 SERVER_COOKIES=… CREDENTIAL=… HEARTH_BIN=… bash scripts/smoke-host.sh`).
   - Schritt 4: Benachrichtigung und Freigabe-Dialog am Rechner (heute nur `hearth host` im Terminal), geht in Schritt 5 auf.
   - 🔨 Schritt 5: Desktop-App `hearth-app` (egui): Freigaben, Projekte mit Modus, Netzregeln und Programmen der Sandbox, Rechner, Protokoll; Tray (Windows) öffnet sie und meldet Freigaben; `hearth setup` trägt sie ins Startmenü ein (Windows `Hearth.lnk`, Linux `.desktop`). Offen: Tray unter macOS und Linux (Linux: StatusNotifierItem, z. B. `ksni`; macOS: `NSStatusItem`), beides ohne echtes Testgerät hier.
   - 🔨 Schritt 7 vorgezogen: Pakete für Linux (x64, arm64, OpenSSL eingebaut) und macOS (Universal-App, ad hoc signiert) mit `scripts/install.sh` und Workflow `unix-release.yml`; Linux/macOS: `hearth setup`, `hearth doctor`, Token-Datei, Benachrichtigungen ohne Tray. Anleitung `docs/client-unix.md`.
   - 🔨 Schritt 6: Sandbox unter Linux (rootless Podman ohne VM) und macOS (Podman-Machine, `hearth setup` legt sie an) im Provider; Instanzen ohne DNS (Fund: Podman 4 löste im internen Netz externe Namen auf). Geprüft: Provider-Test in der Windows-VM; unter Ubuntu in der CI (Job `sandbox` in `unix.yml`) grün: Provider, Images (Base und Gateway im lokalen Podman gebaut), Git-Sync, Gateway mit Rückfrage und TLS, Instanz mit Installation über das Gateway. Unter Linux erreicht die Sandbox keinen Server unter `localhost` (kein gvproxy), dokumentiert. Offen: macOS-Sandbox ungeprüft (die CI-Runner haben keine verschachtelte Virtualisierung); zusätzliche Runtime unter Linux (gVisor/krun, ARCHITECTURE §3); die Images in der VM des Nutzers sind für das neue Netz-Layout veraltet (erst neu bauen, wenn er zustimmt, siehe Stolpersteine „TLS im Gateway“ zum Sichern seines Stands; beim nächsten Update baut `hearth setup` sie ohnehin neu).
   - Offen außerdem: Desktop-App und Sandbox auf dem Linux-Laptop (dort ist kein Podman installiert), Rückmeldung des Nutzers zu v0.4.0 (erstes Release mit Linux- und macOS-Paketen, 21.11.); Korrekturen kommen als 0.4.x.
   - Der Server des Nutzers braucht für den Direktmodus ein Update (Protokoll 11); ein älterer Server bekommt Direktmodus-Projekte gar nicht angeboten.
5. **Vorgemerkte kleinere Wünsche** (ROADMAP Phase 5, „Vorgemerkt“):
   - Copy-Knopf an eigenen Nachrichten
   - Schalter, ob frühere Denkblöcke mitgehen (A/B-Test)
   - Export und Import ausgewählter Chats (die alte Instanz auf dem Pi ist die Quelle; sie bleibt, bis das gebaut ist)
6. **Weg zu 1.0** (ROADMAP): Neuinstallation auf frischem Windows (auch x64), zweite Sicherheitsprüfung durch einen frischen Agenten, dann `v1.0.0-rc.1`.

## In flight / half-finished

Nichts Halbes. Alles ist committet, nach `main` gemergt und gepusht. Auf dem Linux-Laptop liegen rustup (`~/.rustup`, `~/.cargo`) und ein Klon unter `~/Dokumente/Programmieren/hearth_tests/hearth` (Freigabe des Nutzers vom 21.11.).

## Decisions made 21.11.

- **Direktmodus** (Nutzer): Freigaben am Rechner, im Browser nur per Opt-in je Projekt (`[host] browser_approvals`), weil ein gekaperter Server sonst Befehle freigeben könnte. Die Modellschleife läuft im Server (wie normale Chats), die Werkzeuge im Rust-Proxy; kein pi und kein Node auf dem Rechner.
- **Desktop-App mit egui/eframe** (Nutzer), Tray bleibt ein eigener kleiner Prozess, das Fenster läuft nur, solange es offen ist.
- **Standardmodell für neue Chats** als Einstellung je Nutzer auf dem Server, nicht fest verdrahtet.
- **Release v0.4.0 sofort** (Nutzer, 21.11. abends): Er testet wie immer mit dem Release, Korrekturen kommen als 0.4.x.

## Decisions made 12.–17.11. (älter)

- **Repo öffentlich** (17.11., Nutzer): Die Actions-Minuten für private Repos waren aufgebraucht, öffentliche Repos haben freie Runner. Die Historie wurde dreimal umgeschrieben (E-Mail, Hostnamen und Heimnetz, Serverpfade und Hardware). Eine Support-Anfrage, damit GitHub die alten Stände löscht, stellt der Nutzer nicht: Seine E-Mail steht ohnehin in 13 seiner anderen öffentlichen Repos, und Hostnamen und private Adressen hält er für unkritisch. Alte Stände bleiben deshalb über die Activity-Ansicht erreichbar. Vor dem Umschalten wurde der ganze Verlauf auf Keys, Tokens, die öffentliche Domain und Namen durchsucht; es gab keine Treffer außer zwei Testschlüsseln.
- **Freier Webzugriff gilt nur für normale Chats**, nicht für Agents. Deren Netz bestimmt der Rechner, sonst könnte ein feindlicher Server die Sandbox öffnen (Client-Prüfung, Fund 7).
- **Live-Abgleich per Server-Sent Events, nicht über den Geräte-WebSocket.** Es gibt eine Verbindung je Browser (Web Locks plus BroadcastChannel), weil über HTTP/1.1 nur sechs Verbindungen je Server gehen und NPM beim Nutzer kein HTTP/2 spricht.
- **Kein Service-Worker in der PWA.** Updates bleiben dadurch einfach: Die Startseite ist `no-cache`, und nach einem Update erscheint ein Hinweis. Offline geht deshalb nichts; das Modell läuft ohnehin auf dem Server.
- **Client bleibt auf v0.3.0:** Seitdem hat sich nur die Lizenzangabe geändert, ein Release lohnt nicht.

## Open questions for the user

- **Gelöst (18.11.): `ERR_TOO_MANY_RETRIES` in der PWA im WLAN.** Laut Mitschnitt aus `chrome://net-export` (Chrome 157, Android 17) scheitert jede Verbindung zur lokalen Adresse mit `ERR_LOCAL_NETWORK_PERMISSION_MISSING`: Android 17 verlangt für Verbindungen ins lokale Netz eine Berechtigung, und Chrome hatte sie nicht. Chrome startet die Anfrage dann bis zum Limit neu. Mit mobilen Daten zeigt der Name auf die öffentliche Adresse, deshalb ging es dort. Abhilfe: Chrome die Berechtigung erteilen; beim Nutzer bestätigt (18.11.). Steht in `docs/deploy.md` unter „Probleme“.
- Jev-Schwellen bei der Merge-Prüfung (ab 75 % schwer, ab 50 % mittel) sind geschätzt; Rückmeldung nach echten Diffs.
- Ob der OpenRouter-Key aus dem Chat vom 21.10. widerrufen wurde (er stand im Gesprächsverlauf).

## Known issues / debt

- **Mittel:** Ungeprüft auf echten Geräten: Foto-Auswahl, Live-Abgleich und Tastatur auf iOS. Der E2E deckt sie nur emuliert ab.
- **Mittel:** Die Chat-Suche ist gegen Postgres ungeprüft (nur SQLite).
- **Mittel:** Laufende Antworten, der Geräte-Hub und die Live-Ereignisse liegen nur im Speicher; ein Neustart des Servers beendet laufende Antworten.
- **Mittel:** „Neu erzeugen“ in einem verknüpften Chat schickt die Nachricht erneut, aber pis Sitzung enthält die alte Runde noch.
- **Mittel:** Die VM hat wenig RAM (auf ARM64 wächst sie nicht), und jeder podman-Aufruf kostet ~0,4 s.
- **Niedrig:** Antwortet SSH nach dem VM-Start nicht rechtzeitig (podman: „ssh: handshake failed … forcibly closed“), zeigt `hearth setup` nur podmans Text. Beim Nutzer am 21.11. nach dem Update auf 0.4.0: erst 32778 (1,35 GB frei), dann bekam die VM 1,4 GB, das Gastsystem lief nach 7 s, SSH war nach 88 s noch nicht erreichbar; Windows hatte 2,4 GB frei, Commit 27 von 31,6 GB. Kandidat für 0.4.1: Hinweis auf freien Speicher wie bei 32778, in der CLI (dann braucht der VM-Dienst kein Update).
- **Mittel:** Markdown-Bilder könnten Daten hinaustragen; das blockt nur die CSP der Produktion (der Vite-Dev-Server sendet keine).
- **Mittel:** Brave, Tavily, Jev und die Embeddings sind in Tests nur gegen Stand-ins geprüft.
- **Niedrig:** Über `http://` im LAN gibt es keine Web Locks, dann hält jeder Tab eine eigene Live-Verbindung (HTTP/1.1: höchstens sechs je Server).
- **Niedrig:** Fund 8 und 10 der Client-Prüfung sind teilweise offen (`docs/security/review-2026-11-10-client.md`).
- Die Images `hearth-server` und `hearth-markitdown` sind seit 17.11. öffentlich (anonym geprüft). Die alten `llm-harness-server` (versehentlich öffentlich) und `llm-harness-markitdown` aus der Zeit vor der Umbenennung kann der Nutzer löschen; die alte Pi-Instanz hat sie noch lokal.
- **Niedrig:** Der LLM-Durchgang (`/api/llm/`) sendet absichtlich keine Lebenszeichen. Schweigt ein Anbieter länger als `proxy_read_timeout` (nginx: 60 s), bricht der Proxy die Antwort ab.
- **Rechner des Entwicklers:** Bei knappem Speicher scheitert der Browser-E2E mit `ERR_INSUFFICIENT_RESOURCES`; dann einfach noch einmal laufen lassen. Windows Defender hält `hearth.exe` manchmal für einen Trojaner (Fehlalarm des maschinellen Lernens). Windows Sandbox nie ungefragt starten.

## Verification state

Stand 19.12. (Branches `feat/chat-activity` und `feat/skills`, danach `main`):
- `pnpm -r typecheck`, Server-Tests (382, neu: `reply-seen.test.ts`, `skills.test.ts` auf SQLite, Skills für pi in `agent.test.ts`), Node-Tests der Web-App (18) und Browser-E2E (31 Schritte, neu: laufende und ungesehene Antworten in der Seitenleiste samt Punkt am Menü auf dem Handy, Skills anlegen, schalten und im Chat laden) grün.
- Das E2E fror bisher manchmal in den letzten Schritten ein: `run-e2e.mjs` las die Ausgabe des Servers nicht, solange der Test lief (`spawnSync`), und der Server blieb an der vollen Pipe hängen. Behoben (Stolpersteine „Testen ohne den Browser des Nutzers“).
- Nicht geprüft: echte Modelle mit `use_skill`, pi mit Skills im Hinweis (nur das simulierte Gerät), Postgres für die neuen Spalten und die Tabelle `skill`.

Stand 13.12. (Branch `feat/reply-quote`, danach `main`):
- `pnpm -r typecheck`, Server-Tests (372), Node-Tests der Web-App (18, neu: gleiche KaTeX-Version für CSS und HTML, Zitat im Entwurf, Formeln im Zitat) und Browser-E2E (29 Schritte, neu: Zitat als Karte auf Desktop und Handy, Formeln kopieren als TeX, Antwort auf eine Stelle mit Formeln bis zum Modell) grün.
- KaTeX vorher und nachher in Edge verglichen (`\vec`, Indizes, `\boxed`, `\overline`, `\sqrt[3]`, `\hline`).
- Nicht geprüft: echte Modelle mit Zitat, Kopieren in andere Programme (nur das `copy`-Ereignis im Browser).

Stand 7.12. (Branches `feat/phone-chat` … `feat/workspace-refresh`, alle in `main`):
- `pnpm -r typecheck`, Server-Tests (367) und Browser-E2E (alle Schritte, neu: Abbruch mitten in der Antwort über `POST :8093/drop`, Zitieren auf Desktop und Handy, Vorschläge und Schalter) grün.
- Rust: `cargo fmt --check`, `cargo clippy --all-targets` ohne Warnungen, Unit-Tests von `hearth-core` und `hearth-cli` grün (neu: `workspaces::`, `jev_cache::`, `tunnel::`).
- Echter Lauf ohne VM für Protokoll 13 (Skript nur im Scratchpad der Sitzung): Server aus den Quellen, `hearth login`, `hearth init`, Hintergrunddienst unter `HEARTH_HOME`, gespeicherte Antwort mit „1 Commit fehlt“, `git merge --ff-only agent/<projekt>` → Chat zeigt nach ≤ 10 s `commits: 0`, Text der Antwort unverändert. Alle Prüfungen grün.
- Nicht geprüft: `smoke-connect.sh` (VM), die PWA auf dem Handy des Nutzers, echter Jev für die Caches (nur Stand-ins), Vorschläge mit einem echten Modell.

Stand 26.11. (Branch `feat/offline-drafts`, danach `main`):
- `pnpm --filter @hearth/web typecheck`, Browser-E2E (Dev-Modus, alle Schritte) grün.
- Neu: `e2e:offline` gegen den Produktions-Build: chatten, Entwurf übersteht Neuladen und Chatwechsel, Service Worker übernimmt, Server gestoppt → Chat, Liste und Entwurf da, Band „Keine Verbindung“, Senden gesperrt; Server wieder da → Band weg; Abmelden löscht Chats im Cache, Entwürfe und gemerktes Konto.
- Linux-Laptop: `cargo test -p hearth-core --lib host::` (24), `cargo test -p hearth-app` mit Bildern, `smoke-host.sh` (40 Prüfungen) über einen SSH-Rückwärtstunnel gegen Server und Mock unter Windows.
- Nicht geprüft: Offline auf echten Handys, Sandbox auf dem Laptop (kein Podman installiert).

---

## Log

### 2026-12-27
- „Suche testen“ in Administration → Server → Websuche: sucht mit den Angaben im Formular, auch ungespeichert, mit Dauer, ersten Treffern und Erklärung der Fehlercodes.
- fsguard für Dokument-Umwandler (in `main`), `hearth-core`, Direktmodus, VM-Dienst und Einrichtungsprogramm (Branch `feat/fsguard-all`).

### 2026-12-13
- Zitieren wie in einem Messenger: Karte über dem Eingabefeld (Formeln gerendert, × oder Esc), wartet mit dem Entwurf, gesendet in `metadata.quote`, beim Modell und bei Agents als markiertes Zitat vor der Nachricht.
- Formeln kopieren als TeX (`\(…\)`, `\[…\]`) statt KaTeX-Glyphen. KaTeX-CSS passt wieder zum HTML (Vektorpfeile, Indizes, `\boxed`, `\overline`, `\hline`), ein Test hält die Versionen gleich.

### 2026-12-07
- Liste des Nutzers: Antworten überstehen einen App-Wechsel in der PWA (Wiederaufnahme an Ort und Stelle, „Offline“ erst nach Bestätigung), Modellwahl in der Kopfzeile und Chat-Kosten im Composer auf dem Handy, Enter macht dort eine neue Zeile, Kontext-Ring nach dem Zusammenfassen, Überschriften auch in kurzen Antworten.
- Jev fragt nichts doppelt (Diff auf dem Rechner, Warnungen und Befehle im Server), Zitieren per Markierung, tägliche Vorschläge auf der Startseite (abschaltbar), fester OpenRouter-Anbieter auch für Titel und Zusammenfassungen.
- Tunnel-Protokoll 13: Ein Merge im Terminal erreicht die verknüpften Chats ohne neue Antwort.

### 2026-12-03
- Behebungen der Sicherheitsprüfung (Gerät, Server, Web), Gegenprüfung durch einen zweiten frischen Agenten und deren Funde behoben, Temperatur 0,3 für DeepSeek, Release v0.4.2.

### 2026-12-01
- Recherche-Antworten enden immer mit Text, Prüfablauf für Versionssprünge, Versionsplan, Release v0.4.1. Vollständige Sicherheitsprüfung gestartet.

### 2026-11-26
- Offline lesen (Service Worker, `e2e:offline`) und Entwürfe je Chat. Direktmodus auf dem Linux-Laptop geprüft; die App heißt die Linux-Sandbox jetzt „Container“.

### 2026-11-24/25
- Rechte des Direktmodus (Wunsch des Nutzers): Geheimnisse nie, Systemordner, hearths Ordner, Startdateien; Befehle mit Geheimnis-Namen abgelehnt; Jev bewertet jeden Befehl; Chat-Freigaben mit IDs, sichtbar und zurücknehmbar; Übersicht in App, Popover, CLI; Tunnel-Protokoll 12.

### 2026-11-21
- Standardmodell für neue Chats (Einstellungen → Chat).
- Phase 6 geplant und begonnen: Sicherheitskonzept, Client baut unter Linux und macOS (CI), Proxy-Kern, Tunnel-Protokoll 11 mit Direktmodus in Server, Web und CLI, Smoke-Test `smoke-host.sh`.
- Desktop-App `hearth-app` (egui), Pakete für Linux und macOS (`install.sh`, `unix-release.yml`), Sandbox unter Linux und macOS im Provider, Instanzen ohne DNS (Sicherheitsfund unter Podman 4), Sandbox-Job in `unix.yml`, Startmenü-Eintrag unter Windows.
- Release v0.4.0 (Wunsch des Nutzers). `target/` mit `cargo clean` von 36,7 GB befreit; die alte VM `harness` (8,9 GB) und der Dienst `llm-harness-vmd` stehen beim Nutzer noch, Befehle zum Entfernen hat er bekommen.

### 2026-11-12 bis 14
- Live-Abgleich zwischen Geräten (`/api/events`), Foto-Auswahl auf Touch-Geräten, Sitzung bleibt bei Verbindungsfehlern, Startseite `no-cache` mit Build-Tag und Hinweis „Neu laden“, `immutable` für `/assets` kommt jetzt wirklich an.
- Suche in den Nachrichten (Migration 0021), Neuladen statt Fehlerseite nach einem Update, Tastatur verkleinert die Seite, Modellname läuft auf Touch-Geräten von selbst durch, Abstand zu Notch und Home-Balken.
- Freier Webzugriff je Nutzer (`webFetchOpen`). Lizenz als `LICENSE.md`. Die Historie wurde zweimal umgeschrieben (Hostnamen und Heimnetz, dann Serverpfade und Hardware).

### 2026-11-08 bis 11 (v0.1.20 bis v0.3.0)
- Server bereit fürs Internet, Zwei-Faktor-Anmeldung, Umbenennung in Hearth (v0.2.0), Sicherheitsblock nach der Client-Prüfung (v0.2.2), Lebenszeichen in Streams (v0.3.0).

### 2026-11-01 bis 07 (v0.1.12 bis v0.1.19)
- Gedächtnis, Fortschrittsliste, lange Dokumente und OCR, Kostendeckel, Versionen, Sicherheitsprüfung mit allen hohen und mittleren Funden behoben, Optionsmenü im Composer, fester OpenRouter-Anbieter, Chat-Tags.

### 2026-10 (Phasen 0 bis 4, v0.1.0 bis v0.1.11)
- Sandbox-Kern, Gateway, VM-Dienst, Merge-Prüfung, Web-Chat ↔ Umgebung, Recherche, Tray-App, Installer, App-Katalog, Dateien im Chat. Einzelheiten stehen in `CLAUDE.md` („Stand“) und im Git-Log.

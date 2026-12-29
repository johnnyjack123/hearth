# Funktionen

[English](features.md) · [Zurück zur README](../README.de.md)

## Chat (Server und Web-App)

- Eigene Keys: Anthropic, OpenAI, Google Gemini, Mistral, OpenRouter, Ollama und jeder OpenAI-kompatible Endpunkt wie DeepSeek. Die Keys liegen verschlüsselt auf dem Server und dienen nur den Anfragen ihres Besitzers.
- Recherche-Modus mit Websuche (SearXNG, Brave oder Tavily). Von langen Seiten liest das Modell nur die passenden Abschnitte und nennt seine Quellen je Absatz. Admins können die Sucheinstellungen vor dem Speichern testen.
- Seiten von Hosts, die der Nutzer nicht selbst genannt hat, lädt der Server erst nach Freigabe, außer der Nutzer schaltet freien Webzugriff ein. Text, der nach Prompt-Injection aussieht, wird mit genauer Fundstelle markiert; ein Hilfsmodell kann die Warnung bewerten.
- Bilder, PDF, Word, Excel und PowerPoint im Chat, mit Texterkennung für gescannte PDFs. Lange Dokumente werden durchsucht statt komplett mitgeschickt.
- Optionen je Chat: Denktiefe, Antwortlänge und Tonfall. Lange Chats werden automatisch eingedampft und zusammengefasst, damit der Kontext bezahlbar bleibt. Ob frühere Gedankengänge wieder ans Modell gehen, lässt sich abschalten, etwa um die Kosten zu vergleichen.
- Ein Gedächtnis unter Kontrolle des Nutzers, Tags als Ordner und Kosten je Antwort und je Modellaufruf.
- Skills: Anleitungen für Arten von Aufgaben (Obsidian-Notizen, Lernkarten, Mathe Schritt für Schritt, Mails, Commits …), die Modelle laden, wenn eine Anfrage passt, oder die der Nutzer mit `/` für eine Nachricht wählt. Mitgelieferte folgen neuen Fassungen, bis der Nutzer sie ändert; Admins können Skills für alle anlegen.
- Lernkarten als Artefakte: Das Modell legt einen Stapel an, der Nutzer lernt ihn in der App und exportiert ihn nach Anki, Obsidian (Spaced Repetition) oder Markdown.
- OpenRouter-Routing zum günstigsten Anbieter oder zu einem fest gewählten Anbieter je Modell, mit dessen Firmensitz.
- Konten mit Admin-Rolle, ab Werk geschlossene Registrierung, Zwei-Faktor-Anmeldung und ein Kostendeckel pro Tag, der auch zählt, was Agents ausgeben.
- Als App auf Handy und Desktop installierbar (PWA), wenn der Server per HTTPS erreichbar ist. Die Seite hält Abstand zu Notch und Gestenleiste, und die Bildschirmtastatur verdeckt das Eingabefeld nicht. Auf dem Handy bietet die Büroklammer Fotos, Kamera oder Dateien an.
- Ohne Verbindung zum Server öffnet sich die App trotzdem und zeigt die zuletzt geladenen Chats zum Lesen (über HTTPS). Was du in ein Eingabefeld tippst, bleibt je Chat erhalten, auch nach Neuladen und Chatwechsel.
- Ein Chat, der auf mehreren Geräten offen ist, bleibt gleich: Was auf dem Handy geschrieben wird, erscheint auf dem Laptop, samt Antwort, während sie entsteht. Nach einem Update des Servers bieten offene Seiten an, neu zu laden.
- Suche in Titeln, Tags und im Text der Nachrichten. Stellen einer Antwort zitieren, eigene Nachrichten kopieren.
- Ausgewählte Chats als eine Datei exportieren, mit ihren Dateien, Tags und Lernkarten, und auf einem anderen Hearth-Server importieren (zum Sichern oder Umziehen). API-Keys bleiben auf dem Server.

## Agents in der Sandbox

- Der Coding-Agent [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) läuft in einem gehärteten Container: in einer Linux-VM unter Windows (Hyper-V und Podman) und macOS (eine Podman-Machine), unter Linux im rootless Podman des Rechners. Die VM sieht keine Dateien des Rechners.
- Jeder Netzzugriff der Sandbox geht über ein Gateway mit Regeln je Projekt, bis hinunter zu einzelnen Ports. Unbekannte Hosts brauchen eine Freigabe im Chat oder im Terminal.
- API-Keys kommen nie in die Sandbox. Das Gateway reicht Modellanfragen an den Server weiter, der den Key einsetzt.
- Der Agent arbeitet auf einer Kopie des ausgecheckten Branches. Seine Commits kommen erst nach einer Prüfung zurück: feste Regeln, ein Abgleich neuer Abhängigkeiten mit der OSV-Datenbank und auf Wunsch eine KI-Bewertung. Übernahmen, die ein Web-Chat anstößt, brauchen eine Freigabe am Rechner, außer das Projekt erlaubt sie dort.
- Arbeit, die der Agent nicht zurückgegeben hat, wird gesichert, bevor die Daten eines Projekts gelöscht werden; `hearth restore` holt sie durch dieselbe Prüfung zurück.
- Werkzeuge wie C/C++, Rust, Go, Java, Deno und Bun lassen sich je Projekt einschalten, ebenso eigene Programme.
- Ein Tray-Symbol (Windows) zeigt den Zustand der VM und weist auf alles hin, was auf eine Freigabe wartet. Im Leerlauf stoppt die VM von selbst.

## Direktmodus (Windows, Linux, macOS)

- Ohne VM: Das Chat-Modell arbeitet als Agent direkt im Projektordner, hearth führt seine Werkzeuge auf dem Rechner aus. Lesen und Schreiben im Ordner gehen ohne Rückfrage; jeder Befehl und jeder Zugriff außerhalb des Ordners oder auf Dateien, die später Code ausführen (Git-Hooks, Editor-Einstellungen, Paket-Manifeste), wartet auf deine Freigabe am Rechner, und Jev bewertet jeden Befehl vorher. Geheimnisse, Systemordner und Startdateien bleiben ganz gesperrt. Siehe [`security/concept.md`](security/concept.md).
- Eine Desktop-App (nativ, ohne Browser-Engine) zeigt Freigaben, Projekte mit ihrem Modus, Kopplung und Protokolle.

## Unter der Haube

- Jedes Programm von Hearth (Server, Dokument-Umwandler, Desktop-App, CLI, Tray, VM-Dienst, Einrichtungsprogramm) kommt an Dateien nur über [fsguard](https://github.com/johnnyjack123/fsguard), einen Datei-Guard, der alles außerhalb der Ordner ablehnt, die das Programm angemeldet hat.
- Vor jedem Minor-Release prüft ein frischer Agent die Änderungen auf Sicherheitsprobleme; die Berichte stehen in [`security/`](security/AUDITS.md).

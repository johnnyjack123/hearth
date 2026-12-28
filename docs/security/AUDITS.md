# Sicherheitsprüfungen

Jede Prüfung durch einen frischen Agenten steht hier. Die letzte Zeile ist die **Basis** der nächsten Diff-Prüfung. Ablauf: `CLAUDE.md`, „Sicherheitsprüfungen bei Versionssprüngen“. Auftrag: [`audit-brief.md`](audit-brief.md).

| Datum | Stand | Art | Bericht | Ergebnis | Behoben in |
|---|---|---|---|---|---|
| 3.11.2026 | `d0db4f2` (vor v0.1.16) | vollständig, nur lesend | [`review-2026-11-03.md`](review-2026-11-03.md) | 3 hoch, 8 mittel, ~20 niedrig | v0.1.17 (hoch und mittel) |
| 10.11.2026 | `b406ad3` (v0.1.21) | Client gegen einen feindlichen Server, nur lesend | [`review-2026-11-10-client.md`](review-2026-11-10-client.md) | 1 hoch, 3 mittel, 6 niedrig | v0.2.2, v0.3.0 (zwei niedrige teilweise) |
| 1.12.2026 | `b8ef9c5` (v0.4.0 und Unveröffentlichtes) | vollständig, mit Nachweisen | [`review-2026-12-01.md`](review-2026-12-01.md) | 13 hoch, 22 mittel, 21 niedrig, 8 Hinweise | v0.4.2 (hoch und mittel bis auf Teile von 29; Rest im Bericht) |
| 3.12.2026 | `a885592` | Diff seit `665f0dd`: Gegenprüfung der Behebungen | [`review-2026-12-03-fixes.md`](review-2026-12-03-fixes.md) | 2 hoch, 9 mittel, 7 niedrig, 6 Hinweise; die Behebungen der hohen Funde vom 1.12. hielten bis auf Reste | v0.4.2 (hoch und mittel bis auf Fund 10: OSC-Filter unter Linux und macOS, geplant für 0.5.0) |
| 28.12.2026 | `90ee38c` (vor v0.5.0) | Diff seit `v0.4.2` | `.security/review-2026-12-28.md` (bis zum Release nicht versioniert) | 1 hoch, 6 mittel, 7 niedrig, 8 Hinweise | v0.5.0 (alle Funde; Hinweise 15, 20, 22 offen) |
| 28.12.2026 | `100b955` | Diff seit `0e5ebd5`: Gegenprüfung der Behebungen | `.security/review-2026-12-28-fixes.md` (bis zum Release nicht versioniert) | 1 mittel, 2 niedrig, 4 Hinweise; die Behebung des hohen Funds hielt | v0.5.0 (alle) |

Basis der nächsten Diff-Prüfung: `v0.5.0`.

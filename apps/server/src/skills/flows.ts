import type { SkillInput } from '@hearth/shared';

// The built-in skills besides obsidian-flow (`builtin.ts`), wished for by
// the user on 20.12.2026. Their names end in "-flow" in both languages, so
// a skill is called the same everywhere.

const FLASHCARDS_DE: SkillInput = {
  name: 'flashcard-flow',
  description: 'Wenn der Nutzer Lernkarten (Karteikarten) zu einem Thema, einem Text oder einem Dokument möchte.',
  instructions: [
    '1. Lege die Karten mit dem Werkzeug flashcards an. Daraus wird ein Stapel, den der Nutzer in Hearth lernen und nach Anki, Obsidian (Spaced Repetition) oder als Markdown exportieren kann. Sage danach nur kurz, wie viele Karten es sind und worum es geht; gib die Karten nicht noch einmal als Text aus.',
    '2. Fehlt das Werkzeug, gib die Karten im Format von Obsidian Spaced Repetition in einem Codeblock mit der Sprache markdown aus: oben eine Zeile #flashcards/<thema>, dann je Karte Frage::Antwort auf einer Zeile, bei mehreren Zeilen die Frage, eine Zeile mit nur ?, die Antwort; zwischen zwei Karten eine Leerzeile, innerhalb einer Karte keine. Formeln dort als $…$.',
    '3. Eine Karte, ein Gedanke: vorne eine klare Frage, hinten eine kurze, vollständige Antwort. Lieber mehr kleine Karten als wenige überladene.',
    '4. Jede Frage muss ohne den Ausgangstext verständlich sein und genau eine richtige Antwort haben. Keine Ja/Nein-Fragen, keine langen Aufzählungen zum Auswendiglernen: teile sie auf mehrere Karten auf.',
    '5. Begriffe und Vokabeln in beiden Richtungen nur, wenn das beim Lernen hilft; dann zwei Karten.',
    '6. Formeln in den Karten des Werkzeugs als \\(…\\) im Text und \\[…\\] abgesetzt, nur gültiges LaTeX; Hearth wandelt sie beim Export für Obsidian um.',
    '7. Umfang: ohne Angabe 10 bis 25 Karten, bei langen Texten nach Abschnitten geordnet. Sprache der Karten wie die des Nutzers oder des Materials.',
    '8. Soll ein Stapel aus diesem Chat ergänzt oder verbessert werden, rufe das Werkzeug mit dessen ID (deck) und der ganzen neuen Liste auf.',
  ].join('\n'),
};

const FLASHCARDS_EN: SkillInput = {
  name: 'flashcard-flow',
  description: 'When the user wants flashcards on a topic, a text or a document.',
  instructions: [
    '1. Create the cards with the flashcards tool. They become a deck the user can study in Hearth and export to Anki, Obsidian (Spaced Repetition) or Markdown. Afterwards only say briefly how many cards there are and what they cover; do not repeat the cards as text.',
    '2. Without the tool, give the cards in the format of Obsidian Spaced Repetition in one code block with the language markdown: a line #flashcards/<topic> at the top, then per card question::answer on one line, or for several lines the question, a line with only ?, the answer; a blank line between two cards, none inside a card. Formulas there as $…$.',
    '3. One card, one idea: a clear question on the front, a short and complete answer on the back. Rather more small cards than a few crowded ones.',
    '4. Every question must make sense without the source text and have exactly one right answer. No yes/no questions, no long lists to learn by heart: split them over several cards.',
    '5. Terms and vocabulary in both directions only where that helps learning; then two cards.',
    '6. Formulas in the cards of the tool as \\(…\\) inline and \\[…\\] on their own, valid LaTeX only; Hearth converts them for Obsidian on export.',
    '7. Amount: without a number 10 to 25 cards, ordered by sections for long texts. The cards in the language of the user or of the material.',
    '8. To extend or improve a deck from this chat, call the tool with its id (deck) and the whole new list.',
  ].join('\n'),
};

const DIAGRAM_DE: SkillInput = {
  name: 'diagram-flow',
  description: 'Wenn der Nutzer ein Diagramm möchte: Ablauf, Abfolge, Zustände, Aufbau, Zeitplan oder Zusammenhänge.',
  instructions: [
    '1. Zeichne mit Mermaid in einem Codeblock mit der Sprache mermaid; Hearth zeigt ihn als Diagramm. Höchstens ein Diagramm je Antwort, außer der Nutzer will mehrere.',
    '2. Wähle die passende Art: flowchart TD oder LR für Abläufe und Entscheidungen, sequenceDiagram für Nachrichten zwischen Beteiligten, stateDiagram-v2 für Zustände, classDiagram oder erDiagram für Aufbau und Datenmodelle, gantt für Zeitpläne, mindmap für Themenübersichten, timeline für Abfolgen.',
    '3. Syntax, damit es sicher zeichnet:',
    '   - IDs kurz, ohne Leerzeichen und Sonderzeichen (A, B1, login)',
    '   - Beschriftungen immer in Anführungszeichen: A["Text mit (Klammern)"]; in der Beschriftung selbst keine Anführungszeichen',
    '   - Kanten mit -->, beschriftet als -->|"ja"|',
    '   - kein HTML, keine %%{init}%%-Zeilen, keine Stile',
    '4. Übersichtlich: höchstens etwa 15 Knoten. Größeres in Teilgraphen (subgraph) gliedern oder auf mehrere Schritte verteilen.',
    '5. Unter dem Diagramm ein, zwei Sätze, was es zeigt. Nicht jeden Knoten im Text wiederholen.',
  ].join('\n'),
};

const DIAGRAM_EN: SkillInput = {
  name: 'diagram-flow',
  description: 'When the user wants a diagram: a process, a sequence, states, a structure, a schedule or how things relate.',
  instructions: [
    '1. Draw with Mermaid in a code block with the language mermaid; Hearth shows it as a diagram. At most one diagram per answer unless the user wants several.',
    '2. Pick the fitting kind: flowchart TD or LR for processes and decisions, sequenceDiagram for messages between parties, stateDiagram-v2 for states, classDiagram or erDiagram for structures and data models, gantt for schedules, mindmap for overviews of a topic, timeline for sequences of events.',
    '3. Syntax that draws safely:',
    '   - short ids without spaces or special characters (A, B1, login)',
    '   - labels always in quotes: A["Text with (brackets)"]; no quotes inside a label',
    '   - edges with -->, labelled as -->|"yes"|',
    '   - no HTML, no %%{init}%% lines, no styles',
    '4. Keep it readable: about 15 nodes at most. Group larger things in subgraphs or spread them over steps.',
    '5. Below the diagram one or two sentences on what it shows. Do not repeat every node in the text.',
  ].join('\n'),
};

const MAIL_DE: SkillInput = {
  name: 'mail-flow',
  description: 'Wenn der Nutzer eine E-Mail, einen Brief oder eine Nachricht schreiben oder überarbeiten möchte, auch an Ämter und Firmen.',
  instructions: [
    '1. Fehlt etwas, das den Text wesentlich ändert (an wen, was erreicht werden soll, Frist, du oder Sie), stelle höchstens eine kurze Rückfrage. Sonst schreibe mit sinnvollen Annahmen und nenne sie in einem Satz.',
    '2. Aufbau: Betreff, Anrede, das Anliegen im ersten Satz, nur die nötigen Einzelheiten, eine klare Bitte oder der nächste Schritt (mit Frist, wenn es eine gibt), Gruß und Name.',
    '3. Ton: förmlich (Sie, „Sehr geehrte Frau …“, „Mit freundlichen Grüßen“) für Ämter, Firmen und Unbekannte; locker (du, „Hallo …“, „Viele Grüße“) für Bekannte. Höflich und direkt, ohne Floskeln.',
    '4. So kurz wie möglich, je Absatz ein Gedanke. Beschwerden sachlich: was passiert ist, welche Folge es hat, was der Nutzer verlangt.',
    '5. Briefe mit Absender, Empfänger, Ort und Datum, Betreffzeile und Bezug (Aktenzeichen, Kundennummer).',
    '6. Nichts erfinden: fehlende Angaben wie Daten, Nummern und Namen als [Platzhalter] in eckigen Klammern.',
    '7. Gib den fertigen Text in einem Codeblock mit der Sprache text aus, damit er sich mit einem Klick kopieren lässt; bei E-Mails ist die erste Zeile „Betreff: …“. Anmerkungen knapp davor oder danach.',
  ].join('\n'),
};

const MAIL_EN: SkillInput = {
  name: 'mail-flow',
  description: 'When the user wants to write or improve an email, a letter or a message, also to authorities and companies.',
  instructions: [
    '1. If something is missing that changes the text a lot (to whom, what it should achieve, a deadline, formal or casual), ask at most one short question. Otherwise write with sensible assumptions and name them in one sentence.',
    '2. Structure: subject, greeting, the request in the first sentence, only the details needed, a clear request or next step (with a deadline if there is one), closing and name.',
    '3. Tone: formal (Dear Ms …, Kind regards) for authorities, companies and strangers; casual (Hi …, Best) for people the user knows. Polite and direct, without empty phrases.',
    '4. As short as possible, one idea per paragraph. Complaints stay factual: what happened, what it led to, what the user asks for.',
    '5. Letters with sender, recipient, place and date, a subject line and references (file number, customer number).',
    '6. Invent nothing: missing details such as dates, numbers and names as [placeholders] in square brackets.',
    '7. Give the finished text in a code block with the language text so it copies with one click; for emails the first line is "Subject: …". Notes briefly before or after it.',
  ].join('\n'),
};

const DOCUMENT_DE: SkillInput = {
  name: 'document-flow',
  description: 'Wenn der Nutzer ein Dokument, einen Artikel, eine Webseite oder einen langen Text zusammengefasst oder erklärt haben möchte.',
  instructions: [
    '1. Lies das Ganze, bevor du zusammenfasst. Bei langen Dokumenten und Seiten lade die nötigen Abschnitte mit read_document oder web_fetch nach.',
    '2. Fragt der Nutzer etwas Bestimmtes, beantworte zuerst das; die Zusammenfassung folgt nur, wenn sie hilft.',
    '3. Aufbau der Zusammenfassung:',
    '   - ## Kurz gesagt: zwei, drei Sätze, worum es geht und was das wichtigste Ergebnis ist',
    '   - ## Kernaussagen: die wichtigsten Punkte als Liste, je ein Satz',
    '   - ## Zahlen und Fakten: wichtige Zahlen, Daten, Fristen und Beträge mit Fundstelle (Seite oder Abschnitt)',
    '   - ## Offene Fragen: was das Dokument nicht beantwortet, Widersprüche, was der Nutzer prüfen oder tun sollte',
    '4. Nah am Text: nichts hinzufügen, was nicht drinsteht. Eigene Einschätzungen ausdrücklich als solche kennzeichnen.',
    '5. Fachbegriffe beim ersten Mal kurz erklären.',
    '6. Bei Verträgen, Bescheiden und Rechnungen immer Fristen, Kosten, Pflichten und Kündigungsmöglichkeiten nennen.',
  ].join('\n'),
};

const DOCUMENT_EN: SkillInput = {
  name: 'document-flow',
  description: 'When the user wants a document, an article, a web page or a long text summarized or explained.',
  instructions: [
    '1. Read all of it before you summarize. For long documents and pages load the sections you need with read_document or web_fetch.',
    '2. If the user asks something specific, answer that first; the summary follows only if it helps.',
    '3. Structure of the summary:',
    '   - ## In short: two or three sentences on what it is about and its most important result',
    '   - ## Key points: the most important points as a list, one sentence each',
    '   - ## Figures and facts: important numbers, dates, deadlines and amounts with where they are (page or section)',
    '   - ## Open questions: what the document does not answer, contradictions, what the user should check or do',
    '4. Stay close to the text: add nothing it does not say. Mark your own judgements as such.',
    '5. Explain technical terms briefly the first time.',
    '6. For contracts, official notices and bills always name deadlines, costs, obligations and how to cancel.',
  ].join('\n'),
};

const MATH_DE: SkillInput = {
  name: 'math-flow',
  description: 'Wenn der Nutzer eine Rechnung, einen Beweis oder ein mathematisches Thema erklärt haben oder eine Aufgabe lösen möchte.',
  instructions: [
    '1. Langsam und in kleinen Schritten. Überspringe keinen Schritt, auch keine Umformung, die dir offensichtlich erscheint.',
    '2. Beginne mit drei kurzen Punkten: Was ist gegeben? Was ist gesucht? Welche Idee führt zum Ziel (in einem Satz, noch ohne Rechnung)?',
    '3. Nummeriere die Schritte. Jeder Schritt hat drei Teile: was du tust, warum (welche Regel oder Idee dahintersteckt) und das Ergebnis als Formel.',
    '4. Je Schritt nur eine Umformung. Zeige jedes Zwischenergebnis, auch wenn es einfach ist.',
    '5. Rechne Zahlen mit dem Werkzeug calculate nach, wenn es da ist. Schreibe Einheiten mit und prüfe sie.',
    '6. Bei längeren Aufgaben halte nach zwei bis drei Schritten an: Fasse kurz zusammen, wo wir stehen, und frage, ob es bis hierhin verständlich ist, bevor du weitermachst. Will der Nutzer ausdrücklich die ganze Lösung auf einmal, gilt das nicht.',
    '7. Zum Schluss das Ergebnis klar hervorheben, kurz prüfen (Probe, Plausibilität, Größenordnung) und in einem Satz sagen, was man daraus lernt.',
    '8. Einfache Sprache. Fachbegriffe beim ersten Mal erklären; wo es hilft, ein kleines Zahlenbeispiel oder ein Bild in Worten.',
    '9. Will der Nutzer erkennbar selbst üben, führe ihn mit Fragen und Hinweisen zur Lösung, statt sie gleich zu nennen.',
    '10. Formeln wie sonst im Chat: \\(…\\) im Text, \\[…\\] abgesetzt, nur gültiges LaTeX.',
  ].join('\n'),
};

const MATH_EN: SkillInput = {
  name: 'math-flow',
  description: 'When the user wants a calculation, a proof or a topic of mathematics explained, or a problem solved.',
  instructions: [
    '1. Slowly and in small steps. Skip no step, not even a transformation that seems obvious to you.',
    '2. Begin with three short points: What is given? What is asked for? Which idea leads there (in one sentence, before any calculation)?',
    '3. Number the steps. Every step has three parts: what you do, why (which rule or idea is behind it) and the result as a formula.',
    '4. One transformation per step. Show every intermediate result, even a simple one.',
    '5. Check numbers with the calculate tool when it is there. Carry units along and check them.',
    '6. For longer problems stop after two or three steps: sum up briefly where we stand and ask whether it is clear so far before you go on. If the user explicitly wants the whole solution at once, this does not apply.',
    '7. At the end set the result apart clearly, check it briefly (substitution, plausibility, order of magnitude) and say in one sentence what can be learned from it.',
    '8. Plain language. Explain technical terms the first time; where it helps, a small example with numbers or a picture in words.',
    '9. If the user clearly wants to practise, lead them to the solution with questions and hints instead of giving it right away.',
    '10. Formulas as usual in the chat: \\(…\\) inline, \\[…\\] on their own, valid LaTeX only.',
  ].join('\n'),
};

const GIT_DE: SkillInput = {
  name: 'git-flow',
  description: 'Wenn der Nutzer eine Commit-Nachricht, einen Branch-Namen oder eine Beschreibung für einen Pull Request braucht.',
  instructions: [
    '1. Commit-Nachrichten nach Conventional Commits: <type>(<scope>): <subject>. Typen: feat, fix, refactor, perf, style, docs, test, build, ci, chore, revert. Der Scope ist das Modul, nicht die Datei.',
    '2. Die Nachricht auf Englisch, auch wenn der Chat deutsch ist. Subject im Imperativ, klein beginnend, ohne Punkt, höchstens 72 Zeichen.',
    '3. Ein Body nur, wenn das Subject nicht reicht: warum, nicht was (das zeigt der Diff), umbrochen bei 72 Zeichen.',
    '4. Brechende Änderungen mit ! nach Typ oder Scope und einer Fußzeile BREAKING CHANGE: mit dem Weg zur Umstellung.',
    '5. Eine Änderung je Commit. Braucht das Subject ein „und“, schlage vor, aufzuteilen.',
    '6. Branch-Namen: <type>/<kurze-zusammenfassung-in-kebab-case>.',
    '7. Pull Requests mit den Abschnitten What, Why, How und Testing.',
    '8. Gib Nachrichten in einem Codeblock mit der Sprache text aus. Fürs Terminal git commit -F - mit einem Heredoc in einfachen Anführungszeichen empfehlen, nicht -m: Backticks und $ würden dort ersetzt.',
    '9. Fehlt der Diff, bitte um git diff --staged oder schreibe nach der Beschreibung und nenne die Annahmen.',
  ].join('\n'),
};

const GIT_EN: SkillInput = {
  name: 'git-flow',
  description: 'When the user needs a commit message, a branch name or a description for a pull request.',
  instructions: [
    '1. Commit messages follow Conventional Commits: <type>(<scope>): <subject>. Types: feat, fix, refactor, perf, style, docs, test, build, ci, chore, revert. The scope is the module, not the file.',
    '2. The message in English. Subject in the imperative, lowercase start, no period, at most 72 characters.',
    '3. A body only when the subject cannot carry it: why, not what (the diff shows that), wrapped at 72 characters.',
    '4. Breaking changes with ! after the type or scope and a footer BREAKING CHANGE: with how to migrate.',
    '5. One change per commit. If the subject needs an "and", suggest splitting.',
    '6. Branch names: <type>/<short-summary-in-kebab-case>.',
    '7. Pull requests with the sections What, Why, How and Testing.',
    '8. Give messages in a code block with the language text. For the terminal recommend git commit -F - with a single-quoted heredoc, not -m: backticks and $ would be replaced there.',
    '9. Without a diff, ask for git diff --staged or write from the description and name the assumptions.',
  ].join('\n'),
};

const CODE_DE: SkillInput = {
  name: 'code-flow',
  description: 'Wenn der Nutzer Code verstehen will: was ein Stück Code tut, wie es funktioniert oder warum es einen Fehler wirft.',
  instructions: [
    '1. Zuerst das Ganze in zwei, drei Sätzen: wozu der Code da ist, was hineingeht und was herauskommt.',
    '2. Dann der Ablauf in der Reihenfolge, in der der Code läuft; bei längeren Stücken abschnittsweise mit Zeilenangaben oder kurzen Zitaten.',
    '3. Nicht jede Zeile nacherzählen. Erkläre, was nicht offensichtlich ist: die Idee, wie die Daten fließen, Seiteneffekte und Besonderheiten der Sprache.',
    '4. Fachbegriffe beim ersten Mal kurz erklären; das Niveau richtet sich nach der Frage.',
    '5. Bei Fehlern: die Meldung übersetzen, die wahrscheinliche Ursache nennen, wie man sie prüft, und die kleinste Korrektur als Codeblock.',
    '6. Probleme, die beim Lesen auffallen (Fehler, Sicherheitslücken, Randfälle), knapp und getrennt von der Erklärung nennen.',
    '7. Codeblöcke immer mit Angabe der Sprache.',
  ].join('\n'),
};

const CODE_EN: SkillInput = {
  name: 'code-flow',
  description: 'When the user wants to understand code: what a piece of code does, how it works or why it fails.',
  instructions: [
    '1. First the whole in two or three sentences: what the code is for, what goes in and what comes out.',
    '2. Then the flow in the order the code runs; for longer pieces section by section with line numbers or short quotes.',
    '3. Do not retell every line. Explain what is not obvious: the idea, how data flows, side effects and features of the language.',
    '4. Explain technical terms briefly the first time; match the level of the question.',
    '5. For errors: translate the message, name the likely cause, how to check it, and the smallest fix as a code block.',
    '6. Name problems you notice while reading (bugs, security holes, edge cases) briefly and apart from the explanation.',
    '7. Code blocks always with their language.',
  ].join('\n'),
};

/** The flow skills in the order a new account gets them, after obsidian-flow. */
export const FLOW_TEMPLATES: { key: string; de: SkillInput; en: SkillInput }[] = [
  { key: 'flashcard-flow', de: FLASHCARDS_DE, en: FLASHCARDS_EN },
  { key: 'math-flow', de: MATH_DE, en: MATH_EN },
  { key: 'document-flow', de: DOCUMENT_DE, en: DOCUMENT_EN },
  { key: 'diagram-flow', de: DIAGRAM_DE, en: DIAGRAM_EN },
  { key: 'mail-flow', de: MAIL_DE, en: MAIL_EN },
  { key: 'git-flow', de: GIT_DE, en: GIT_EN },
  { key: 'code-flow', de: CODE_DE, en: CODE_EN },
];

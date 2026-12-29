# Features

[Deutsch](features.de.md) · [Back to the README](../README.md)

## Chat (server and web app)

- Bring your own keys: Anthropic, OpenAI, Google Gemini, Mistral, OpenRouter, Ollama and any OpenAI-compatible endpoint such as DeepSeek. Keys are stored encrypted and are only used for their owner's requests.
- Research mode with web search (SearXNG, Brave or Tavily). The model reads only the relevant sections of long pages and cites its sources per paragraph. Admins can test the search settings before saving them.
- Web pages from hosts the user did not mention load only after approval, unless the user switches on free web access. Text that looks like a prompt injection is flagged with the exact location, and a helper model can rate the warning.
- Images, PDF, Word, Excel and PowerPoint files in chats, with text recognition for scanned PDFs. Long documents are searched instead of sent in full.
- Per-chat options: thinking effort, answer length and tone. Long chats are condensed and summarized automatically to keep the context affordable. Whether earlier thinking goes back to the model can be switched off, to compare costs.
- A memory the user controls, tags that group chats into folders, and costs per reply and per model call.
- Skills: instructions for kinds of tasks (Obsidian notes, flashcards, step-by-step maths, mails, commits …) that models load when a request fits, or that the user picks for one message with `/`. Built-in ones follow new versions until the user edits them; admins can add skills for everyone.
- Flashcards as artifacts: the model saves a deck, the user studies it in the app and exports it to Anki, Obsidian (Spaced Repetition) or Markdown.
- OpenRouter routing to the cheapest host, or to a fixed host chosen per model, with its country of operation shown.
- Accounts with admin roles, closed registration by default, two-factor sign-in and a daily cost limit that also covers what agents spend.
- Installable as an app on phones and desktops (PWA) when the server is reached over HTTPS. The layout keeps clear of notches and gesture bars, and the on-screen keyboard does not cover the message box. On a phone, the paperclip offers photos, the camera or files.
- Without a connection to the server the app still opens and shows the chats loaded last, read-only (over HTTPS). What you type into a message box stays per chat, through reloads and chat switches.
- A chat open on several devices stays in step: a message written on the phone appears on the laptop, with its reply as it is written. After a server update, open pages offer to reload.
- Search across chat titles, tags and the text of the messages. Quote a passage of an answer, copy your own messages.
- Export chosen chats to one file, with their files, tags and flashcards, and import them on another Hearth server (for backups or moving). API keys stay on the server.

## Agents in a sandbox

- The [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) coding agent runs in a hardened container: inside a Linux VM on Windows (Hyper-V and Podman) and macOS (a Podman machine), in the computer's rootless Podman on Linux. The VM has no access to the host's files.
- All network traffic of the sandbox goes through a gateway with per-project rules, down to single ports. Unknown hosts need approval in the chat or terminal.
- API keys never enter the sandbox. The gateway forwards model requests to the server, which adds the key.
- The agent works on a copy of the checked-out branch. Its commits come back only after a review with fixed rules, a check of new dependencies against the OSV database and an optional AI assessment. Merges a web chat asks for need approval on the PC unless the project allows them there.
- Work the agent did not hand back is saved before a project's data is deleted; `hearth restore` brings it back through the same review.
- Toolchains such as C/C++, Rust, Go, Java, Deno and Bun can be switched on per project, as can your own programs.
- A tray icon (Windows) shows the state of the VM and points to anything waiting for approval. The VM stops on its own when idle.

## Direct mode (Windows, Linux, macOS)

- Without a VM: the chat model works as the agent right in the project folder, and hearth runs its tools on the computer. Reading and writing in the folder need no approval; every command, and every access outside the folder or to files that run code later (git hooks, editor settings, package manifests), waits for your approval on the computer, and Jev rates every command first. Secrets, system folders and startup files stay closed altogether. See [`security/concept.md`](security/concept.md).
- A desktop app (native, no browser engine) shows the approvals, the projects and their mode, the pairing and the logs.

## Under the hood

- Every program of Hearth (server, document converter, desktop app, CLI, tray, VM service, setup) reaches files only through [fsguard](https://github.com/johnnyjack123/fsguard), a file guard that denies everything outside the folders the program registered.
- Before every minor release, a fresh agent reviews the changes for security problems; the reports are in [`security/`](security/AUDITS.md).

//! The file tools of the direct mode, run inside hearth without a shell:
//! read, write, edit, list, find and grep. Paths here are already checked
//! by the policy; the texts go to the model, so they are English.

use std::fmt::Write as _;
use std::io::{self, BufRead, BufReader, Read as _};
use std::path::{Path, PathBuf};

use fsguard::{Guard, Kind, Op, OpenMode, WriteOptions};

use super::ToolError;
use super::policy::Policy;

/// Lines `read` returns at most.
pub const READ_LINES: usize = 2_000;
/// Bytes `read` returns at most.
pub const READ_BYTES: usize = 50_000;
/// Characters of one line `read` and `grep` show.
const LINE_CHARS: usize = 2_000;
/// Bytes of one line `read` keeps before cutting it; a file that is one
/// line of gigabytes must not end up in memory.
const LINE_BYTES: usize = LINE_CHARS * 4;
/// Bytes of a file `read` looks through: lines further back are not
/// reached, so a log or dump of gigabytes is never loaded whole (review of
/// 1.12., finding 46).
pub const READ_SCAN_BYTES: u64 = 32_000_000;
/// Largest file `write` and `edit` produce.
pub const WRITE_BYTES: usize = 2_000_000;
/// Largest file `edit` and `grep` read.
const SCAN_BYTES: u64 = 4_000_000;
/// Entries `list` returns at most.
const LIST_ENTRIES: usize = 500;
/// Paths `find` returns at most.
const FIND_RESULTS: usize = 1_000;
/// Matching lines `grep` returns at most.
const GREP_MATCHES: usize = 200;
/// Files `grep` searches at most in one call.
pub const GREP_FILES: usize = 20_000;
/// Bytes `grep` reads at most in one call.
pub const GREP_BYTES: u64 = 64_000_000;

/// A number of bytes for the model.
fn amount(bytes: u64) -> String {
    if bytes >= 1_000_000 {
        format!("{} MB", bytes / 1_000_000)
    } else {
        format!("{bytes} bytes")
    }
}

/// Whether bytes look like a binary file: a NUL in the first 8 KB.
fn is_binary(bytes: &[u8]) -> bool {
    bytes.iter().take(8_192).any(|&byte| byte == 0)
}

/// A line as shown: at most [`LINE_CHARS`] characters, with a note when
/// something was cut here or already while reading (`cut`).
fn shorten_line(line: &str, cut: bool) -> String {
    if line.chars().count() <= LINE_CHARS {
        return if cut {
            format!("{line} [… line cut]")
        } else {
            line.to_owned()
        };
    }
    let kept: String = line.chars().take(LINE_CHARS).collect();
    format!("{kept} [… line cut]")
}

/// Reads the next line into `line` without its line end, keeping at most
/// `keep` bytes of it and skipping the rest. `None` at the end of the
/// input, else whether bytes were skipped.
fn next_line(
    reader: &mut impl BufRead,
    line: &mut Vec<u8>,
    keep: usize,
) -> io::Result<Option<bool>> {
    line.clear();
    let (mut cut, mut any) = (false, false);
    loop {
        let available = reader.fill_buf()?;
        if available.is_empty() {
            return Ok(any.then_some(cut));
        }
        any = true;
        let end = available.iter().position(|&byte| byte == b'\n');
        let chunk = &available[..end.unwrap_or(available.len())];
        let room = keep.saturating_sub(line.len());
        cut |= chunk.len() > room;
        line.extend_from_slice(&chunk[..chunk.len().min(room)]);
        let used = end.map_or(available.len(), |end| end + 1);
        reader.consume(used);
        if end.is_some() {
            if !cut && line.last() == Some(&b'\r') {
                line.pop();
            }
            return Ok(Some(cut));
        }
    }
}

/// The whole file if it has at most `max` bytes; `None` for a larger one.
/// Reads at most one byte more than allowed, even if the file grew after
/// its size was looked at.
fn read_capped(
    guard: &Guard,
    path: &Path,
    shown: &str,
    max: u64,
) -> Result<Option<Vec<u8>>, ToolError> {
    let file = guard
        .open(path, OpenMode::Read)
        .map_err(|error| ToolError::guard(shown, &error))?;
    let mut bytes = Vec::new();
    file.take(max + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| ToolError::io(shown, &error))?;
    Ok((bytes.len() as u64 <= max).then_some(bytes))
}

/// Reads a text file from line `offset` (1-based) on, at most `limit` lines.
///
/// # Errors
///
/// Missing file, folder, unreadable file.
pub fn read(
    guard: &Guard,
    path: &Path,
    shown: &str,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<String, ToolError> {
    read_within(guard, path, shown, offset, limit, READ_SCAN_BYTES)
}

/// [`read`], looking through at most `scan` bytes of the file.
pub(super) fn read_within(
    guard: &Guard,
    path: &Path,
    shown: &str,
    offset: Option<usize>,
    limit: Option<usize>,
    scan: u64,
) -> Result<String, ToolError> {
    let meta = guard
        .metadata(path)
        .map_err(|error| ToolError::guard(shown, &error))?;
    if meta.kind == Kind::Dir {
        return Err(ToolError::new(format!("{shown} is a folder; use list.")));
    }
    let file = guard
        .open(path, OpenMode::Read)
        .map_err(|error| ToolError::guard(shown, &error))?;
    // Read as a stream: only the lines shown are kept.
    let mut reader = BufReader::with_capacity(8_192, file.take(scan));
    let head = reader
        .fill_buf()
        .map_err(|error| ToolError::io(shown, &error))?;
    if is_binary(head) {
        return Ok(format!(
            "{shown} is a binary file ({} bytes); it is not shown.",
            meta.size
        ));
    }
    let start = offset.unwrap_or(1).max(1);
    let limit = limit.unwrap_or(READ_LINES).clamp(1, READ_LINES);
    let mut out = String::new();
    let mut line = Vec::new();
    let (mut total, mut last, mut full) = (0usize, start - 1, false);
    while let Some(cut) = next_line(&mut reader, &mut line, LINE_BYTES)
        .map_err(|error| ToolError::io(shown, &error))?
    {
        total += 1;
        // Past the part shown, lines are only counted.
        if total < start || full {
            continue;
        }
        let text = shorten_line(&String::from_utf8_lossy(&line), cut);
        if total >= start + limit || (!out.is_empty() && out.len() + text.len() > READ_BYTES) {
            full = true;
            continue;
        }
        out.push_str(&text);
        out.push('\n');
        last = total;
    }
    // The scan stopped at its limit: lines beyond were never reached.
    let capped = reader.get_ref().limit() == 0;
    let scanned = amount(scan);
    if total == 0 {
        return Ok(format!("{shown} is empty."));
    }
    if start > total {
        return Err(ToolError::new(if capped {
            format!(
                "hearth reads only the first {scanned} of {shown}, {total} lines; offset {start} is past them. Use grep or a shell command for the rest."
            )
        } else {
            format!("{shown} has only {total} lines; offset {start} is past the end.")
        }));
    }
    if capped && last == total {
        let _ = write!(
            out,
            "\n[Showing lines {start}-{last}. The file is larger than {scanned}, and hearth reads only that much of it; use grep or a shell command for the rest.]"
        );
    } else if capped {
        let _ = write!(
            out,
            "\n[Showing lines {start}-{last} of the first {total} (hearth reads the first {scanned} of a file). Use offset={} to continue.]",
            last + 1
        );
    } else if last < total {
        let _ = write!(
            out,
            "\n[Showing lines {start}-{last} of {total}. Use offset={} to continue.]",
            last + 1
        );
    }
    Ok(out)
}

/// Creates or replaces a file, with missing folders. Atomic: readers see
/// the old or the new content, and a hard link is replaced, not written
/// through.
///
/// # Errors
///
/// Too large, or the guard or the disk refuses.
pub fn write(guard: &Guard, path: &Path, shown: &str, content: &str) -> Result<String, ToolError> {
    if content.len() > WRITE_BYTES {
        return Err(ToolError::new(format!(
            "The content is larger than {WRITE_BYTES} bytes."
        )));
    }
    let existed = match guard.metadata(path) {
        Ok(meta) if meta.kind == Kind::Dir => {
            return Err(ToolError::new(format!("{shown} is a folder.")));
        }
        Ok(_) => true,
        Err(error) if error.code() == fsguard::Code::NotFound => false,
        Err(error) => return Err(ToolError::guard(shown, &error)),
    };
    let options = WriteOptions {
        create_parents: true,
        ..WriteOptions::default()
    };
    guard
        .write_with(path, content, options)
        .map_err(|error| ToolError::guard(shown, &error))?;
    let lines = content.lines().count();
    Ok(format!(
        "{} {shown} ({lines} lines, {} bytes).",
        if existed { "Replaced" } else { "Created" },
        content.len()
    ))
}

/// One replacement of [`edit`].
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Replacement {
    /// Text that must occur exactly once in the file.
    #[serde(rename = "oldText")]
    pub old_text: String,
    /// What replaces it.
    #[serde(rename = "newText")]
    pub new_text: String,
}

/// Replaces exact passages of a text file. Every `old_text` must occur
/// exactly once in the file as it was, and they must not overlap. A file
/// with CRLF line ends matches passages written with LF and keeps CRLF.
///
/// # Errors
///
/// A passage missing or ambiguous, overlaps, a binary or too large file.
pub fn edit(
    guard: &Guard,
    path: &Path,
    shown: &str,
    edits: &[Replacement],
) -> Result<String, ToolError> {
    if edits.is_empty() {
        return Err(ToolError::new("No edits given."));
    }
    let meta = guard
        .metadata(path)
        .map_err(|error| ToolError::guard(shown, &error))?;
    let too_large = || {
        ToolError::new(format!(
            "{shown} is too large to edit (more than {SCAN_BYTES} bytes)."
        ))
    };
    if meta.size > SCAN_BYTES {
        return Err(too_large());
    }
    let bytes = read_capped(guard, path, shown, SCAN_BYTES)?.ok_or_else(too_large)?;
    if is_binary(&bytes) {
        return Err(ToolError::new(format!("{shown} is a binary file.")));
    }
    let original = String::from_utf8(bytes)
        .map_err(|_| ToolError::new(format!("{shown} is not UTF-8 text.")))?;
    let (result, summary) = apply(&original, edits, shown)?;
    if result.len() > WRITE_BYTES {
        return Err(ToolError::new(format!(
            "The result would be larger than {WRITE_BYTES} bytes."
        )));
    }
    guard
        .write(path, &result)
        .map_err(|error| ToolError::guard(shown, &error))?;
    Ok(format!("Edited {shown}:\n{summary}"))
}

/// The text of a file after `edits`, and one line per replacement for the
/// model: the work of [`edit`] without the file, so the rules can judge
/// the result before it is written (`package.json`).
///
/// # Errors
///
/// No edits, a passage missing or ambiguous, overlaps.
pub fn apply(
    original: &str,
    edits: &[Replacement],
    shown: &str,
) -> Result<(String, String), ToolError> {
    if edits.is_empty() {
        return Err(ToolError::new("No edits given."));
    }
    let crlf = original.contains("\r\n");
    let text = if crlf {
        original.replace("\r\n", "\n")
    } else {
        original.to_owned()
    };

    let mut spans: Vec<(usize, usize, &str)> = Vec::new();
    for (index, edit) in edits.iter().enumerate() {
        let old = edit.old_text.replace("\r\n", "\n");
        if old.is_empty() {
            return Err(ToolError::new(format!(
                "Edit {}: oldText is empty.",
                index + 1
            )));
        }
        let mut found = text.match_indices(&old);
        let Some((at, _)) = found.next() else {
            return Err(ToolError::new(format!(
                "Edit {}: oldText was not found in {shown}. It must match the file exactly, including spaces and indentation; read the file again.",
                index + 1
            )));
        };
        if found.next().is_some() {
            return Err(ToolError::new(format!(
                "Edit {}: oldText occurs more than once in {shown}; add surrounding lines so it is unique.",
                index + 1
            )));
        }
        spans.push((at, at + old.len(), edit.new_text.as_str()));
    }
    spans.sort_by_key(|span| span.0);
    if spans.windows(2).any(|pair| pair[0].1 > pair[1].0) {
        return Err(ToolError::new("Two edits overlap; combine them into one."));
    }

    let mut result = String::with_capacity(text.len());
    let mut summary = String::new();
    let mut cursor = 0;
    for (start, end, new) in &spans {
        result.push_str(&text[cursor..*start]);
        let line = text[..*start].matches('\n').count() + 1;
        let new = new.replace("\r\n", "\n");
        let _ = writeln!(
            summary,
            "line {line}: -{} +{} lines",
            text[*start..*end].lines().count().max(1),
            new.lines().count()
        );
        result.push_str(&new);
        cursor = *end;
    }
    result.push_str(&text[cursor..]);
    let result = if crlf {
        result.replace('\n', "\r\n")
    } else {
        result
    };
    Ok((result, summary))
}

/// Lists a folder: folders with `/`, files with their size.
///
/// # Errors
///
/// Missing or unreadable folder.
pub fn list(guard: &Guard, path: &Path, shown: &str) -> Result<String, ToolError> {
    // Version control is left out: the guard never shows `.git`.
    let entries = guard
        .list_dir(path)
        .map_err(|error| ToolError::guard(shown, &error))?;
    let mut rows: Vec<(bool, String, String)> = Vec::new();
    for entry in entries {
        let name = entry.name.to_string_lossy().into_owned();
        match entry.kind {
            Kind::Dir => rows.push((true, name.to_lowercase(), format!("{name}/"))),
            Kind::Link => rows.push((false, name.to_lowercase(), format!("{name} (link)"))),
            _ => {
                let size = guard.metadata(&entry.path).map_or(0, |meta| meta.size);
                rows.push((false, name.to_lowercase(), format!("{name}  {size} B")));
            }
        }
    }
    if rows.is_empty() {
        return Ok(format!("{shown} is empty."));
    }
    rows.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    let total = rows.len();
    let mut out: String = rows
        .iter()
        .take(LIST_ENTRIES)
        .map(|row| format!("{}\n", row.2))
        .collect();
    if total > LIST_ENTRIES {
        let _ = write!(out, "[… {} more entries]", total - LIST_ENTRIES);
    }
    Ok(out)
}

/// Walks files below `dir` as git would see them: `.gitignore` and
/// `.git/info/exclude` apply (also without a repository), `.git` itself is
/// skipped, links are not followed.
///
/// The `ignore` crate lists the folders itself, so the guard is asked
/// first whether `dir` may be listed; files are then read through it. For
/// the same reason the walk does not enter folders the rules refuse to
/// read: a search through a folder the user allowed (`~`) passed through
/// hearth's own folders and listed or read what is in them (security
/// review 28.12., finding 3).
fn walk(
    guard: &Guard,
    policy: &Policy,
    dir: &Path,
) -> Result<impl Iterator<Item = ignore::DirEntry>, ToolError> {
    guard
        .check(Op::ListDir, dir, None)
        .map_err(|error| ToolError::guard(&dir.display().to_string(), &error))?;
    let policy = policy.clone();
    Ok(ignore::WalkBuilder::new(dir)
        .hidden(false)
        .git_global(false)
        .require_git(false)
        .follow_links(false)
        .filter_entry(move |entry| {
            let folder = entry.file_type().is_some_and(|kind| kind.is_dir()); // fsguard: allow(FileType of a walked entry, not a path query)
            entry.file_name() != ".git" && !(folder && policy.refuses_read(entry.path()))
        })
        .build()
        .flatten()
        .filter(|entry| entry.file_type().is_some_and(|kind| kind.is_file()))) // fsguard: allow(FileType of a walked entry, not a path query)
}

/// Where a search starts: its path relative to the project folder if
/// inside it. Walks do not follow links, so everything they find below a
/// folder in the project is in the project too.
fn base_of(policy: &Policy, dir: &Path) -> Option<String> {
    policy
        .resolve(&dir.to_string_lossy())
        .ok()
        .and_then(|resolved| resolved.relative)
}

/// How a found file is shown: relative to the project folder inside it,
/// else absolute.
fn shown_path(base: Option<&str>, dir: &Path, path: &Path) -> String {
    let relative = path
        .strip_prefix(dir)
        .unwrap_or(path)
        .to_string_lossy()
        .replace('\\', "/");
    match base {
        Some("") => relative,
        Some(base) if relative.is_empty() => base.to_owned(),
        Some(base) => format!("{base}/{relative}"),
        None => path.display().to_string(),
    }
}

/// Finds files whose path below `dir` matches a glob (`**/*.rs`,
/// `src/*.ts`); a pattern without `/` matches the file name anywhere.
///
/// # Errors
///
/// An invalid pattern.
pub fn find(
    guard: &Guard,
    policy: &Policy,
    dir: &Path,
    pattern: &str,
) -> Result<String, ToolError> {
    let pattern = pattern.trim();
    let full = if pattern.contains('/') {
        pattern.to_owned()
    } else {
        format!("**/{pattern}")
    };
    let matcher = globset::GlobBuilder::new(&full)
        .literal_separator(true)
        .case_insensitive(cfg!(any(windows, target_os = "macos")))
        .build()
        .map_err(|error| ToolError::new(format!("Invalid pattern: {error}")))?
        .compile_matcher();
    let base = base_of(policy, dir);
    let mut found = Vec::new();
    let mut more = 0usize;
    for entry in walk(guard, policy, dir)? {
        let Ok(relative) = entry.path().strip_prefix(dir) else {
            continue;
        };
        let relative = relative.to_string_lossy().replace('\\', "/");
        if matcher.is_match(&relative) {
            if found.len() < FIND_RESULTS {
                found.push(shown_path(base.as_deref(), dir, entry.path()));
            } else {
                more += 1;
            }
        }
    }
    if found.is_empty() {
        return Ok(format!("No files match {pattern}."));
    }
    found.sort();
    let mut out = found.join("\n");
    if more > 0 {
        let _ = write!(out, "\n[… {more} more; narrow the pattern]");
    }
    Ok(out)
}

/// Options of [`grep`].
#[derive(Debug, Clone, Default)]
pub struct GrepOptions {
    /// Only files whose name or path matches this glob.
    pub glob: Option<String>,
    /// Ignore case.
    pub ignore_case: bool,
    /// The pattern is plain text, not a regular expression.
    pub literal: bool,
}

/// Searches text files below `dir` (or one file) for a regular expression
/// and returns matching lines as `path:line: text`. Secrets in the project
/// are skipped; the regex engine has no backtracking, so no pattern can
/// hang it.
///
/// # Errors
///
/// An invalid pattern or glob.
pub fn grep(
    guard: &Guard,
    policy: &Policy,
    target: &Path,
    pattern: &str,
    options: &GrepOptions,
) -> Result<String, ToolError> {
    let budget = Budget {
        files: GREP_FILES,
        bytes: GREP_BYTES,
    };
    grep_within(guard, policy, target, pattern, options, budget)
}

/// How much one `grep` searches at most.
#[derive(Debug, Clone, Copy)]
pub(super) struct Budget {
    /// Files read.
    pub files: usize,
    /// Bytes read.
    pub bytes: u64,
}

/// [`grep`] within `budget`.
pub(super) fn grep_within(
    guard: &Guard,
    policy: &Policy,
    target: &Path,
    pattern: &str,
    options: &GrepOptions,
    budget: Budget,
) -> Result<String, ToolError> {
    let source = if options.literal {
        regex::escape(pattern)
    } else {
        pattern.to_owned()
    };
    let regex = regex::RegexBuilder::new(&source)
        .case_insensitive(options.ignore_case)
        .size_limit(1 << 22)
        .build()
        .map_err(|error| ToolError::new(format!("Invalid regular expression: {error}")))?;
    let filter = match &options.glob {
        Some(glob) => {
            let full = if glob.contains('/') {
                glob.clone()
            } else {
                format!("**/{glob}")
            };
            Some(
                globset::GlobBuilder::new(&full)
                    .literal_separator(true)
                    .build()
                    .map_err(|error| ToolError::new(format!("Invalid glob: {error}")))?
                    .compile_matcher(),
            )
        }
        None => None,
    };
    let single = guard
        .metadata(target)
        .map_err(|error| ToolError::guard(&target.display().to_string(), &error))?
        .kind
        == Kind::File;
    // Walked as a stream: a tree of millions of files is never listed in
    // memory, and the search ends after GREP_FILES files or GREP_BYTES.
    let (dir, files): (&Path, Box<dyn Iterator<Item = PathBuf> + '_>) = if single {
        (
            target.parent().unwrap_or(target),
            Box::new(std::iter::once(target.to_owned())),
        )
    } else {
        let files = walk(guard, policy, target)?
            .filter(move |entry| {
                let relative = entry.path().strip_prefix(target).unwrap_or(entry.path());
                let relative = relative.to_string_lossy().replace('\\', "/");
                filter
                    .as_ref()
                    .is_none_or(|filter| filter.is_match(&relative))
            })
            .map(ignore::DirEntry::into_path);
        (target, Box::new(files))
    };
    let base = base_of(policy, dir);
    let mut out = String::new();
    let (mut matches, mut skipped_secrets) = (0usize, 0usize);
    let (mut searched, mut read_bytes) = (0usize, 0u64);
    let (mut truncated, mut exhausted) = (false, false);
    'files: for file in files {
        if searched >= budget.files || read_bytes >= budget.bytes {
            exhausted = true;
            break;
        }
        let shown = shown_path(base.as_deref(), dir, &file);
        // Secrets stay out of searches everywhere (inside the project only
        // the part below it counts, as for a single file), and so does
        // whatever else the rules never let a tool read.
        if policy.refuses_read(&file) {
            skipped_secrets += 1;
            continue;
        }
        if guard
            .metadata(&file)
            .map_or(true, |meta| meta.size > SCAN_BYTES)
        {
            continue;
        }
        searched += 1;
        let Ok(Some(bytes)) = read_capped(guard, &file, &shown, SCAN_BYTES) else {
            continue;
        };
        read_bytes += bytes.len() as u64;
        if is_binary(&bytes) {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        for (number, line) in text.lines().enumerate() {
            if regex.is_match(line) {
                if matches >= GREP_MATCHES {
                    truncated = true;
                    break 'files;
                }
                let line: String = line.trim_end().chars().take(300).collect();
                let _ = writeln!(out, "{shown}:{}: {line}", number + 1);
                matches += 1;
            }
        }
    }
    if matches == 0 {
        out.push_str("No matches.");
    }
    if truncated {
        let _ = write!(
            out,
            "[Stopped after {GREP_MATCHES} matches; narrow the pattern or the path.]"
        );
    }
    if exhausted {
        let _ = write!(
            out,
            "\n[Stopped after {searched} files and {}; files beyond were not searched. Narrow the path or the glob.]",
            amount(read_bytes)
        );
    }
    if skipped_secrets > 0 {
        let _ = write!(
            out,
            "\n[{skipped_secrets} file(s) that look like secrets (.env, keys) were not searched; hearth never lets the model read secrets.]"
        );
    }
    Ok(out)
}

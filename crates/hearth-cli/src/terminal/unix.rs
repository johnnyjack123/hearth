//! The agent on a pseudo terminal of its own under Linux and macOS. hearth
//! sits between it and the user's terminal to keep escape sequences out
//! that reach beyond the screen (clipboard, links, file transfer; review of
//! 3.12., finding 10); before, podman had the terminal directly. The
//! gateway's questions still go to `hearth net watch` here.

use std::io::{self, Write};
use std::mem::MaybeUninit;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd, RawFd};
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use hearth_core::Provider as _;
use hearth_core::podman::PodmanProvider;
use hearth_core::provider::ExecSpec;

use super::filter::OutputFilter;

/// Why the pseudo terminal did not start; podman then gets the terminal.
pub struct NotStarted(pub String);

/// Output still read after the program ended: what it wrote last can
/// still be on its way.
const OUTPUT_GRACE: Duration = Duration::from_millis(300);

/// How often the loops look whether they should end.
const TICK_MS: i64 = 100;

/// Runs `spec` (with TTY) on a pseudo terminal and shows its output
/// filtered. Needs this process's stdin and stdout to be a terminal.
pub fn run(provider: &PodmanProvider, spec: &ExecSpec) -> Result<anyhow::Result<i32>, NotStarted> {
    let failed = |error: io::Error| NotStarted(error.to_string());
    let command = provider
        .exec_command(spec)
        .map_err(|e| NotStarted(e.to_string()))?;
    let size = window_size(libc::STDOUT_FILENO).map_err(failed)?;
    let raw = RawMode::enable(libc::STDIN_FILENO).map_err(failed)?;
    let (mut child, master) = start(command, size).map_err(failed)?;
    let done = AtomicBool::new(false);
    let fd = master.as_raw_fd();
    let status = thread::scope(|scope| {
        scope.spawn(|| forward_input(fd, &done));
        scope.spawn(|| follow_size(fd, size, &done));
        let status = pump(&mut child, fd, &mut io::stdout());
        done.store(true, Ordering::Relaxed);
        status
    });
    drop(raw);
    drop(master);
    Ok(status
        // A missing code means the process was killed; report it like a shell.
        .map(|status| status.code().unwrap_or(137))
        .map_err(anyhow::Error::from))
}

/// Opens a pseudo terminal of `size` and starts `command` on it, as the
/// leader of a session whose controlling terminal it is (so Ctrl+C and a
/// closed window reach it like in a terminal of its own).
fn start(mut command: Command, size: libc::winsize) -> io::Result<(Child, OwnedFd)> {
    let mut master: libc::c_int = -1;
    let mut slave: libc::c_int = -1;
    let mut size = size;
    // SAFETY: openpty writes two new descriptors; name and termios may be
    // null, the size is read only. A raw pointer, because Linux declares
    // it `*const` and macOS `*mut`.
    let opened = unsafe {
        libc::openpty(
            &mut master,
            &mut slave,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
            &raw mut size,
        )
    };
    if opened != 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: both descriptors are new and owned here alone.
    let (master, slave) = unsafe { (OwnedFd::from_raw_fd(master), OwnedFd::from_raw_fd(slave)) };
    for fd in [&master, &slave] {
        // The child gets the slave only as stdio, never another copy.
        // SAFETY: plain fcntl on a valid descriptor.
        if unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
            return Err(io::Error::last_os_error());
        }
    }
    command
        .stdin(Stdio::from(slave.try_clone()?))
        .stdout(Stdio::from(slave.try_clone()?))
        .stderr(Stdio::from(slave.try_clone()?));
    // SAFETY: only async-signal-safe calls between fork and exec.
    unsafe {
        command.pre_exec(|| {
            if libc::setsid() < 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY as _, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let child = command.spawn()?;
    // Only the child holds the slave now: its end ends the output.
    drop(slave);
    Ok((child, master))
}

/// Shows the output of `master` through the filter until `child` has
/// ended and its output is read.
fn pump(child: &mut Child, master: RawFd, out: &mut impl Write) -> io::Result<ExitStatus> {
    let mut filter = OutputFilter::default();
    let mut buffer = vec![0u8; 16 * 1024];
    let mut shown = Vec::with_capacity(buffer.len());
    let mut ended: Option<(ExitStatus, Instant)> = None;
    loop {
        if ended.is_none() {
            ended = child.try_wait()?.map(|status| (status, Instant::now()));
        }
        if let Some((status, at)) = ended
            && at.elapsed() > OUTPUT_GRACE
        {
            return Ok(status);
        }
        if !ready(master, Ready::Read, TICK_MS)? {
            continue;
        }
        // SAFETY: reads into a buffer of the given length.
        let n = unsafe { libc::read(master, buffer.as_mut_ptr().cast(), buffer.len()) };
        if n > 0 {
            shown.clear();
            filter.feed(&buffer[..n as usize], &mut shown);
            out.write_all(&shown)?;
            out.flush()?;
            continue;
        }
        let error = io::Error::last_os_error();
        if n < 0
            && matches!(
                error.kind(),
                io::ErrorKind::Interrupted | io::ErrorKind::WouldBlock
            )
        {
            continue;
        }
        // End of output: Linux says EIO once no one holds the slave, macOS
        // reads nothing.
        return match ended {
            Some((status, _)) => Ok(status),
            None => child.wait(),
        };
    }
}

/// Passes the user's keys on until `done`.
fn forward_input(master: RawFd, done: &AtomicBool) {
    let mut buffer = [0u8; 4096];
    while !done.load(Ordering::Relaxed) {
        match ready(libc::STDIN_FILENO, Ready::Read, TICK_MS) {
            Ok(true) => {}
            Ok(false) => continue,
            Err(_) => return,
        }
        // SAFETY: reads into a buffer of the given length.
        let n = unsafe { libc::read(libc::STDIN_FILENO, buffer.as_mut_ptr().cast(), buffer.len()) };
        if n <= 0 {
            if n < 0 && io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                continue;
            }
            return;
        }
        let mut rest = &buffer[..n as usize];
        while !rest.is_empty() {
            // A program that reads nothing must not hold this thread after
            // it ended.
            match ready(master, Ready::Write, TICK_MS) {
                Ok(true) => {}
                Ok(false) if done.load(Ordering::Relaxed) => return,
                Ok(false) => continue,
                Err(_) => return,
            }
            // SAFETY: writes from a slice of the given length.
            let written = unsafe { libc::write(master, rest.as_ptr().cast(), rest.len()) };
            if written < 0 {
                if io::Error::last_os_error().kind() == io::ErrorKind::Interrupted {
                    continue;
                }
                return;
            }
            rest = &rest[written as usize..];
        }
    }
}

/// Gives the pseudo terminal the size of the user's window whenever it
/// changes; the kernel tells the program (SIGWINCH).
fn follow_size(master: RawFd, mut size: libc::winsize, done: &AtomicBool) {
    while !done.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(200));
        let Ok(now) = window_size(libc::STDOUT_FILENO) else {
            continue;
        };
        if (now.ws_row, now.ws_col) != (size.ws_row, size.ws_col) {
            size = now;
            // SAFETY: TIOCSWINSZ reads a winsize.
            unsafe {
                libc::ioctl(master, libc::TIOCSWINSZ as _, &size);
            }
        }
    }
}

fn window_size(fd: RawFd) -> io::Result<libc::winsize> {
    let mut size = MaybeUninit::<libc::winsize>::zeroed();
    // SAFETY: TIOCGWINSZ writes a winsize.
    if unsafe { libc::ioctl(fd, libc::TIOCGWINSZ as _, size.as_mut_ptr()) } < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: zeroed is a valid winsize, and ioctl filled it.
    let size = unsafe { size.assume_init() };
    if size.ws_row == 0 || size.ws_col == 0 {
        return Err(io::Error::other("no window size"));
    }
    Ok(size)
}

#[derive(Clone, Copy)]
enum Ready {
    Read,
    Write,
}

/// Whether `fd` can be read or written within `ms`. `select`, not `poll`:
/// macOS's `poll` does not work with terminals.
fn ready(fd: RawFd, what: Ready, ms: i64) -> io::Result<bool> {
    let mut set = MaybeUninit::<libc::fd_set>::zeroed();
    // SAFETY: FD_ZERO and FD_SET fill a set of the right type; descriptors
    // here are small (stdin and one pseudo terminal).
    unsafe {
        libc::FD_ZERO(set.as_mut_ptr());
        libc::FD_SET(fd, set.as_mut_ptr());
    }
    let mut timeout = libc::timeval {
        tv_sec: (ms / 1000) as _,
        tv_usec: ((ms % 1000) * 1000) as _,
    };
    let (read, write) = match what {
        Ready::Read => (set.as_mut_ptr(), std::ptr::null_mut()),
        Ready::Write => (std::ptr::null_mut(), set.as_mut_ptr()),
    };
    // SAFETY: the set and the timeout live for the call.
    let found = unsafe { libc::select(fd + 1, read, write, std::ptr::null_mut(), &mut timeout) };
    if found < 0 {
        let error = io::Error::last_os_error();
        return if error.kind() == io::ErrorKind::Interrupted {
            Ok(false)
        } else {
            Err(error)
        };
    }
    Ok(found > 0)
}

/// The user's terminal in raw mode: keys go to the program one by one,
/// Ctrl+C included; restored when dropped.
struct RawMode {
    fd: RawFd,
    saved: libc::termios,
}

impl RawMode {
    fn enable(fd: RawFd) -> io::Result<Self> {
        let mut saved = MaybeUninit::<libc::termios>::zeroed();
        // SAFETY: tcgetattr fills the termios.
        if unsafe { libc::tcgetattr(fd, saved.as_mut_ptr()) } < 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: filled above.
        let saved = unsafe { saved.assume_init() };
        let mut raw = saved;
        // SAFETY: cfmakeraw changes the copy only; tcsetattr reads it.
        unsafe {
            libc::cfmakeraw(&mut raw);
            if libc::tcsetattr(fd, libc::TCSANOW, &raw) < 0 {
                return Err(io::Error::last_os_error());
            }
        }
        Ok(Self { fd, saved })
    }
}

impl Drop for RawMode {
    fn drop(&mut self) {
        // SAFETY: restores what tcgetattr gave.
        unsafe {
            libc::tcsetattr(self.fd, libc::TCSANOW, &self.saved);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn size() -> libc::winsize {
        libc::winsize {
            ws_row: 24,
            ws_col: 80,
            ws_xpixel: 0,
            ws_ypixel: 0,
        }
    }

    fn shell(script: &str) -> (Vec<u8>, i32) {
        let mut command = Command::new("sh");
        command.args(["-c", script]);
        let (mut child, master) = start(command, size()).expect("pseudo terminal");
        let mut out = Vec::new();
        let status = pump(&mut child, master.as_raw_fd(), &mut out).expect("output");
        (out, status.code().unwrap_or(137))
    }

    #[test]
    fn the_clipboard_sequence_does_not_reach_the_terminal() {
        let (out, code) = shell(r"printf 'a\033]52;c;eA==\007b'");
        assert_eq!(code, 0);
        assert_eq!(String::from_utf8_lossy(&out), "ab");
    }

    #[test]
    fn the_program_runs_on_a_terminal_and_its_exit_code_comes_back() {
        let (out, code) = shell("test -t 0 && test -t 1 && printf tty; exit 3");
        assert_eq!(code, 3);
        assert_eq!(String::from_utf8_lossy(&out), "tty");
    }
}

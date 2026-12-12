#!/usr/bin/env python3
"""Mirror append-only WSL session logs into the Windows CC Switch scan roots."""

import argparse
from collections import Counter
from contextlib import contextmanager
from datetime import datetime, timezone
import errno
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile
from uuid import uuid4


UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
CLAUDE_PROJECT = r"[A-Za-z0-9_-]+"
CLAUDE_AGENT = r"agent-[A-Za-z0-9_-]+\.jsonl"
ROOTS = {
    "claude": (
        ".claude/projects",
        re.compile(
            rf"{CLAUDE_PROJECT}/(?:{UUID}\.jsonl|{UUID}/subagents/"
            rf"(?:workflows/wf_[A-Za-z0-9_-]+/)?{CLAUDE_AGENT})"
        ),
        4,
    ),
    "codex": (
        ".codex/sessions",
        re.compile(rf"\d{{4}}/\d{{2}}/\d{{2}}/rollout-[0-9T-]+-{UUID}(?:_{UUID})?\.jsonl"),
        3,
    ),
    "grok": (
        ".grok/sessions",
        re.compile(rf"%2[fF][A-Za-z0-9._~%-]*/{UUID}/updates\.jsonl"),
        2,
    ),
    "agy": (
        ".gemini/antigravity-cli/brain",
        re.compile(rf"{UUID}/\.system_generated/logs/transcript_full\.jsonl"),
        3,
    ),
}
BLOCK_SIZE = 1024 * 1024
DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
READ_FILE = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK


@contextmanager
def open_directory(root_fd, parts, *, create=False):
    fd = os.dup(root_fd)
    try:
        for part in parts:
            try:
                child = os.open(part, DIRECTORY, dir_fd=fd)
            except FileNotFoundError:
                if not create:
                    raise
                try:
                    os.mkdir(part, 0o700, dir_fd=fd)
                except FileExistsError:
                    pass
                child = os.open(part, DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        yield fd
    finally:
        os.close(fd)


@contextmanager
def open_home(path):
    fd = os.open("/", DIRECTORY)
    try:
        with open_directory(fd, Path(os.path.abspath(path)).parts[1:]) as home:
            yield home
    finally:
        os.close(fd)


def session_files(home_fd):
    for provider, (root, pattern, max_depth) in ROOTS.items():
        try:
            with open_directory(home_fd, Path(root).parts) as root_fd:
                for directory, dirs, names, dir_fd in os.fwalk(".", dir_fd=root_fd):
                    relative = Path(directory)
                    if len(relative.parts) >= max_depth:
                        dirs.clear()
                    else:
                        dirs.sort()
                    for name in sorted(names):
                        source = relative / name
                        if pattern.fullmatch(source.as_posix()):
                            target = source
                            if provider == "claude":
                                target = Path("wsl-kernel-" + source.parts[0], *source.parts[1:])
                            yield provider, dir_fd, name, Path(root) / target
        except FileNotFoundError:
            # A CLI may have no history yet or archive a session during the scan.
            continue


def save_state(path, state):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            json.dump(state, stream, indent=2, sort_keys=True)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
            temp.replace(path)
        finally:
            temp.unlink(missing_ok=True)


def last_complete_byte(source, size, previous_size):
    while size > previous_size:
        start = max(previous_size, size - BLOCK_SIZE)
        source.seek(start)
        chunk = source.read(size - start)
        if len(chunk) != size - start:
            return previous_size
        newline = chunk.rfind(b"\n")
        if newline >= 0:
            return start + newline + 1
        size = start
    return previous_size


def transfer(source, size, digest, sink=None):
    while size:
        block = source.read(min(size, BLOCK_SIZE))
        if not block:
            raise OSError("file shrank while reading")
        digest.update(block)
        if sink is not None:
            sink.write(block)
        size -= len(block)


def same_version(a, b):
    return (a.st_ino, a.st_size, a.st_mtime_ns, a.st_ctime_ns) == (
        b.st_ino, b.st_size, b.st_mtime_ns, b.st_ctime_ns
    )


def target_matches(dir_fd, name, metadata, record):
    if metadata is None or record is None or not stat.S_ISREG(metadata.st_mode):
        return False
    if (metadata.st_ino, metadata.st_size) != (record["inode"], record["size"]):
        return False
    with os.fdopen(os.open(name, READ_FILE, dir_fd=dir_fd), "rb") as stream:
        if not same_version(os.fstat(stream.fileno()), metadata):
            return False
        digest = hashlib.sha256()
        transfer(stream, metadata.st_size, digest)
        return digest.hexdigest() == record["sha256"] and same_version(os.fstat(stream.fileno()), metadata)


def target_metadata(dir_fd, name):
    try:
        return os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return None


def publish(source, source_stat, dir_fd, target, existing, previous, size, state, state_path):
    key = target.as_posix()
    temp = f".wsl-kernel-sync-{uuid4().hex}.tmp"
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW
    fd = os.open(temp, flags, 0o600, dir_fd=dir_fd)
    try:
        with os.fdopen(fd, "wb") as sink:
            source.seek(0)
            digest = hashlib.sha256()
            prefix_size = previous["size"] if previous is not None else 0
            if previous is not None:
                transfer(source, prefix_size, digest, sink)
                if digest.hexdigest() != previous["sha256"]:
                    return "source rewritten"
            transfer(source, size - prefix_size, digest, sink)
            after = os.fstat(source.fileno())
            if after.st_size < source_stat.st_size or (
                after.st_size == source_stat.st_size and not same_version(after, source_stat)
            ):
                return "source changed during copy"
            sink.flush()
            os.fsync(sink.fileno())
            pending = {
                "inode": os.fstat(sink.fileno()).st_ino,
                "size": size,
                "sha256": digest.hexdigest(),
                "synced_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
            }
        state["pending"][key] = pending
        save_state(state_path, state)
        if existing is None:
            try:
                # DrvFs lacks RENAME_NOREPLACE. Linking publishes all bytes at once
                # and fails if a Windows process has since created the destination.
                os.link(temp, target.name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
            except FileExistsError:
                return "destination appeared during copy"
        else:
            current = target_metadata(dir_fd, target.name)
            if current is None or not same_version(existing, current):
                return "destination changed during copy"
            os.replace(temp, target.name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)
        state["files"][key] = pending
        return "copied"
    finally:
        try:
            os.unlink(temp, dir_fd=dir_fd)
        except FileNotFoundError:
            pass
        if state["pending"].pop(key, None) is not None:
            save_state(state_path, state)


def mirror_one(source, source_stat, windows_fd, target, state, state_path, dry_run):
    key = target.as_posix()
    previous = state["files"].get(key)
    pending = state["pending"].get(key)
    baseline = previous["size"] if previous is not None else 0
    if pending is None and source_stat.st_size <= baseline:
        return "unchanged", baseline
    size = last_complete_byte(source, source_stat.st_size, baseline)
    if pending is None and size <= baseline:
        return "unchanged", baseline

    try:
        with open_directory(windows_fd, target.parts[:-1], create=not dry_run) as dir_fd:
            existing = target_metadata(dir_fd, target.name)
            if pending is not None:
                if target_matches(dir_fd, target.name, existing, pending):
                    previous = pending
                    state["files"][key] = pending
                del state["pending"][key]
                if not dry_run:
                    save_state(state_path, state)
            if previous is not None and size <= previous["size"]:
                return "unchanged", previous["size"]
            if existing is not None and not target_matches(dir_fd, target.name, existing, previous):
                return "destination already exists or was edited", size
            if dry_run:
                return "would copy", size
            return (
                publish(source, source_stat, dir_fd, target, existing, previous, size, state, state_path),
                size,
            )
    except FileNotFoundError:
        if not dry_run:
            raise
        return "would copy", size


def sync(args):
    state_path = args.state_dir / "state.json"
    try:
        state = json.loads(state_path.read_text())
    except FileNotFoundError:
        state = {"files": {}, "pending": {}}
    counts = Counter()
    failures = 0
    with open_home(args.source_home) as source_fd, open_home(args.windows_home) as windows_fd:
        for provider, dirname_fd, name, target in session_files(source_fd):
            try:
                fd = os.open(name, READ_FILE, dir_fd=dirname_fd)
                with os.fdopen(fd, "rb") as source:
                    source_stat = os.fstat(source.fileno())
                    if not stat.S_ISREG(source_stat.st_mode) or source_stat.st_nlink != 1:
                        continue
                    result, size = mirror_one(
                        source, source_stat, windows_fd, target, state, state_path, args.dry_run
                    )
            except FileNotFoundError:
                continue
            except OSError as error:
                if error.errno == errno.ELOOP:
                    continue
                print(f"error {provider} {target}: {error}", file=sys.stderr)
                failures += 1
                continue
            if result != "unchanged":
                if result in {"would copy", "copied"}:
                    counts[provider] += 1
                print(f"{result} {provider} {target} ({size} bytes)")
    label = "would copy" if args.dry_run else "copied"
    per_provider = " ".join(f"{name}={counts[name]}" for name in ROOTS)
    print(f"{label} {sum(counts.values())} files {per_provider} errors={failures}")
    return int(failures != 0)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source-home", type=Path, default=Path("/home/agent"))
    parser.add_argument("--windows-home", type=Path, required=True)
    parser.add_argument("--state-dir", type=Path, default=Path("/var/lib/agent-kernel-session-sync"))
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    if args.dry_run:
        return sync(args)
    args.state_dir.mkdir(mode=0o700, parents=True, exist_ok=True)
    with (args.state_dir / "sync.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        return sync(args)


if __name__ == "__main__":
    sys.exit(main())

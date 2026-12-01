#!/usr/bin/env python3
"""Fast repository safety and syntax checks for staged or tracked files."""

from __future__ import annotations

import argparse
import ast
import json
import re
import subprocess
import sys
from pathlib import Path

SECRET_SKIP_PATHS = frozenset({
    '.env.example',
    'package-lock.json',
    'scripts/repo_checks.py',
})

SECRET_PATTERNS: tuple[tuple[str, re.Pattern[str]], ...] = (
    (
        'private key header',
        re.compile(r'-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP )?PRIVATE KEY-----'),
    ),
    ('GitHub classic PAT', re.compile(r'\bghp_[A-Za-z0-9]{36}\b')),
    ('GitHub fine-grained PAT', re.compile(r'\bgithub_pat_[A-Za-z0-9_]{22,}\b')),
    ('AWS access key ID', re.compile(r'\bAKIA[0-9A-Z]{16}\b')),
    ('Slack token', re.compile(r'\bxox[baprs]-[0-9A-Za-z-]{10,}\b')),
)


def is_blocked_path(rel_path: str) -> str | None:
    """Return a reason string if rel_path points to a sensitive path."""
    path = Path(rel_path)
    name = path.name
    if (name == '.env' or name.startswith('.env.')) and name != '.env.example':
        return 'environment file must not be committed'
    if path.suffix in {'.pem', '.key'}:
        return f'key/certificate file ({path.suffix}) must not be committed'
    if name in {'id_rsa', 'id_ed25519'}:
        return 'SSH private key must not be committed'
    if path.parts and path.parts[0] == 'data':
        return 'local runtime data/ file must not be committed'
    return None


def find_conflict_markers(text: str) -> list[int]:
    """Return 1-based line numbers of git merge conflict markers."""
    lines_with_markers: list[int] = []
    in_conflict = False
    for lineno, line in enumerate(text.splitlines(), start=1):
        if line.startswith('<<<<<<< '):
            in_conflict = True
            lines_with_markers.append(lineno)
        elif in_conflict and line == '=======':
            lines_with_markers.append(lineno)
        elif line.startswith('>>>>>>> '):
            in_conflict = False
            lines_with_markers.append(lineno)
    return lines_with_markers


def check_file_contents(rel_path: str, raw: bytes) -> list[str]:
    """Validate path safety, conflict markers, secrets, and Python/JSON syntax."""
    errors: list[str] = []

    blocked_reason = is_blocked_path(rel_path)
    if blocked_reason:
        errors.append(f'{rel_path}: {blocked_reason}')

    if b'\x00' in raw:
        return errors

    try:
        text = raw.decode('utf-8')
    except UnicodeDecodeError:
        return errors

    conflict_lines = find_conflict_markers(text)
    if conflict_lines:
        joined = ', '.join(str(n) for n in conflict_lines)
        errors.append(f'{rel_path}: merge conflict marker(s) on line(s) {joined}')

    skip_secrets = rel_path in SECRET_SKIP_PATHS or rel_path.startswith('tests/')
    if not skip_secrets:
        for label, pattern in SECRET_PATTERNS:
            if pattern.search(text):
                errors.append(f'{rel_path}: potential {label} detected')

    suffix = Path(rel_path).suffix
    if suffix == '.py':
        try:
            ast.parse(text, filename=rel_path)
        except SyntaxError as exc:
            errors.append(f'{rel_path}:{exc.lineno}: Python syntax error: {exc.msg}')
    elif suffix == '.json':
        try:
            json.loads(text)
        except json.JSONDecodeError as exc:
            errors.append(f'{rel_path}:{exc.lineno}: JSON syntax error: {exc.msg}')

    return errors


def _git_nul_paths(args: list[str]) -> list[str]:
    res = subprocess.run(
        ['git', *args],
        check=True,
        stdout=subprocess.PIPE,
    )
    return [p for p in res.stdout.decode('utf-8', errors='surrogateescape').split('\0') if p]


def _read_staged_bytes(rel_path: str) -> bytes:
    res = subprocess.run(
        ['git', 'show', f':{rel_path}'],
        check=True,
        stdout=subprocess.PIPE,
    )
    return res.stdout


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument(
        '--staged',
        action='store_true',
        help='Check staged files using index contents (default)',
    )
    mode.add_argument(
        '--all',
        action='store_true',
        help='Check all tracked files in the working tree',
    )
    args = parser.parse_args(argv)

    use_all = args.all
    if use_all:
        paths = [p for p in _git_nul_paths(['ls-files', '-z']) if Path(p).is_file()]
    else:
        paths = _git_nul_paths(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z'])

    errors: list[str] = []
    for rel_path in paths:
        raw = Path(rel_path).read_bytes() if use_all else _read_staged_bytes(rel_path)
        errors.extend(check_file_contents(rel_path, raw))

    if errors:
        for err in errors:
            print(f'ERROR: {err}', file=sys.stderr)
        return 1

    print(f'repo_checks: checked {len(paths)} file(s), OK')
    return 0


if __name__ == '__main__':
    raise SystemExit(main())

#!/usr/bin/env python3
"""Run the board CLI with bytecode kept under the configured state directory."""

from contextlib import contextmanager, redirect_stderr, redirect_stdout
import io
import json
import runpy
import sys
import traceback


@contextmanager
def board_cache():
    original = sys.dont_write_bytecode, sys.pycache_prefix
    try:
        sys.dont_write_bytecode = True
        import board_paths

        # Keep generated files out of script, staging, and skill directories,
        # including when the caller inherited -B or PYTHONDONTWRITEBYTECODE.
        # Avoid changing the caller's environment or its other Python workers.
        sys.pycache_prefix = board_paths.state("python-cache")
        sys.dont_write_bytecode = False
        yield board_paths
    finally:
        sys.dont_write_bytecode, sys.pycache_prefix = original


def answers_worker():
    with board_cache():
        import board

    sys.stdin.reconfigure(encoding="utf-8")
    for line in sys.stdin:
        target, take_drafts = json.loads(line)
        sys.argv = [board.__file__, "answers", target]
        if take_drafts:
            sys.argv.append("--take-drafts")
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), redirect_stderr(err):
            try:
                status = board.main()
            except SystemExit as exc:
                status = exc.code
                if status is not None and not isinstance(status, int):
                    print(status, file=sys.stderr)
                    status = 1
            except Exception:
                traceback.print_exc()
                status = 1
        print(json.dumps({"status": status or 0, "out": out.getvalue(), "err": err.getvalue()}), flush=True)


if __name__ == "__main__":
    with board_cache() as paths:
        # Do this before run_module changes argv[0] to board.py on Windows.
        paths.ensure_utf8_mode()
    if sys.argv[1:] == ["--answers-worker"]:
        answers_worker()
    else:
        with board_cache():
            runpy.run_module("board", run_name="__main__", alter_sys=True)

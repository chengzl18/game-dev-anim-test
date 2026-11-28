"""Play the submitted scene in a local browser and grade its sampled motion."""

import argparse
import json
import os
from pathlib import Path
import queue
import shutil
import subprocess
import sys
import tempfile
import threading
import time
from contextlib import contextmanager
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer

from metrics import grade


ROOT = Path(__file__).resolve().parent


def find_browser(requested):
    if requested:
        candidates = [requested]
    else:
        candidates = ["google-chrome", "google-chrome-stable", "chromium",
                      "chromium-browser", "microsoft-edge", "msedge", "chrome"]
        for variable in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
            if os.getenv(variable):
                base = Path(os.environ[variable])
                candidates.extend([base / "Google/Chrome/Application/chrome.exe",
                                   base / "Microsoft/Edge/Application/msedge.exe",
                                   base / "Chromium/Application/chrome.exe"])
        for app in ("Google Chrome", "Chromium", "Microsoft Edge"):
            for folder in (Path("/Applications"), Path.home() / "Applications"):
                candidates.append(folder / f"{app}.app/Contents/MacOS/{app}")
    for candidate in candidates:
        path = shutil.which(str(candidate)) or str(candidate)
        if Path(path).is_file() and os.access(path, os.X_OK):
            return str(Path(path).resolve())
    raise RuntimeError("Chrome/Edge/Chromium unavailable. Use --browser PATH.")


def make_handler(results):
    class Handler(SimpleHTTPRequestHandler):
        extensions_map = {**SimpleHTTPRequestHandler.extensions_map,
                          ".js": "text/javascript", ".glb": "model/gltf-binary"}

        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(ROOT.parent), **kwargs)

        def log_message(self, format, *args):
            pass

        def handle(self):
            try:
                super().handle()
            except (BrokenPipeError, ConnectionResetError):
                # Chromium may close speculative connections during shutdown.
                pass

        def do_POST(self):
            if self.path != "/challenge/result":
                self.send_error(404)
                return
            try:
                length = int(self.headers.get("Content-Length", 0))
                if not 0 < length <= 32 * 1024 * 1024:
                    raise ValueError("Invalid result payload size")
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict):
                    raise ValueError("Expected a JSON object from the evaluator")
            except (ValueError, OSError) as exc:
                payload = {"error": f"Invalid evaluator response: {exc}"}
            self.send_response(204)
            self.end_headers()
            results.put(payload)

    return Handler


@contextmanager
def browser_directory():
    # Chromium helpers may release Windows file handles shortly after exit.
    path = Path(tempfile.mkdtemp(prefix="stairs-grade-"))
    try:
        yield path
    finally:
        for attempt in range(20):
            try:
                shutil.rmtree(path)
                break
            except FileNotFoundError:
                break
            except OSError:
                if attempt == 19:
                    print(f"Warning: temporary browser profile still in use: {path}", file=sys.stderr)
                else:
                    time.sleep(0.15)


def collect(browser, timeout, solution):
    results = queue.Queue()
    with ThreadingHTTPServer(("127.0.0.1", 0), make_handler(results)) as server:
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            with browser_directory() as temp:
                log_path = Path(temp) / "browser.log"
                args = [browser, "--headless=new", "--no-first-run", "--disable-gpu",
                        "--disable-extensions", "--disable-background-networking",
                        "--disable-background-timer-throttling",
                        "--disable-renderer-backgrounding",
                        f"--user-data-dir={Path(temp) / 'profile'}",
                        f"http://127.0.0.1:{port}/challenge/evaluate.html?solution={solution}"]
                with log_path.open("wb") as log:
                    proc = subprocess.Popen(args, stdout=log, stderr=log,
                                            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
                    try:
                        deadline = time.monotonic() + timeout
                        while time.monotonic() < deadline:
                            try:
                                return results.get(timeout=0.25)
                            except queue.Empty:
                                if proc.poll() is not None:
                                    tail = log_path.read_bytes()[-1500:].decode("utf-8", "replace")
                                    raise RuntimeError(f"Browser exited ({proc.returncode}). {tail}")
                        raise RuntimeError(f"Evaluator timed out after {timeout}s. "
                                           "Check the submission for a stalled load or animation loop.")
                    finally:
                        if proc.poll() is None:
                            if os.name == "nt":
                                subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"],
                                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                               creationflags=subprocess.CREATE_NO_WINDOW)
                            else:
                                proc.terminate()
                            try:
                                proc.wait(timeout=5)
                            except subprocess.TimeoutExpired:
                                proc.kill()
                                proc.wait()
        finally:
            server.shutdown()
            thread.join()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--browser", help="Chrome, Chromium or Edge executable")
    parser.add_argument("--timeout", type=int, default=120,
                        help="maximum browser runtime in seconds (default 120)")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--default", dest="solution", action="store_const", const="default",
                       help="use the empty challenge adapter (default)")
    modes.add_argument("--chatgpt", dest="solution", action="store_const", const="chatgpt",
                       help="use solutions/chatgpt/solutions.js")
    parser.set_defaults(solution="default")
    args = parser.parse_args()
    if args.timeout < 1:
        parser.error("--timeout must be positive")
    try:
        payload = collect(find_browser(args.browser), args.timeout, args.solution)
        if "error" in payload:
            raise RuntimeError(str(payload["error"]))
        passed, report = grade(payload["rows"], payload["steps"])
        print(report)
        return 0 if passed else 1
    except (OSError, RuntimeError, KeyError, ValueError, TypeError) as exc:
        print(f"Evaluation error: {exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

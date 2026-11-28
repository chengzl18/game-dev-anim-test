"""Play the submitted scene in a local browser and grade its sampled motion."""

import argparse
import json
import os
from pathlib import Path
import queue
import re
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
SOLUTIONS = ROOT.parent / "solutions"
ADAPTER_FILES = ("solutions.js", "solution.js")
RESERVED_FLAGS = {"default", "browser", "timeout", "list"}


def find_solutions():
    """Map each solutions/<name>/ folder to the adapter file it provides."""
    found = {}
    if not SOLUTIONS.is_dir():
        return found
    for folder in sorted(SOLUTIONS.iterdir()):
        if not folder.is_dir() or folder.name in RESERVED_FLAGS:
            continue
        if not re.fullmatch(r"[A-Za-z0-9_-][A-Za-z0-9_.-]*", folder.name):
            continue
        for name in ADAPTER_FILES:
            if (folder / name).is_file():
                found[folder.name] = name
                break
    return found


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
    raise RuntimeError("找不到 Chrome、Edge 或 Chromium，请用 --browser 指定浏览器路径。")


def make_handler(results, site):
    class Handler(SimpleHTTPRequestHandler):
        extensions_map = {**SimpleHTTPRequestHandler.extensions_map,
                          ".js": "text/javascript", ".glb": "model/gltf-binary"}

        def __init__(self, *args, **kwargs):
            super().__init__(*args, directory=str(site), **kwargs)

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
                    raise ValueError("结果数据大小无效")
                payload = json.loads(self.rfile.read(length))
                if not isinstance(payload, dict):
                    raise ValueError("评测程序应返回 JSON 对象")
            except (ValueError, OSError) as exc:
                payload = {"error": f"评测程序返回的数据无效：{exc}"}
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
                    print(f"警告：浏览器仍在使用临时配置目录 {path}", file=sys.stderr)
                else:
                    time.sleep(0.15)


def collect(browser, timeout, solution):
    with tempfile.TemporaryDirectory(prefix="stairs-site-") as directory:
        site = Path(directory)
        challenge = site / "challenge"
        shutil.copytree(ROOT.parent / "challenge", challenge)
        for name in ("evaluate.html", "evaluate.js"):
            shutil.copy2(ROOT / name, challenge / name)
        if solution != "default":
            target = site / "solutions" / solution
            target.parent.mkdir()
            shutil.copytree(SOLUTIONS / solution, target)
        return collect_from_site(browser, timeout, solution, site)


def collect_from_site(browser, timeout, solution, site):
    results = queue.Queue()
    with ThreadingHTTPServer(("127.0.0.1", 0), make_handler(results, site)) as server:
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
                                    raise RuntimeError(f"浏览器已退出（退出码 {proc.returncode}）。{tail}")
                        raise RuntimeError(f"评测超时（{timeout} 秒），请检查场景加载或动画循环是否卡住。")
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
    solutions = find_solutions()
    for name, file in solutions.items():
        modes.add_argument(f"--{name}", dest="solution", action="store_const", const=name,
                           help=f"use solutions/{name}/{file}")
    parser.add_argument("--list", action="store_true",
                        help="list the available solutions and exit")
    parser.set_defaults(solution="default")
    args = parser.parse_args()
    if args.list:
        print("default (challenge/solution.js)")
        for name, file in solutions.items():
            print(f"{name} (solutions/{name}/{file})")
        return 0
    if args.timeout < 1:
        parser.error("--timeout 必须大于零")
    try:
        payload = collect(find_browser(args.browser), args.timeout, args.solution)
        if "error" in payload:
            raise RuntimeError(str(payload["error"]))
        passed, report = grade(payload["rows"], payload["steps"], payload["joints"])
        print(report)
        return 0 if passed else 1
    except (OSError, RuntimeError, KeyError, ValueError, TypeError) as exc:
        print(f"评测出错：{exc}", file=sys.stderr)
        return 2


if __name__ == "__main__":
    sys.exit(main())

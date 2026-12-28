#!/usr/bin/env python3
"""Dev server: like `python3 -m http.server`, but browsers must check for changed files on every load."""
import functools
import http.server
import pathlib
import sys


class Handler(http.server.SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()


if __name__ == "__main__":
    args = [a for a in sys.argv[1:] if a != "--lan"]
    lan = "--lan" in sys.argv  # also reachable from phones and tablets on the same network
    port = int(args[0]) if args else 8000
    root = pathlib.Path(__file__).resolve().parent.parent
    print(f"crimp: http://localhost:{port}")
    http.server.ThreadingHTTPServer(("0.0.0.0" if lan else "127.0.0.1", port), functools.partial(Handler, directory=root)).serve_forever()

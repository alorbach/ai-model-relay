"""Loopback-only TCP to a fixed Unix socket; no arbitrary proxy destinations."""
import select
import socket
import socketserver
import threading
import time


class BridgeHandler(socketserver.BaseRequestHandler):
    def handle(self):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as upstream:
            upstream.settimeout(30)
            upstream.connect('/relay-channel/registry.sock')
            self.request.settimeout(30)
            peers = (self.request, upstream)
            deadline = time.monotonic() + 120
            transferred = 0
            while time.monotonic() < deadline:
                readable, _, _ = select.select(peers, (), (), 5)
                for source in readable:
                    data = source.recv(65536)
                    if not data:
                        return
                    transferred += len(data)
                    if transferred > 65 * 1024 * 1024:
                        return
                    (upstream if source is self.request else self.request).sendall(data)


class BridgeServer(socketserver.ThreadingTCPServer):
    daemon_threads = True
    allow_reuse_address = False
    request_queue_size = 4

    def __init__(self):
        self.slots = threading.BoundedSemaphore(4)
        super().__init__(('127.0.0.1', 8080), BridgeHandler)

    def process_request(self, request, client_address):
        if not self.slots.acquire(blocking=False):
            request.close()
            return
        try:
            super().process_request(request, client_address)
        except Exception:
            self.slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()


def start_bridge():
    # Host orchestrator starts this installer only after proxy socket readiness.
    server = BridgeServer()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server

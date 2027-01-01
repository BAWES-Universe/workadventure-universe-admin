"""One first page at a time. The PDF never leaves the converter container."""
import base64
from contextlib import closing
from hmac import compare_digest
from http.client import HTTPConnection
from http.server import HTTPServer, BaseHTTPRequestHandler
from io import BytesIO
import os
from pathlib import Path
import secrets
import subprocess
import tempfile
from zipfile import ZipFile

MAX_INPUT = 20 * 1024 * 1024
MAX_PDF = 16 * 1024 * 1024
FORMATS = {"doc", "ppt", "odt", "odp", "rtf", "pptx"}
ENGINE = [
    "gotenberg", "--api-port=3001", "--api-bind-ip=127.0.0.1",
    "--api-enable-basic-auth", "--api-timeout=30s", "--api-body-limit=25MB",
    "--api-disable-download-from", "--webhook-disable", "--chromium-disable-routes",
    "--libreoffice-deny-private-ips", "--libreoffice-deny-public-ips",
    "--libreoffice-restart-after=1", "--libreoffice-max-queue-size=10",
]


def sign_in():
    user = os.environ["GOTENBERG_API_BASIC_AUTH_USERNAME"]
    password = os.environ["GOTENBERG_API_BASIC_AUTH_PASSWORD"]
    if not user or not password:
        raise ValueError("Missing service sign-in")
    return "Basic " + base64.b64encode((user + ":" + password).encode()).decode()


def supported(kind, data):
    if not 0 < len(data) <= MAX_INPUT or kind not in FORMATS:
        return False
    if kind == "rtf":
        return data.startswith(b"{\\rtf")
    if kind in ("doc", "ppt"):
        return data.startswith(bytes.fromhex("d0cf11e0a1b11ae1"))
    if not data.startswith(b"PK\x03\x04"):
        return False
    with ZipFile(BytesIO(data)) as archive:
        items = archive.infolist()
        if (len(items) > 5000 or any(i.flag_bits & 1 for i in items)
                or sum(i.file_size for i in items) > 100 * 1024 * 1024):
            return False
        if kind == "pptx":
            return "ppt/presentation.xml" in archive.namelist()
        return "content.xml" in archive.namelist()


def convert(kind, data, auth):
    # Never forward client headers, form options or a person's original filename.
    boundary = secrets.token_hex(24)
    fields = (
        f'--{boundary}\r\nContent-Disposition: form-data; name="nativePageRanges"\r\n\r\n1-1\r\n'
        f'--{boundary}\r\nContent-Disposition: form-data; name="files"; filename="first.{kind}"\r\n'
        'Content-Type: application/octet-stream\r\n\r\n'
    )
    body = fields.encode() + data + f'\r\n--{boundary}--\r\n'.encode()
    with closing(HTTPConnection("127.0.0.1", 3001, timeout=31)) as client:
        client.request("POST", "/forms/libreoffice/convert", body, {
            "Authorization": auth, "Content-Type": "multipart/form-data; boundary=" + boundary
        })
        response = client.getresponse()
        if response.status != 200:
            raise ValueError("Conversion did not finish")
        pdf = response.read(MAX_PDF + 1)
        if len(pdf) > MAX_PDF or not pdf.startswith(b"%PDF-"):
            raise ValueError("Invalid page")
    return rasterize(pdf)


def rasterize(pdf):
    with tempfile.TemporaryDirectory() as folder:
        subprocess.run(["pdftoppm", "-singlefile", "-f", "1", "-l", "1", "-scale-to", "1080",
                        "-png", "-", "page"], cwd=folder, input=pdf, timeout=6,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=True)
        page = Path(folder, "page.png")
        if page.stat().st_size > 5 * 1024 * 1024:
            raise ValueError("Page too large")
        return page.read_bytes()


class Page(BaseHTTPRequestHandler):
    timeout = 6

    def log_message(self, *args):
        pass

    def answer(self, status, page=b""):
        self.send_response(status)
        self.send_header("Content-Length", str(len(page)))
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("Content-Type", "image/png")
        self.end_headers()
        if page:
            self.wfile.write(page)

    def do_POST(self):
        auth = sign_in()
        if not compare_digest(self.headers.get("Authorization", ""), auth):
            return self.answer(401)
        kind = self.path.removeprefix("/first/")
        if not self.path.startswith("/first/") or kind not in FORMATS:
            return self.answer(404)
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_INPUT:
                return self.answer(413)
            data = self.rfile.read(size)
            if len(data) != size or not supported(kind, data):
                return self.answer(415)
            page = convert(kind, data, auth)
        except Exception:
            return self.answer(422)
        self.answer(200, page)


if __name__ == "__main__":
    sign_in()
    with HTTPServer(("0.0.0.0", 3000), Page) as server, subprocess.Popen(ENGINE) as engine:
        server.timeout = 1
        try:
            while engine.poll() is None:
                server.handle_request()
        finally:
            if engine.poll() is None:
                engine.terminate()
        raise SystemExit(1)

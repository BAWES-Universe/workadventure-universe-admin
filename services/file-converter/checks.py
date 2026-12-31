"""Local checks run without a container. --live uses the idle converter's own loopback."""
import io
import struct
import sys
import unittest
from http.client import HTTPConnection
from unittest.mock import patch
from zipfile import ZipFile
from converter import sign_in, convert, rasterize, supported


def example_pdf():
    # Two synthetic pages with opposite dimensions. Only the landscape first page should be drawn.
    pieces = [b"%PDF-1.4\n"]
    offsets = []
    for i, content in enumerate([
        b"/Type /Catalog /Pages 2 0 R",
        b"/Type /Pages /Kids [3 0 R 4 0 R] /Count 2",
        b"/Type /Page /Parent 2 0 R /Resources <<>> /MediaBox [0 0 200 100]",
        b"/Type /Page /Parent 2 0 R /Resources <<>> /MediaBox [0 0 100 200]",
    ], start=1):
        offsets.append(sum(map(len, pieces)))
        pieces.append(str(i).encode() + b" 0 obj\n<<" + content + b">>\nendobj\n")
    start = sum(map(len, pieces))
    pieces.append(b"xref\n0 5\n0000000000 65535 f \n")
    pieces.extend(f"{n:010d} 00000 n \n".encode() for n in offsets)
    pieces.append(f"trailer\n<< /Root 1 0 R /Size 5 >>\nstartxref\n{start}\n%%EOF\n".encode())
    return b"".join(pieces)


class Checks(unittest.TestCase):
    def test_format(self):
        self.assertFalse(supported("doc", b""))
        self.assertFalse(supported("ppt", b"%PDF"))
        self.assertTrue(supported("rtf", b"{\\rtf1 Text}"))
        file = io.BytesIO()
        with ZipFile(file, "w") as archive:
            archive.writestr("ppt/presentation.xml", "<presentation/>")
        self.assertTrue(supported("pptx", file.getvalue()))
        self.assertFalse(supported("odp", file.getvalue()))

    def test_first_page(self):
        png = rasterize(example_pdf())
        self.assertEqual(png[1:4], b"PNG")
        self.assertEqual(struct.unpack(">II", png[16:24]), (1080, 540))

    def test_engine_request(self):
        with patch("converter.HTTPConnection") as client:
            response = client.return_value.getresponse.return_value
            response.status = 200
            response.read.return_value = example_pdf()
            self.assertEqual(convert("rtf", b"{\\rtf1 text}", "test")[1:4], b"PNG")
            method, path, body, headers = client.return_value.request.call_args.args
            self.assertEqual((method, path), ("POST", "/forms/libreoffice/convert"))
            self.assertIn(b'name="nativePageRanges"\r\n\r\n1-1\r\n', body)
            self.assertIn(b'filename="first.rtf"', body)
            self.assertEqual(headers["Authorization"], "test")


if __name__ == "__main__":
    if "--live" in sys.argv:
        conn = HTTPConnection("127.0.0.1", 3000, timeout=40)
        conn.request("POST", "/first/rtf", b"{\\rtf1 Test first page\\page Second}", {"Authorization": sign_in()})
        result = conn.getresponse()
        if result.status != 200 or result.read()[1:4] != b"PNG":
            raise SystemExit("Missing first page")
        print("First page ready")
    else:
        unittest.main()

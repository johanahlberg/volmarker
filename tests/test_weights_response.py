"""Fenics' answer to the weights: only its confirmation counts as sent."""
import io
import tempfile
import unittest
import urllib.error
from unittest import mock

from volmarker import weights_export
from volmarker.service import Service
from volmarker.store import Store

# as saved in the Excel weight workbook (Events USD.xlsm, cell xmlresponse)
FENICS_OK = """<?xml version='1.0' encoding='UTF-8'?>
<gfi_message version="2.0">
  <header>
    <transactionId>10001</transactionId>
    <timestamp>2026-10-21T11:40:21+02:00</timestamp>
    <processingTime>2.564</processingTime>
  </header>
  <body>
    <response name="load_events" function="WEIGHT_FEED" version="1.0">
      <option name="Response:" value="Weights imported successfully." />
    </response>
  </body>
</gfi_message>
"""
FENICS_ERR = FENICS_OK.replace("Weights imported successfully.", "Error: invalid user or password")


class TestResponseProblem(unittest.TestCase):
    def test_confirmation_is_ok(self):
        self.assertIsNone(weights_export.response_problem(FENICS_OK))

    def test_error_names_what_fenics_said(self):
        self.assertEqual(weights_export.response_problem(FENICS_ERR), "Error: invalid user or password")

    def test_anything_but_the_confirmation_fails(self):
        for text in ("", "   ", "ok", "<html><body><h1>Please log in</h1></body></html>",
                     FENICS_OK.replace("Weights imported successfully.", "Nothing imported"),
                     FENICS_OK.replace('name="load_events"', 'name="something_else"')):
            with self.subTest(text=text[:40]):
                self.assertIsNotNone(weights_export.response_problem(text))

    def test_login_page_shows_its_text(self):
        self.assertIn("Please log in", weights_export.response_problem("<html><body><h1>Please log in</h1>"))

    def test_http_error_status_is_a_refusal_with_the_body(self):
        err = urllib.error.HTTPError("http://fenics/xmlposter", 401, "Unauthorized", {}, io.BytesIO(b"<p>Bad login</p>"))
        with mock.patch("urllib.request.urlopen", side_effect=err):
            with self.assertRaises(weights_export.FenicsRefused) as cm:
                weights_export.post("http://fenics", "<x/>")
        self.assertIn("HTTP 401", str(cm.exception))
        self.assertIn("Bad login", str(cm.exception))
        self.assertEqual(cm.exception.body, "<p>Bad login</p>")


class TestSendWeightsAnswer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.store = Store(self.tmp.name)
        self.svc = Service(self.store, "anna")
        self.svc.create_pair("EURUSD", "marked", None, True)

    def tearDown(self):
        self.tmp.cleanup()

    def send(self, **post):
        with mock.patch.object(self.store, "config", wraps=self.store.config) as conf, \
                mock.patch("volmarker.service.weights_export.post", **post):
            base = conf()
            base["weights_export"]["fenics_url"] = "http://fenics"
            conf.side_effect = lambda: base
            return self.svc.send_weights("EURUSD", "anna", "pw")

    def test_confirmed(self):
        r = self.send(return_value=FENICS_OK)
        self.assertTrue(r["ok"])
        self.assertNotIn("error", r)

    def test_error_answer(self):
        r = self.send(return_value=FENICS_ERR)
        self.assertFalse(r["ok"])
        self.assertIn("invalid user or password", r["error"])
        self.assertIn("invalid user", r["response"])

    def test_unconfirmed_answer(self):
        r = self.send(return_value="")
        self.assertFalse(r["ok"])
        self.assertIn("empty answer", r["error"])

    def test_refused(self):
        r = self.send(side_effect=weights_export.FenicsRefused("HTTP 500 Server Error", "<p>boom</p>"))
        self.assertFalse(r["ok"])
        self.assertIn("Fenics refused the weights (HTTP 500", r["error"])
        self.assertEqual(r["response"], "<p>boom</p>")

    def test_unreachable(self):
        r = self.send(side_effect=urllib.error.URLError("connection refused"))
        self.assertFalse(r["ok"])
        self.assertIn("Could not reach Fenics", r["error"])


if __name__ == "__main__":
    unittest.main()

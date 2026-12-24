import base64
import secrets
import tempfile
import unittest
from pathlib import Path

from register import manifest, save


class RegistrationTests(unittest.TestCase):
    def test_access(self):
        data = manifest("app.example.org", "http://127.0.0.1:9000/complete")
        self.assertTrue(data["public"])
        self.assertEqual(
            data["callback_urls"], ["https://app.example.org/api/v1/auth/callback"]
        )
        self.assertEqual(
            data["hook_attributes"]["url"],
            "https://app.example.org/api/v1/github/webhook",
        )
        self.assertEqual(data["default_events"], ["push"])
        self.assertEqual(
            data["default_permissions"],
            {"contents": "read", "metadata": "read", "pull_requests": "read"},
        )
        for host in (
            "example.org/path",
            "user@example.org",
            "127.0.0.1",
            "example.org\nSECRET=injected",
        ):
            with self.assertRaises(ValueError):
                manifest(host, "")

    def test_restrict_secrets(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / ".env"
            data = dict.fromkeys(
                ["client_id", "webhook_secret", "client_secret"], secrets.token_hex()
            )
            data.update(slug="repo-test", pem="unused-key")
            save("app.example.org", data, target)
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)
            content = target.read_text()
            self.assertNotIn(data["pem"], content)
            values = dict(line.split("=", 1) for line in content.splitlines())
            self.assertEqual(
                len(base64.urlsafe_b64decode(values["SESSION_ENCRYPTION_KEY"])), 32
            )
            with self.assertRaises(FileExistsError):
                save("app.example.org", data, target)
            self.assertEqual(target.read_text(), content)
            with self.assertRaises(ValueError):
                save("app.example.org", {**data, "slug": "bad\nEXTRA=yes"}, target)

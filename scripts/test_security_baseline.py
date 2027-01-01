"""Run with unittest discovery. All HTTP and package reports are fixtures."""

import io
import json
import unittest
from contextlib import redirect_stdout
from unittest.mock import MagicMock, patch

import yaml

import security_baseline as guard


class SecurityBaselineTests(unittest.TestCase):
    def test_open_beta_and_inline_secret_do_not_pass(self):
        for name in ("WONEY_BETA_SIGNUPS_ENABLED", "WONEY_DATA_ENCRYPTION_KEY", "WONEY_CORS_ORIGINS"):
            with self.subTest(name=name):
                spec = yaml.safe_load((guard.ROOT / "render.yaml").read_text(encoding="utf-8"))
                rows = spec["services"][0]["envVars"]
                next(row for row in rows if row["key"] == name)["value"] = "unsafe-fixture"
                with self.assertRaises(guard.PolicyError) as error:
                    guard.check_render(spec)
                self.assertNotIn("unsafe-fixture", str(error.exception))

    def test_disabled_tls_bank_defaults_and_sensitive_logs(self):
        for code in ("client.get(url, verify=False)", 'plaid_rollout: str = "live"',
                     "logger.warning('failure %s', access_token)"):
            with self.subTest(code=code), self.assertRaises(guard.PolicyError):
                guard.check_server(code)

    def test_unknown_public_environment_variable(self):
        with self.assertRaises(guard.PolicyError):
            guard.check_client("process.env.NEXT_PUBLIC_PRIVATE_SETTING")

    @patch("security_baseline.build_opener")
    def test_no_health_redirects_and_flag_drift_fails_closed(self, opener):
        self.assertIsNone(guard.NoRedirect().redirect_request())
        response = opener.return_value.open.return_value.__enter__.return_value
        response.status = 200
        response.headers = {"X-Content-Type-Options": "nosniff", "X-Frame-Options": "DENY"}
        response.read.return_value = json.dumps(guard.CLOSED)
        with redirect_stdout(io.StringIO()):
            guard.health()
        opener.return_value.open.assert_called_once_with(guard.API + "/healthz", timeout=100)
        for value in (True, None, 0):
            response.read.return_value = json.dumps(dict(guard.CLOSED, bank_linking_enabled=value))
            with self.assertRaises(guard.PolicyError):
                guard.health()

    @patch("security_baseline.subprocess.run")
    def test_advisory_warning_excludes_raw_responses(self, run):
        run.side_effect = [
            MagicMock(returncode=1, stdout=json.dumps({
                "auditReportVersion": 2, "vulnerabilities": {"example-js": {"title": "private detail"}},
            })),
            MagicMock(returncode=1, stdout=json.dumps({"dependencies": [
                {"name": "example-py", "vulns": [{"description": "private detail"}]},
            ]})),
        ]
        output = io.StringIO()
        with redirect_stdout(output), patch("security_baseline.shutil.which", return_value="npm"):
            self.assertTrue(guard.dependencies())
        self.assertIn("example-js", output.getvalue())
        self.assertIn("example-py", output.getvalue())
        self.assertNotIn("private detail", output.getvalue())
        self.assertIn("--ignore-scripts", run.call_args_list[0].args[0])
        self.assertIn("--disable-pip", run.call_args_list[1].args[0])

    @patch("security_baseline.subprocess.run")
    def test_advisory_service_error_is_not_a_clean_result(self, run):
        run.return_value = MagicMock(returncode=1, stdout=json.dumps({"error": "unavailable"}))
        with self.assertRaises(guard.PolicyError):
            guard.report("npm", ["npm"])

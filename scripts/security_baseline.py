"""Read-only deployment checks. Never include source, HTTP bodies or tool logs in output."""

import argparse
import ast
import json
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from urllib.request import HTTPRedirectHandler, build_opener

import yaml

ROOT = Path(__file__).resolve().parents[1]
WEB = "https://woneyai.vercel.app"
API = "https://woney-api.onrender.com"
PUBLIC_ENV = {"EXPO_PUBLIC_API_URL": API, "EXPO_PUBLIC_WEB_URL": WEB}
CLOSED = {
    "status": "ok",
    "database": "up",
    "database_mode": "neon",
    "database_paused": False,
    "private_beta": True,
    "bank_linking_enabled": False,
    "plaid_mode": "disabled",
    "flinks_mode": "disabled",
    "snaptrade_mode": "disabled",
    "statements_enabled": False,
    "email_signup_available": False,
    "llm_privacy_strict": True,
}


class PolicyError(Exception):
    """Only static diagnostic messages are safe to render in the job log."""


def check(condition, message):
    if not condition:
        raise PolicyError(message)


def check_render(spec):
    service, = spec["services"]
    check(service["name"] == "woney-api" and service["runtime"] == "docker"
          and service["healthCheckPath"] == "/healthz" and service["plan"] == "free",
          "Review Render service, health route or plan.")
    env = {row["key"]: row for row in service["envVars"]}
    check(len(env) == len(service["envVars"]), "Duplicate Render environment setting.")
    expected = {
        "WONEY_ENV": "production", "WONEY_DATABASE_MODE": "neon",
        "WONEY_CORS_ORIGINS": WEB, "WONEY_PUBLIC_APP_URL": WEB,
        "WONEY_OAUTH_REDIRECT_URI": WEB + "/login/oauth/callback",
        "WONEY_BETA_SIGNUPS_ENABLED": "false", "WONEY_BETA_STATEMENTS_ENABLED": "false",
    }
    for key, value in expected.items():
        check(env.get(key, {}).get("value") == value, "Review Render's " + key + ".")
    for key in ("WONEY_PLAID_ROLLOUT", "WONEY_FLINKS_ROLLOUT"):
        check(key not in env or env[key].get("value") == "disabled",
              "Bank activation requires a separate review.")
    for key in ("WONEY_NEON_DATABASE_URL", "WONEY_JWT_SECRET", "WONEY_DATA_ENCRYPTION_KEY",
                "WONEY_OPS_TOKEN", "WONEY_BREVO_API_KEY"):
        check(key in env, "Missing Render secret reference.")
    for key, row in env.items():
        if re.search(r"(_KEY|_SECRET|_TOKEN|_DATABASE_URL|_PASSWORD|_PLAID_CLIENT_ID)$", key):
            check(row.get("sync") is False and "value" not in row,
                  "Keep credentials out of Render Blueprint values.")


def check_server(source):
    for node in ast.walk(ast.parse(source)):
        if isinstance(node, ast.Call):
            for arg in node.keywords:
                if arg.arg == "verify" and isinstance(arg.value, ast.Constant):
                    check(arg.value.value is not False, "TLS certificate verification disabled.")
            if isinstance(node.func, ast.Attribute) and node.func.attr in {
                "debug", "info", "warning", "error", "exception", "critical"
            }:
                names = {part.id for part in ast.walk(node) if isinstance(part, ast.Name)}
                check(names.isdisjoint({"access_token", "public_token", "link_token",
                                        "refresh_token", "plaid_secret", "password"}),
                      "Remove sensitive values from application logging.")
        elif isinstance(node, ast.AnnAssign) and isinstance(node.target, ast.Name):
            if node.target.id in {"plaid_rollout", "flinks_rollout"}:
                check(isinstance(node.value, ast.Constant) and node.value.value == "disabled",
                      "Bank rollout must default to disabled.")


def check_client(source):
    names = set(re.findall(r"\b(?:EXPO|NEXT)_PUBLIC_[A-Z_0-9]+", source))
    check(names <= set(PUBLIC_ENV) | {"NEXT_PUBLIC_API_URL"},
          "Review any additional client-visible environment variables.")


def baseline():
    read = lambda name: (ROOT / name).read_text(encoding="utf-8")
    check_render(yaml.safe_load(read("render.yaml")))
    profiles = json.loads(read("apps/mobile/eas.json"))["build"]
    for profile in ("preview", "production"):
        check(profiles[profile]["env"] == PUBLIC_ENV, "Review Expo's public deployment settings.")
    vercel = json.loads(read("vercel.json"))
    check(vercel["framework"] == "nextjs" and vercel["outputDirectory"] == "apps/web/.next"
          and not {"env", "build", "rewrites", "redirects"}.intersection(vercel),
          "Review Vercel build output, environment or routing changes.")
    excluded = set(read("backend/.dockerignore").splitlines())
    check({".env*", "**/.env*"}.issubset(excluded), "Exclude environment files from Docker builds.")
    for path in (ROOT / "backend/app").rglob("*.py"):
        check_server(read(path))
    for folder in ("apps/web/src", "apps/mobile/src", "packages/api-client/src"):
        for path in (ROOT / folder).rglob("*.ts*"):
            check_client(read(path))
    check_client(read("apps/mobile/App.tsx"))
    check_client(read("apps/web/next.config.ts"))
    print("Checked application safeguards and Render, Vercel and Expo settings.")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def health():
    # No authentication, customer records, writes or provider calls. Fixed destination only.
    with build_opener(NoRedirect()).open(API + "/healthz", timeout=100) as response:
        check(response.status == 200, "Woney readiness unavailable.")
        check(response.headers.get("X-Content-Type-Options") == "nosniff"
              and response.headers.get("X-Frame-Options") == "DENY",
              "Review API security headers.")
        actual = json.loads(response.read(16384))
    for name, expected in CLOSED.items():
        value = actual.get(name)
        check(type(value) is type(expected) and value == expected, "Review Woney health flag " + name + ".")
    print("Published API passed the closed beta checks.")


def report(ecosystem, command):
    result = subprocess.run(command, capture_output=True, timeout=240, cwd=ROOT)
    check(result.returncode in (0, 1), "Dependency audit could not run.")
    data = json.loads(result.stdout)
    if ecosystem == "npm":
        check(data.get("auditReportVersion") == 2 and "error" not in data,
              "npm audit returned an incomplete report.")
        packages = data["vulnerabilities"].keys()
    else:
        rows = data["dependencies"]
        check(rows and all("vulns" in dep for dep in rows), "Incomplete Python dependency report.")
        packages = {dep["name"] for dep in rows if dep["vulns"]}
    if not packages:
        check(result.returncode == 0, "Dependency audit did not complete.")
        print(ecosystem + " returned no advisories in scope.")
        return
    safe = sorted(p for p in packages if re.fullmatch(r"(?:@[\w.-]+/)?[\w.-]{1,100}", p))
    # Visible warning on changes. The scheduled review also fails to notify the owner.
    print(f"::warning::{ecosystem} reports {len(packages)} affected packages. Review "
          + ", ".join(safe[:12]) + " and rerun the dependency check after updates.")
    return True


def dependencies():
    # Audit lockfile metadata only and never execute installation scripts or untrusted
    # requirement directives. The backend pins direct packages, not the transitive graph.
    npm = shutil.which("npm")
    check(npm, "npm is required.")
    found = report("npm", [npm, "audit", "--json", "--ignore-scripts", "--package-lock-only",
                           "--registry=https://registry.npmjs.org/"])
    lines = (ROOT / "backend/requirements.txt").read_text(encoding="utf-8").splitlines()
    with tempfile.TemporaryDirectory() as tmp:
        pins = Path(tmp) / "pins.txt"
        clean = []
        for line in lines:
            if not line.strip() or line.lstrip().startswith("#"):
                continue
            match = re.fullmatch(r"([\w.-]+)(?:\[[\w.,-]+\])?==([\w.+-]+)", line.strip())
            check(match, "Expected exact package pins in backend requirements.")
            clean.append("==".join(match.groups()))
        pins.write_text("\n".join(clean) + "\n", encoding="utf-8")
        python = report("Python", [sys.executable, "-m", "pip_audit", "--disable-pip", "--no-deps",
                                   "--strict", "--format=json", "-r", str(pins)])
    return found or python


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("task", nargs="?", default="baseline", choices=["baseline", "health", "dependencies"])
    parser.add_argument("--fail-on-advisory", action="store_true")
    args = parser.parse_args()
    try:
        findings = {"baseline": baseline, "health": health, "dependencies": dependencies}[args.task]()
    except Exception as error:
        # Third-party errors can quote request bodies, configuration or source lines.
        message = str(error) if isinstance(error, PolicyError) else type(error).__name__
        sys.exit(f"{args.task} failed. {message}")
    if findings and args.fail_on_advisory:
        sys.exit("Dependency advisories require review.")

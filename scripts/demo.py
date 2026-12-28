"""Manage only the isolated marketplace-demo Compose project (Python 3.10+)."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import secrets
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "compose.demo.yaml"
PRIVATE = ROOT / ".local" / "demo"
ENV_FILE = PRIVATE / ".env"
PROJECT = "marketplace-demo"
SERVICES = {"db", "migrate", "seed", "api", "web", "mailpit"}
VOLUMES = {f"{PROJECT}_{name}" for name in ("demo-db", "demo-uploads", "demo-state")}
DEFAULTS = {"DEMO_WEB_PORT": "18088", "DEMO_API_PORT": "14008", "DEMO_MAILPIT_PORT": "18028"}
SECRET_KEYS = ("DEMO_OWNER_PASSWORD", "DEMO_RUNTIME_PASSWORD", "DEMO_JWT_SECRET", "DEMO_ACCOUNT_PASSWORD")


def environment(create: bool) -> dict[str, str]:
    if not ENV_FILE.exists():
        if not create:
            raise RuntimeError("No local demo configuration. Run start first.")
        PRIVATE.mkdir(parents=True, exist_ok=True)
        values = {**DEFAULTS, **{key: secrets.token_hex(32) for key in SECRET_KEYS}}
        with ENV_FILE.open("x", encoding="utf-8", newline="\n") as file:
            file.write("".join(f"{key}={value}\n" for key, value in values.items()))
        if os.name != "nt":
            ENV_FILE.chmod(0o600)
    values = {}
    for line in ENV_FILE.read_text(encoding="utf-8").splitlines():
        if line.strip() and not line.lstrip().startswith("#"):
            key, separator, value = line.partition("=")
            if not separator or key not in {*DEFAULTS, *SECRET_KEYS} or key in values:
                raise RuntimeError("Unexpected or duplicate key in private demo env.")
            values[key] = value
    for key in SECRET_KEYS:
        if len(values.get(key, "")) != 64 or any(ch not in "abcdef0123456789" for ch in values.get(key, "")):
            raise RuntimeError("Demo secrets must be independently generated 64-character hex values.")
    if len({values[key] for key in SECRET_KEYS}) != len(SECRET_KEYS):
        raise RuntimeError("Demo credentials must be separate.")
    ports = [int(values.get(key, default)) for key, default in DEFAULTS.items()]
    if any(port < 1024 or port > 65535 or port in {8088, 4008, 5548, 8028} for port in ports) or len(set(ports)) != len(ports):
        raise RuntimeError("Use distinct unprivileged demo ports, separate from the primary project.")
    # Shell DEMO_* overrides must not silently select a different target or secret.
    return {**{key: value for key, value in os.environ.items() if not key.startswith("DEMO_")}, **DEFAULTS, **values}


def docker(args: list[str], env: dict[str, str], capture: bool = False) -> str:
    result = subprocess.run(["docker", *args], cwd=ROOT, env=env, text=True, encoding="utf-8", errors="replace",
                            stdout=subprocess.PIPE if capture else None, stderr=subprocess.PIPE if capture else None)
    if result.returncode:
        # Captured config/inspect stderr can contain configuration values; don't echo it.
        raise RuntimeError(f"Docker command failed (exit {result.returncode}); private configuration was not printed.")
    return result.stdout or ""


def compose(args: list[str], env: dict[str, str], capture: bool = False) -> str:
    return docker(["compose", "--project-directory", str(ROOT), "--env-file", str(ENV_FILE),
                   "-f", str(CONFIG), "-p", PROJECT, *args], env, capture)


def validate_config(config: dict) -> None:
    if config.get("name") != PROJECT or set(config.get("services", {})) != SERVICES:
        raise RuntimeError("Unexpected demo Compose project/services.")
    if {value.get("name") for value in config.get("volumes", {}).values()} != VOLUMES:
        raise RuntimeError("Demo volume names are not the isolated allowlist.")
    if any(value.get("external") for value in config.get("volumes", {}).values()):
        raise RuntimeError("External demo volumes are forbidden.")
    networks = config.get("networks", {})
    if set(networks) != {"default"} or networks["default"].get("name") != PROJECT + "_default" or networks["default"].get("external"):
        raise RuntimeError("Only the dedicated demo network is allowed.")
    for service in config["services"].values():
        if service.get("container_name") or service.get("network_mode") or service.get("privileged"):
            raise RuntimeError("Unexpected demo container override.")
        if any(mount.get("type") != "volume" or mount.get("source") not in {"demo-db", "demo-uploads", "demo-state"}
               for mount in service.get("volumes", [])):
            raise RuntimeError("Only named demo data volumes are allowed.")
        if any(port.get("host_ip") != "127.0.0.1" for port in service.get("ports", [])):
            raise RuntimeError("Demo ports must bind to loopback.")
        if set(service.get("networks", {})) - {"default"}:
            raise RuntimeError("A demo service cannot join another project's network.")
    db = config["services"]["db"]["environment"]
    if db.get("POSTGRES_DB") != "marketplace_demo" or db.get("POSTGRES_USER") != "marketplace_demo_owner":
        raise RuntimeError("Unexpected demo database identity.")


def check_owned_resources(env: dict[str, str]) -> None:
    ids = docker(["ps", "-aq", "--filter", f"label=com.docker.compose.project={PROJECT}"], env, True).split()
    if ids:
        for item in json.loads(docker(["inspect", *ids], env, True)):
            labels = item["Config"].get("Labels") or {}
            config_path = labels.get("com.docker.compose.project.config_files", "")
            if labels.get("com.docker.compose.service") not in SERVICES or Path(config_path).resolve() != CONFIG.resolve():
                raise RuntimeError("Existing demo-labelled container belongs to another configuration; refusing to alter it.")
            if any(mount.get("Type") == "bind" or mount.get("Type") == "volume" and mount.get("Name") not in VOLUMES
                   for mount in item.get("Mounts", [])):
                raise RuntimeError("Existing demo container has unexpected storage.")
    existing = set(docker(["volume", "ls", "--format", "{{.Name}}"], env, True).splitlines())
    for name in VOLUMES & existing:
        value = json.loads(docker(["volume", "inspect", name], env, True))[0]
        labels = value.get("Labels") or {}
        if labels.get("com.docker.compose.project") != PROJECT or labels.get("com.docker.compose.volume") != name.removeprefix(PROJECT + "_"):
            raise RuntimeError("Refusing to reuse/delete a volume without the exact demo ownership labels.")
    # Unknown resources with the same project label must not be swept up by reset.
    labelled = set(docker(["volume", "ls", "--filter", f"label=com.docker.compose.project={PROJECT}", "--format", "{{.Name}}"], env, True).splitlines())
    if labelled - VOLUMES:
        raise RuntimeError("Unknown volumes carry the demo project label; refusing reset/reuse.")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["start", "verify", "stop", "reset", "status"])
    parser.add_argument("--skip-build", action="store_true", help="Use existing demo images; only after a successful local build.")
    args = parser.parse_args()
    env = environment(args.action == "start")
    validate_config(json.loads(compose(["--profile", "tools", "config", "--format", "json"], env, True)))
    check_owned_resources(env)
    if args.action == "reset":
        compose(["--profile", "tools", "down", "--volumes"], env)
        print("Only the isolated demo project/data volumes were removed. Private demo configuration is retained.")
    elif args.action == "stop":
        compose(["stop"], env)
    elif args.action == "status":
        compose(["ps", "-a"], env)
    elif args.action == "verify":
        compose(["run", "--no-deps", "--rm", "seed", "npx", "tsx", "scripts/public-catalog.mjs", "verify"], env)
    else:
        if not args.skip_build:
            compose(["build", "migrate", "web"], env)
        # No interactive API/background workers may race the reference snapshot.
        compose(["stop", "api", "web"], env)
        compose(["run", "--rm", "seed"], env)
        compose(["up", "-d", "--wait", "api", "web"], env)
        print(f"Demo ready at http://127.0.0.1:{env['DEMO_WEB_PORT']}. Account password: private {ENV_FILE} (not printed).")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, ValueError, OSError) as error:
        print(f"Demo operation stopped: {error}", file=sys.stderr)
        sys.exit(1)

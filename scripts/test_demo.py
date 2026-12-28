"""Offline tests for the isolation checks; no Docker commands or DB writes."""
import importlib.util
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("demo", Path(__file__).with_name("demo.py"))
demo = importlib.util.module_from_spec(spec)
spec.loader.exec_module(demo)


def config():
    return {"name": demo.PROJECT, "services": {name: {"networks": {"default": None}, "environment": {
        "POSTGRES_DB": "marketplace_demo", "POSTGRES_USER": "marketplace_demo_owner"}} for name in demo.SERVICES},
        "volumes": {name: {"name": demo.PROJECT + "_" + name} for name in ("demo-db", "demo-uploads", "demo-state")},
        "networks": {"default": {"name": demo.PROJECT + "_default"}}}


class IsolationTests(unittest.TestCase):
    def test_config_allows_only_isolated_resources(self):
        demo.validate_config(config())
        bad = []
        value = config(); value["name"] = "marketplace-v1"; bad.append(value)
        value = config(); value["volumes"]["demo-db"]["name"] = "marketplace-v1_marketplace-db"; bad.append(value)
        value = config(); value["volumes"]["demo-db"]["external"] = True; bad.append(value)
        value = config(); value["services"]["seed"]["volumes"] = [{"type": "bind", "source": "/"}]; bad.append(value)
        value = config(); value["services"]["web"]["ports"] = [{"host_ip": "0.0.0.0"}]; bad.append(value)
        value = config(); value["services"]["db"]["environment"]["POSTGRES_DB"] = "marketplace"; bad.append(value)
        value = config(); value["networks"]["default"]["name"] = "marketplace-v1_default"; bad.append(value)
        value = config(); value["networks"]["default"]["external"] = True; bad.append(value)
        for value in bad:
            with self.assertRaises(RuntimeError):
                demo.validate_config(value)

    def test_private_configuration_preserves_secrets_and_rejects_drift(self):
        temporary_root = demo.ROOT / ".local"
        temporary_root.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(prefix="demo-guard-test-", dir=temporary_root) as directory:
            root = Path(directory)
            self.assertTrue(root.resolve().is_relative_to(temporary_root.resolve()))
            with patch.object(demo, "PRIVATE", root), patch.object(demo, "ENV_FILE", root / ".env"):
                first = demo.environment(True)
                saved = (root / ".env").read_bytes()
                with patch.dict(demo.os.environ, {"DEMO_OWNER_PASSWORD": "malicious-shell-override"}):
                    second = demo.environment(False)
                self.assertEqual(first["DEMO_OWNER_PASSWORD"], second["DEMO_OWNER_PASSWORD"])
                self.assertEqual(saved, (root / ".env").read_bytes())
                self.assertEqual(len({first[key] for key in demo.SECRET_KEYS}), 4)
                with (root / ".env").open("a", encoding="utf-8") as file:
                    file.write("DATABASE_URL=primary\n")
                with self.assertRaises(RuntimeError):
                    demo.environment(False)

    def test_foreign_resource_labels_stop_before_mutation(self):
        def response(args, env, capture=False):
            self.assertTrue(capture)
            if args[:2] == ["ps", "-aq"]:
                return "foreign-id\n"
            if args[0] == "inspect":
                return demo.json.dumps([{"Config": {"Labels": {"com.docker.compose.service": "db",
                    "com.docker.compose.project.config_files": str(demo.ROOT / "compose.yaml")}}, "Mounts": []}])
            self.fail("Unexpected command after a conflicting container")
        with patch.object(demo, "docker", side_effect=response):
            with self.assertRaises(RuntimeError):
                demo.check_owned_resources({})


if __name__ == "__main__":
    unittest.main()

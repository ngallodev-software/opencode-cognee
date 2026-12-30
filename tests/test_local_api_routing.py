import importlib.util
import os
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
HOOKS = ROOT / "hooks"
sys.path.insert(0, str(HOOKS))

import _plugin_common as plugin_common
from _plugin_common import _local_api_url, http_api_ready
from config import is_cloud_mode, load_config
spec = importlib.util.spec_from_file_location(
    "cognee_session_start_hook", HOOKS / "session-start.py"
)
session_start = importlib.util.module_from_spec(spec)
spec.loader.exec_module(session_start)
_auto_capture_disabled = session_start._auto_capture_disabled
_idle_watcher_disabled = session_start._idle_watcher_disabled
sync_spec = importlib.util.spec_from_file_location(
    "cognee_sync_session_hook", HOOKS / "sync-session-to-graph.py"
)
sync_session = importlib.util.module_from_spec(sync_spec)
sync_spec.loader.exec_module(sync_session)


class LocalApiRoutingTests(unittest.TestCase):
    def test_keyless_local_loopback_api_is_ready_without_authentication(self):
        with patch.dict(
            os.environ, {"COGNEE_CLAUDE_BACKEND": "local"}, clear=True
        ):
            with patch.object(
                plugin_common,
                "resolved_http_endpoint_auth",
                return_value=("http://127.0.0.1:8002", ""),
            ):
                self.assertTrue(http_api_ready())

    def test_keyless_api_is_not_ready_for_cloud_or_non_loopback(self):
        cases = (
            ("cloud", "http://127.0.0.1:8002"),
            ("local", "https://cognee.example"),
            ("local", ""),
        )
        for backend, service_url in cases:
            with self.subTest(backend=backend, service_url=service_url):
                with patch.dict(
                    os.environ, {"COGNEE_CLAUDE_BACKEND": backend}, clear=True
                ):
                    with patch.object(
                        plugin_common,
                        "resolved_http_endpoint_auth",
                        return_value=(service_url, ""),
                    ):
                        self.assertFalse(http_api_ready())

    def test_api_key_keeps_credential_backed_remote_api_ready(self):
        with patch.dict(
            os.environ, {"COGNEE_CLAUDE_BACKEND": "cloud"}, clear=True
        ):
            with patch.object(
                plugin_common,
                "resolved_http_endpoint_auth",
                return_value=("https://cognee.example", "unit-test-key"),
            ):
                self.assertTrue(http_api_ready())

    def test_keyless_sync_skips_authenticated_identity_lookups(self):
        with patch.dict(os.environ, {}, clear=True):
            with patch.object(sync_session, "get_session_key", return_value="host-session"):
                with patch.object(sync_session, "set_session_key", return_value="host-session"):
                    with patch.object(
                        sync_session,
                        "resolved_http_endpoint_auth",
                        return_value=("http://127.0.0.1:8002", ""),
                    ):
                        with patch.object(sync_session, "load_resolved", return_value={}) as load:
                            with patch.object(sync_session, "hook_log"):
                                with patch.object(
                                    sync_session, "load_config", return_value={"dataset": "smoke"}
                                ):
                                    with patch.object(
                                        sync_session, "get_session_id", return_value="fallback-session"
                                    ):
                                        with patch.object(
                                            sync_session, "get_dataset", return_value="smoke"
                                        ):
                                            sync_session._load_resolved()
            load.assert_called_once_with(session_key="host-session", identity=False)

    def test_credential_backed_sync_keeps_identity_lookup(self):
        with patch.dict(os.environ, {}, clear=True):
            with patch.object(sync_session, "get_session_key", return_value="host-session"):
                with patch.object(sync_session, "set_session_key", return_value="host-session"):
                    with patch.object(
                        sync_session,
                        "resolved_http_endpoint_auth",
                        return_value=("https://cognee.example", "unit-test-key"),
                    ):
                        with patch.object(sync_session, "load_resolved", return_value={}) as load:
                            with patch.object(sync_session, "hook_log"):
                                with patch.object(
                                    sync_session, "load_config", return_value={"dataset": "smoke"}
                                ):
                                    with patch.object(
                                        sync_session, "get_session_id", return_value="fallback-session"
                                    ):
                                        with patch.object(
                                            sync_session, "get_dataset", return_value="smoke"
                                        ):
                                            sync_session._load_resolved()
            load.assert_called_once_with(session_key="host-session", identity=True)

    def test_load_resolved_skips_identity_probes_without_api_key(self):
        with patch.object(plugin_common, "get_session_key", return_value=""):
            with patch.object(plugin_common, "resolve_cognee_session_id", return_value=""):
                with patch.object(plugin_common, "resolve_active_dataset", return_value="agent_sessions"):
                    with patch.object(plugin_common, "resolve_active_dataset_ids", return_value=("", [])):
                        with patch.object(plugin_common, "resolve_conn_uuid", return_value=""):
                            with patch.object(plugin_common, "_local_api_url", return_value="http://127.0.0.1:8002"):
                                with patch.object(plugin_common, "_api_key", return_value=""):
                                    with patch.object(plugin_common, "_json_http_request") as request:
                                        resolved = plugin_common.load_resolved()
        self.assertEqual(resolved["base_url"], "http://127.0.0.1:8002")
        self.assertEqual(resolved["dataset"], "agent_sessions")
        self.assertNotIn("user_id", resolved)
        request.assert_not_called()

    def test_load_resolved_keeps_identity_discovery_when_api_key_exists(self):
        with patch.object(plugin_common, "get_session_key", return_value=""):
            with patch.object(plugin_common, "resolve_cognee_session_id", return_value=""):
                with patch.object(plugin_common, "resolve_active_dataset", return_value="agent_sessions"):
                    with patch.object(plugin_common, "resolve_active_dataset_ids", return_value=("", [])):
                        with patch.object(plugin_common, "resolve_conn_uuid", return_value=""):
                            with patch.object(plugin_common, "_local_api_url", return_value="https://cognee.example"):
                                with patch.object(plugin_common, "_api_key", return_value="unit-test-key"):
                                    with patch.object(
                                        plugin_common,
                                        "_json_http_request",
                                        side_effect=[{}, {"id": "test-user"}],
                                    ) as request:
                                        resolved = plugin_common.load_resolved()
        self.assertEqual(resolved.get("user_id"), "test-user")
        self.assertEqual(request.call_args_list[0].args[0], "/api/v1/agents/connections/me")
        self.assertEqual(request.call_args_list[1].args[0], "/api/v1/users/me")

    def test_keyless_local_dataset_listing_skips_authenticated_identity_lookups(self):
        with patch.object(plugin_common, "list_readable_datasets", return_value=[
            {"id": "dataset-1", "name": "agent_sessions", "owner_id": "default"}
        ]):
            with patch.object(plugin_common, "_api_key", return_value=""):
                with patch.object(plugin_common, "_local_api_url", return_value="http://127.0.0.1:8002"):
                    with patch.object(plugin_common, "_json_http_request") as request:
                        result = plugin_common.list_writable_datasets()
        self.assertEqual(result["user_id"], "")
        self.assertEqual(result["datasets"][0]["name"], "agent_sessions")
        self.assertIsNone(result["datasets"][0]["writable"])
        self.assertFalse(result["filtered"])
        request.assert_not_called()

    def test_plugin_specific_cloud_switch_overrides_shared_local_switch(self):
        with patch.dict(
            os.environ,
            {
                "COGNEE_BACKEND": "local",
                "COGNEE_CLAUDE_BACKEND": "cloud",
            },
            clear=True,
        ):
            config = load_config()
        self.assertEqual(config["_forced_backend"], "cloud")
        self.assertTrue(is_cloud_mode(config))
    def test_local_api_url_precedes_shared_base_url(self):
        with patch.dict(
            os.environ,
            {
                "COGNEE_LOCAL_API_URL": "http://127.0.0.1:8002",
                "COGNEE_BASE_URL": "https://cloud.example",
            },
            clear=True,
        ):
            self.assertEqual(_local_api_url(), "http://127.0.0.1:8002")

    def test_session_start_health_checks_use_the_configured_local_api_url(self):
        with patch.dict(
            os.environ,
            {"COGNEE_LOCAL_API_URL": "http://127.0.0.1:8002", "USERPROFILE": str(Path.home()), "HOME": str(Path.home())},
            clear=True,
        ):
            local_spec = importlib.util.spec_from_file_location(
                "cognee_session_start_local_url_test", HOOKS / "session-start.py"
            )
            local_module = importlib.util.module_from_spec(local_spec)
            local_spec.loader.exec_module(local_module)
        self.assertEqual(local_module._LOCAL_SERVICE_URL, "http://127.0.0.1:8002")
        self.assertEqual(local_module._HEALTH_URL, "http://127.0.0.1:8002/health")
    def test_forced_local_backend_wins_over_base_url_and_api_key(self):
        with patch.dict(
            os.environ,
            {
                "COGNEE_BACKEND": "local",
                "COGNEE_BASE_URL": "https://cloud.example",
                "COGNEE_API_KEY": "not-a-real-key",
            },
            clear=True,
        ):
            config = load_config()
        self.assertEqual(config["_forced_backend"], "local")
        self.assertEqual(config["base_url"], "")
        self.assertEqual(config["api_key"], "")
        self.assertFalse(is_cloud_mode(config))

    def test_forced_cloud_backend_remains_cloud_without_credentials(self):
        with patch.dict(os.environ, {"COGNEE_BACKEND": "cloud"}, clear=True):
            config = load_config()
        self.assertEqual(config["_forced_backend"], "cloud")
        self.assertTrue(is_cloud_mode(config))

    def test_capture_disabled_helper_recognizes_false_values(self):
        for value in ("0", "false", "no", "off"):
            with self.subTest(value=value), patch.dict(
                os.environ, {"COGNEE_AUTO_CAPTURE": value}, clear=True
            ):
                self.assertTrue(_auto_capture_disabled())

    def test_idle_watcher_is_disabled_when_capture_is_disabled(self):
        with patch.dict(os.environ, {"COGNEE_AUTO_CAPTURE": "0"}, clear=True):
            self.assertTrue(_idle_watcher_disabled())

    def test_idle_watcher_remains_enabled_by_default(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertFalse(_idle_watcher_disabled())

    def test_opencode_runtime_skips_claude_pid_resolution_and_exit_watcher(self):
        with patch.dict(os.environ, {"COGNEE_HOST_RUNTIME": "opencode"}, clear=True):
            with patch.object(
                session_start,
                "_find_claude_parent_pid",
                side_effect=AssertionError("OpenCode must not resolve a Claude PID"),
            ):
                self.assertEqual(session_start._host_pid_for_launch(), 0)
                self.assertFalse(session_start._should_spawn_exit_watcher())

    def test_other_hook_hosts_keep_their_existing_exit_watcher_behavior(self):
        with patch.dict(os.environ, {"COGNEE_HOST_RUNTIME": "claude"}, clear=True):
            with patch.object(session_start, "_find_claude_parent_pid", return_value=1234) as find_pid:
                self.assertEqual(session_start._host_pid_for_launch(), 1234)
                self.assertTrue(session_start._should_spawn_exit_watcher())
                find_pid.assert_called_once()

    def test_exit_watcher_is_not_started_when_capture_is_disabled(self):
        with patch.dict(os.environ, {"COGNEE_AUTO_CAPTURE": "0"}):
            with patch.object(session_start, "hook_log") as log:
                with patch.object(
                    session_start.subprocess,
                    "Popen",
                    side_effect=AssertionError("watcher must not be spawned"),
                ):
                    session_start._spawn_exit_watcher("test-session", "test_dataset")
        log.assert_called_once_with(
            "exit_watcher_skipped_capture_disabled",
            {"session_id": "test-session", "dataset": "test_dataset"},
        )


if __name__ == "__main__":
    unittest.main()

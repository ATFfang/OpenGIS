from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
import unittest

from opengis_backend.operations.store import OperationError, OperationStore


ENTRY = """import argparse, json
from pathlib import Path
parser = argparse.ArgumentParser()
parser.add_argument('--input')
parser.add_argument('--output')
args = parser.parse_args()
params = json.loads(Path(args.input).read_text())['params']
"""
WRITE = "Path(args.output).write_text(json.dumps({'success': True, 'value': params['value']}))\n"


class OperationContractTests(unittest.TestCase):
    def test_validation_tracks_executed_revision_and_checked_output(self):
        with TemporaryDirectory() as workspace:
            store = OperationStore.from_workspace(workspace)
            store.create(operation_id="probe", name="Probe", description="", code=ENTRY + WRITE,
                         input_schema={"required": ["value"], "properties": {"value": {"type": "integer"}}},
                         output_schema={"required": ["value"]})
            self.assertFalse(store.validate_contract("probe", params={"value": "1"})["ok"])
            self.assertEqual(store.run("probe", {"value": 1})["output"]["value"], 1)
            self.assertEqual(store.load("probe")["status"], "validated")
            store.update("probe", code=ENTRY)
            self.assertEqual(store.load("probe")["status"], "draft")
            with self.assertRaisesRegex(OperationError, "did not write output.json"):
                store.run("probe", {"value": 1})
            self.assertEqual(store.load("probe")["status"], "failed")
            store.update("probe", code=ENTRY + "Path(args.output).write_text('{\"success\": true}')")
            with self.assertRaisesRegex(OperationError, "required property"):
                store.run("probe", {"value": 1})

    def test_cancel_and_plain_script_promotion(self):
        with TemporaryDirectory() as workspace:
            store = OperationStore.from_workspace(workspace)
            Path(workspace, "raw.py").write_text("print(1)")
            with self.assertRaisesRegex(OperationError, "JSON protocol"):
                store.promote_script(script_path="raw.py")
            self.assertFalse((store.root / "raw").exists())
            store.create(operation_id="probe", name="Probe", description="", code=ENTRY + WRITE)
            cancel = Event()
            cancel.set()
            with self.assertRaisesRegex(OperationError, "cancelled"):
                store.run("probe", {"value": 1}, cancel_event=cancel)
            records = list((store.root / "probe" / "runs").glob("*/run.json"))
            self.assertEqual(len(records), 1)


    def test_preferences_are_workspace_defaults_and_exclude_run_paths(self):
        with TemporaryDirectory() as workspace, TemporaryDirectory() as other_workspace:
            store = OperationStore.from_workspace(workspace)
            definition = store.load("advanced_clustering")
            self.assertEqual(set(definition["preference_fields"]), {"method"})
            with self.assertRaisesRegex(OperationError, "Invalid toolbox preference"):
                store.save_preferences("advanced_clustering", {"output_dir": "results"}, "")
            saved = store.save_preferences("advanced_clustering", {"method": "optics"}, "Explain the clusters")
            self.assertEqual(store.load("advanced_clustering")["user_preferences"], saved)
            self.assertFalse(OperationStore.from_workspace(other_workspace)
                             .load("advanced_clustering")["user_preferences"]["choices"])

            # Use a lightweight workspace override to inspect the exact parameters
            # that the operation receives without loading a GIS dataset.
            store.copy_to_workspace("advanced_clustering")
            store.update("advanced_clustering", code=ENTRY + """
Path(args.output).write_text(json.dumps({'success': True, 'method': params['method']}))
""", input_schema={"properties": {"method": {"enum": ["optics", "dbscan"]}}})
            self.assertEqual(store.run("advanced_clustering", {})["output"]["method"], "optics")
            self.assertEqual(store.run("advanced_clustering", {"method": "dbscan"})["output"]["method"], "dbscan")
            store.save_preferences("advanced_clustering", {}, "")
            self.assertEqual(store.load("advanced_clustering")["user_preferences"], {"choices": {}, "prompt": ""})

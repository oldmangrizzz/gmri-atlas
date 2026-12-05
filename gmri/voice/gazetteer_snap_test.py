#!/usr/bin/env python3
"""Snap spoken Cook Children's forms to the main Fort Worth campus."""
import unittest
from pathlib import Path
from gazetteer_snap import Gazetteer

CORE = Path(__file__).resolve().parents[1] / "data" / "dfw-gazetteer-core.json"


class CookChildrensSnap(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.g = Gazetteer(CORE)

    def test_spoken_forms_hit_main_campus(self):
        for q in (
            "Cook Children's",
            "Cook Childrens",
            "Cook Children's hospital",
            "Cook Childrens hospital",
            "Cooks",
            "801 7th Ave",
        ):
            hit = self.g.snap(q)
            self.assertIsNotNone(hit, q)
            self.assertEqual(hit["canonical"], "Cook Children's Medical Center", q)
            self.assertAlmostEqual(hit["lat"], 32.73648, places=4)
            self.assertAlmostEqual(hit["lon"], -97.3408, places=4)

    def test_other_cook_entries_are_not_stolen(self):
        ne = self.g.snap("Cook Children's Northeast")
        self.assertEqual(ne["canonical"], "Cook Children's Northeast")
        lane = self.g.snap("Cooks Lane")
        self.assertEqual(lane["canonical"], "Cooks Lane")

    def test_wrong_state_suffix_still_snaps_dfw(self):
        fw = self.g.snap("Fort Worth, Maine")
        self.assertIsNotNone(fw)
        self.assertEqual(fw["canonical"], "Fort Worth")
        cook = self.g.snap("Cook children's Fort Worth, Maine")
        self.assertIsNotNone(cook)
        self.assertEqual(cook["canonical"], "Cook Children's Medical Center")
        self.assertAlmostEqual(cook["lat"], 32.73648, places=4)
        # A correct TX suffix is also stripped and still snaps.
        tx = self.g.snap("Fort Worth, TX")
        self.assertEqual(tx["canonical"], "Fort Worth")


if __name__ == "__main__":
    unittest.main()

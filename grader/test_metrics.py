"""Controlled motions for checking the six stair-animation scores."""

import math
import unittest

from metrics import FRAME_COUNT, FPS, LIMBS, PROBES, score_motion

STEPS = [dict(left=-1, right=1, back=0, front=1, height=.20)]
GROUND = (0., .20, .5)
AIR = (0., .40, .5)


def rotation(radians):
    return (math.sin(radians/2), 0., 0., math.cos(radians/2))


def samples():
    rows = []
    for i in range(FRAME_COUNT):
        t = i / FPS
        hips = (0., 1.2 + .18*math.sin(4*t), .5)
        q = rotation(math.sin(4*t))
        rows.append(dict(time=t, hips=hips, rawHips=hips, rawRotations=[q], rotations=[q],
                         referenceLow={k: .2 if k == "LeftFoot" else .4 for k in LIMBS},
                         limbs={k: [GROUND if k == "LeftFoot" else AIR]*PROBES for k in LIMBS}))
    return rows


def score(rows):
    return score_motion(rows, STEPS, ["Hips"])


class ScoreTests(unittest.TestCase):
    def test_matching_motion_and_inactive_hands(self):
        rows = samples()
        for r in rows[::2]:
            r["rotations"] = [tuple(-v for v in r["rotations"][0])]
        total, scores, _ = score(rows)
        self.assertEqual(total, 1.)
        self.assertIsNone(scores["palm"])

    def test_frozen_and_jittering_joint(self):
        rows = samples()
        for r in rows:
            r["rotations"] = [rotation(0)]
        self.assertAlmostEqual(score(rows)[1]["playback"], 0.)
        for i, r in enumerate(rows):
            r["rotations"] = [rotation(math.sin(4*r["time"]) + (-1)**i * .2)]
        self.assertEqual(score(rows)[1]["jitter"], 0.)
        for r in rows:
            r["rawRotations"].append(r["rawRotations"][0])
            r["rotations"].append(r["rawRotations"][0])
        _, scores, stats = score_motion(rows, STEPS, ["Hips", "Leg"])
        self.assertAlmostEqual(scores["jitter"], .5)
        self.assertEqual(stats["worst_joint"], "Hips")

    def test_penetrating_hand_and_step_boundary(self):
        rows = samples()
        for r in rows:
            r["limbs"]["RightHand"][3] = (0., .15, 1.)
        self.assertEqual(score(rows)[1]["penetration"], 1.)  # exposed riser
        steps = STEPS + [dict(left=-1, right=1, back=1, front=2, height=.30)]
        _, scores, stats = score_motion(rows, steps, ["Hips"])
        self.assertLess(scores["penetration"], 1.)
        self.assertEqual(stats["deepest"][2:], ("RightHand", 3))
        self.assertAlmostEqual(stats["deepest"][0], .05)  # interior seam

    def test_only_expected_limbs_should_be_planted(self):
        rows = samples()
        for r in rows:
            r["limbs"]["LeftFoot"] = [AIR]*PROBES
        self.assertEqual(score(rows)[1]["support"], 0.)
        for r in rows:
            r["limbs"]["RightFoot"] = [GROUND]*PROBES
        self.assertEqual(score(rows)[1]["support"], .5)

    def test_palm_margin_and_height_with_planted_fingers(self):
        rows = samples()
        for r in rows:
            r["referenceLow"]["LeftHand"] = .2
            r["limbs"]["LeftHand"] = [GROUND]*PROBES
        for point, expected in [(GROUND, 1.), ((0., .2, .01), 1.), ((0., .2, .005), .5),
                                ((0., .2, 0.), 0.), ((0., .2, -.01), 0.),
                                ((0., .22, .5), .5), (AIR, 0.)]:
            with self.subTest(point=point):
                for r in rows:
                    r["limbs"]["LeftHand"][0] = point
                _, scores, stats = score(rows)
                self.assertAlmostEqual(scores["palm"], expected)
                self.assertEqual(stats["palm_frames"], FRAME_COUNT)
                self.assertEqual(scores["support"], 1.)

    def test_floating_expected_palm_is_still_evaluated(self):
        rows = samples()
        for r in rows:
            r["referenceLow"]["RightHand"] = .2
        self.assertEqual(score(rows)[1]["palm"], 0.)

    def test_hips_flattening_and_shaking(self):
        rows = samples()
        for r in rows:
            r["hips"] = (0., 1.2, .5)
        self.assertLess(score(rows)[1]["hips"], 1.)
        for i, r in enumerate(rows):
            r["hips"] = (0., r["rawHips"][1] + (-1)**i*.02, .5)
        self.assertLess(score(rows)[1]["hips"], .5)


if __name__ == "__main__":
    unittest.main()

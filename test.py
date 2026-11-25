"""Run the standalone stair-animation challenge grader from the workspace root."""

from pathlib import Path
import runpy
import sys


if __name__ == "__main__":
    challenge = Path(__file__).resolve().parent / "challenge"
    sys.path.insert(0, str(challenge))
    runpy.run_path(str(challenge / "test.py"), run_name="__main__")

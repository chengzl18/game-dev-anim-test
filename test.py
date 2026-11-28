"""Run the standalone stair-animation challenge grader from the workspace root."""

from pathlib import Path
import runpy
import sys


if __name__ == "__main__":
    grader = Path(__file__).resolve().parent / "grader"
    sys.path.insert(0, str(grader))
    runpy.run_path(str(grader / "test.py"), run_name="__main__")

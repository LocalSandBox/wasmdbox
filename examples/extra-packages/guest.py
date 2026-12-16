import platform
import sys

assert sys.version_info >= (3, 13), f"Expected Python 3.13+, got {sys.version}"
print(f"Python {platform.python_version()} on {platform.system()} ({platform.machine()})")

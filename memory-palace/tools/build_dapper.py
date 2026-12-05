"""Build the DAPPER episodes and the Memory Palace dataset: python tools/build_dapper.py [--skip-physio]"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))  # memory-palace/

from dapper.run import main  # noqa: E402

main()

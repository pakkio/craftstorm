"""Run the Cython-compiled bridge (build it first with ./build_bridge_c.sh).

Same behaviour as `python3 bridge.py`; cluster.py starts this instead of
bridge.py for its shards when CRAFTSTORM_COMPILED=1.
"""
import asyncio
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import bridge_c

if __name__ == "__main__":
    asyncio.run(bridge_c.main())

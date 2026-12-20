# PyInstaller entry point for the Lingxi daemon sidecar.
#
# The desktop shell starts this frozen executable with `-m lingxi daemon`
# semantics via the normal CLI entry; it is a packaging wrapper only and adds
# no runtime behavior. Build locally with PyInstaller (an optional packaging
# tool, never a default Python dependency):
#   .venv/Scripts/python -m PyInstaller --noconfirm --clean \
#     --distpath desktop-research/swarm/e2e/sidecar-dist \
#     --workpath desktop-research/swarm/e2e/sidecar-work \
#     desktop/packaging/lingxi-daemon.spec
import faulthandler
import os
import sys
import time

_started = time.perf_counter()
if os.environ.get("LINGXI_SIDECAR_PROFILE"):
    print(f"sidecar bootstrap {time.perf_counter() - _started:.3f}s", file=sys.stderr, flush=True)
    # Dump the Python stack periodically when a frozen launch seems stuck.
    faulthandler.dump_traceback_later(8, repeat=True, file=sys.stderr)

from lingxi.__main__ import main

if os.environ.get("LINGXI_SIDECAR_PROFILE"):
    print(f"sidecar imports {time.perf_counter() - _started:.3f}s", file=sys.stderr, flush=True)

if __name__ == "__main__":
    if os.environ.get("LINGXI_SIDECAR_PROFILE"):
        print(f"sidecar calling main {time.perf_counter() - _started:.3f}s", file=sys.stderr, flush=True)
    main()

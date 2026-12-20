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
from lingxi.__main__ import main

if __name__ == "__main__":
    main()

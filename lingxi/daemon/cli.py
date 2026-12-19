"""`lingxi daemon` command line entry."""

from __future__ import annotations

import os
import sys

from lingxi.daemon import runtime


def main(
    home: str | os.PathLike[str] | None = None,
    *,
    serve_forever: bool = True,
    start_background: bool | None = None,
    server_factory=None,
) -> int:
    if start_background is None:
        start_background = serve_forever
    return runtime.run_daemon(
        home,
        start_background=start_background,
        serve_forever=serve_forever,
        server_factory=server_factory,
    )


if __name__ == "__main__":
    sys.exit(main())

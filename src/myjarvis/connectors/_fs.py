"""Small filesystem helpers shared by the local (on-disk) connectors."""

from __future__ import annotations

import os
from pathlib import Path


def read_blocked(path: Path) -> bool:
    """Return True when *path* exists but cannot be opened.

    macOS reports a database the process may not read (missing Full Disk
    Access) the same way as a missing one — ``sqlite3.connect`` raises
    ``OperationalError: unable to open database file`` — so probe the file
    directly to tell the two apart.
    """
    try:
        os.close(os.open(path, os.O_RDONLY))
    except FileNotFoundError:
        return False
    except NotADirectoryError:
        return False
    except PermissionError:
        return True
    except OSError:
        return False
    return False

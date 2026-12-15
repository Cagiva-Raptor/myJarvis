#!/usr/bin/env python3
"""Set a password for a local user when face login is not possible.

Usage:
    python scripts/jarvis-user-password.py <username> [password]

With no password argument a random one is printed. This is a local recovery
tool; it writes to the same users.db the server uses.
"""

from __future__ import annotations

import secrets
import sys


def main() -> int:
    if len(sys.argv) < 2:
        print(__doc__.strip())
        return 2
    from myjarvis.core import users

    username = sys.argv[1]
    user = users.find_user(username)
    if user is None:
        print(f"No user named {username!r}. Users: "
              + ", ".join(u["username"] for u in users.list_users()))
        return 1
    password = sys.argv[2] if len(sys.argv) > 2 else secrets.token_urlsafe(9)
    users.update_user(user["id"], {"password": password})
    print(f"Password set for {username}: {password}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

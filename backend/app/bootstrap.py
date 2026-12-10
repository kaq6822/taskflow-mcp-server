"""Create or recover the built-in administrator from the local terminal."""

from __future__ import annotations

import argparse
import asyncio
import getpass
import warnings

from sqlalchemy.exc import IntegrityError

from app.db import SessionLocal
from app.models import User
from app.services.users import (
    BOOTSTRAP_ADMIN,
    PASSWORD_MAX_LENGTH,
    PASSWORD_MIN_LENGTH,
    hash_password,
    new_user,
    revoke_sessions,
)


async def configure_admin(password: str, reset: bool) -> None:
    async with SessionLocal() as session:
        admin = await session.get(User, BOOTSTRAP_ADMIN)
        if reset:
            if admin is None:
                raise SystemExit("No administrator exists. Run make admin-create first.")
            admin.password_hash = await hash_password(password)
            revoke_sessions(admin)
        else:
            if admin is not None:
                raise SystemExit("Administrator already exists. Use make admin-reset for recovery.")
            session.add(await new_user(BOOTSTRAP_ADMIN, password, "admin"))
        try:
            await session.commit()
        except IntegrityError:
            raise SystemExit("Administrator already exists.") from None


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=("create", "reset"))
    args = parser.parse_args()
    with warnings.catch_warnings():
        warnings.simplefilter("error", getpass.GetPassWarning)
        try:
            password = getpass.getpass("Administrator password: ")
            confirmation = getpass.getpass("Confirm password: ")
        except (getpass.GetPassWarning, EOFError):
            raise SystemExit("Use an interactive terminal to enter the password securely.") from None
    if password != confirmation:
        raise SystemExit("Passwords do not match.")
    if not PASSWORD_MIN_LENGTH <= len(password) <= PASSWORD_MAX_LENGTH:
        raise SystemExit(f"Use {PASSWORD_MIN_LENGTH}–{PASSWORD_MAX_LENGTH} characters.")
    asyncio.run(configure_admin(password, args.action == "reset"))
    print(f"Administrator account '{BOOTSTRAP_ADMIN}' is ready.")


if __name__ == "__main__":
    main()

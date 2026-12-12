"""the welcome a first sign-in gives

Revision ID: 0038_user_welcomed
Revises: 0037_access_requests
Create Date: 2026-12-12

- users.welcomed_at: when this person finished (or skipped) the welcome the app gives
  on a first sign-in (their language, installing the app, alerts, a look round the
  pages). Empty until then.

Everyone already here when the column arrives has used the app without it, so they
are marked as having had it: only people added from now on are welcomed. A no-op on
fresh installs, where 0001's create_all() builds the column from the models, and when
run again: people added since are never marked by it.
"""
from sqlalchemy import text

from alembic import op

revision = "0038_user_welcomed"
down_revision = "0037_access_requests"
branch_labels = None
depends_on = None


def upgrade() -> None:
    had = op.get_bind().execute(text(
        "SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() "
        "AND table_name = 'users' AND column_name = 'welcomed_at'"
    )).scalar()
    if had:
        return
    op.execute("ALTER TABLE users ADD COLUMN welcomed_at TIMESTAMP WITH TIME ZONE")
    op.execute("UPDATE users SET welcomed_at = now()")


def downgrade() -> None:
    op.execute("ALTER TABLE users DROP COLUMN IF EXISTS welcomed_at")

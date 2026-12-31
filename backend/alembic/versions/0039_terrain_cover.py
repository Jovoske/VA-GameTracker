"""what stands on the land, beside its shape

Revision ID: 0039_terrain_cover
Revises: 0038_user_welcomed
Create Date: 2026-12-31

- terrain_grid.cover: how high and how thick the trees and the brush are at each post of
  the hill shape (app/cover.py), which is what decides how much of the wind is left at the
  height a hunter sits. Empty until the routine fetch has measured it.

A no-op on fresh installs, where 0001's create_all() builds the column from the models,
and when run again.
"""
from alembic import op

revision = "0039_terrain_cover"
down_revision = "0038_user_welcomed"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("ALTER TABLE terrain_grid ADD COLUMN IF NOT EXISTS cover JSONB")


def downgrade() -> None:
    op.execute("ALTER TABLE terrain_grid DROP COLUMN IF EXISTS cover")

"""Add website orders sync error column to sync_meta

Revision ID: u1v2w3x4y5z6
Revises: t0u1v2w3x4y5
Create Date: 2026-12-08 18:25:00.000000

"""

from alembic import op
from typing import Sequence, Union


revision: str = "u1v2w3x4y5z6"
down_revision: Union[str, Sequence[str], None] = "t0u1v2w3x4y5"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("ALTER TABLE sync_meta ADD COLUMN IF NOT EXISTS last_website_orders_error TEXT")


def downgrade() -> None:
    op.execute("ALTER TABLE sync_meta DROP COLUMN IF EXISTS last_website_orders_error")

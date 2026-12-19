"""Add last_orders_error and last_inventory_error columns to sync_meta

Revision ID: v2w3x4y5z6a7
Revises: u1v2w3x4y5z6
Create Date: 2026-12-19 12:40:00.000000

"""

from alembic import op
from typing import Sequence, Union


revision: str = "v2w3x4y5z6a7"
down_revision: Union[str, Sequence[str], None] = "u1v2w3x4y5z6"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.execute("ALTER TABLE sync_meta ADD COLUMN IF NOT EXISTS last_orders_error TEXT")
    op.execute("ALTER TABLE sync_meta ADD COLUMN IF NOT EXISTS last_inventory_error TEXT")


def downgrade() -> None:
    op.execute("ALTER TABLE sync_meta DROP COLUMN IF EXISTS last_inventory_error")
    op.execute("ALTER TABLE sync_meta DROP COLUMN IF EXISTS last_orders_error")

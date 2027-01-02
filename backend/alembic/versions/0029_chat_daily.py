"""Bound assistant use per account without resetting the shared allowance."""

import sqlalchemy as sa
from alembic import op

revision = "0029_chat_daily"
down_revision = "0028_bank_mfa"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "chat_daily",
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("day", sa.Date(), nullable=False),
        sa.Column("requests", sa.Integer(), nullable=False),
    )


def downgrade():
    op.drop_table("chat_daily")

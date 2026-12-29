"""Retain bounded daily observations alongside each current investment position."""
import sqlalchemy as sa
from alembic import op

revision = "0024_holding_quotes"
down_revision = "0023_chat_library"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("holdings", sa.Column("price_history", sa.JSON(), nullable=True))


def downgrade():
    op.drop_column("holdings", "price_history")

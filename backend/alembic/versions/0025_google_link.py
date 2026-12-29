"""Bind a verified Google identity to a pending Woney MFA challenge."""

import sqlalchemy as sa
from alembic import op

revision = "0025_google_link"
down_revision = "0024_holding_quotes"
branch_labels = None
depends_on = None


def upgrade():
    op.add_column("mfa_login_challenges", sa.Column("pending_google_link", sa.Text(), nullable=True))


def downgrade():
    op.drop_column("mfa_login_challenges", "pending_google_link")

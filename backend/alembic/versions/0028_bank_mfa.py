"""Record only a session's most recent successful authenticator check."""

import sqlalchemy as sa
from alembic import op

revision = "0028_bank_mfa"
down_revision = "0027_bank_consent"
branch_labels = None
depends_on = None


def upgrade():
    # Existing sessions have no proof. A refresh must never invent one.
    op.add_column("auth_sessions", sa.Column("mfa_verified_at", sa.DateTime(timezone=True), nullable=True))


def downgrade():
    op.drop_column("auth_sessions", "mfa_verified_at")

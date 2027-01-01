"""Record the consent owner and environment, with expiring Plaid OAuth attempts."""

import sqlalchemy as sa
from alembic import op

revision = "0027_bank_consent"
down_revision = "0026_flinks_portals"
branch_labels = None
depends_on = None


def upgrade():
    # Leave old connections unclassified. A release must never turn an older
    # demo or an unknown credential into live access.
    op.add_column("bank_connections", sa.Column("bank_mode", sa.String(8), nullable=True))
    op.add_column("bank_connections", sa.Column("linked_by_user_id", sa.Uuid(), nullable=True))
    op.create_foreign_key(
        "fk_bank_linked_by", "bank_connections", "users", ["linked_by_user_id"], ["id"],
        ondelete="SET NULL",
    )
    op.create_table(
        "plaid_attempts",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("household_id", sa.Uuid(), sa.ForeignKey("households.id", ondelete="CASCADE"), nullable=False),
        sa.Column("connection_id", sa.Uuid(), sa.ForeignKey("bank_connections.id", ondelete="CASCADE")),
        sa.Column("environment", sa.String(16), nullable=False),
        sa.Column("token_encrypted", sa.Text, nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False, index=True),
    )


def downgrade():
    op.drop_table("plaid_attempts")
    op.drop_constraint("fk_bank_linked_by", "bank_connections", type_="foreignkey")
    op.drop_column("bank_connections", "linked_by_user_id")
    op.drop_column("bank_connections", "bank_mode")

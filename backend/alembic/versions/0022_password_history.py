"""Keep prior password hashes and bind short-lived mobile provider grants."""

import sqlalchemy as sa
from alembic import op

revision = "0022_password_history"
down_revision = "0021_chat_allowance"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "password_history",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("password_hash", sa.String(255), nullable=False),
    )
    op.create_index("ix_password_history_user_id", "password_history", ["user_id"])
    op.add_column("mfa_login_challenges", sa.Column("provider_handoff", sa.String(64)))


def downgrade():
    op.drop_column("mfa_login_challenges", "provider_handoff")
    op.drop_table("password_history")

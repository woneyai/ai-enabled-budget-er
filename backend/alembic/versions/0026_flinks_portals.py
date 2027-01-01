"""Bind private Flinks Connect sessions to confirmed household grants."""

import sqlalchemy as sa
from alembic import op

revision = "0026_flinks_portals"
down_revision = "0025_google_link"
branch_labels = None
depends_on = None


def upgrade():
    op.create_table(
        "flinks_portals",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("user_id", sa.Uuid(), sa.ForeignKey("users.id", ondelete="SET NULL")),
        sa.Column("household_id", sa.Uuid(), sa.ForeignKey("households.id", ondelete="CASCADE"),
                  nullable=False),
        sa.Column("instance_key", sa.String(64), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("proof", sa.String(64)),
        sa.Column("login_key", sa.String(64), unique=True),
        sa.Column("revoking_at", sa.DateTime(timezone=True)),
    )
    op.create_index("ix_flinks_portals_expires_at", "flinks_portals", ["expires_at"])


def downgrade():
    op.drop_table("flinks_portals")

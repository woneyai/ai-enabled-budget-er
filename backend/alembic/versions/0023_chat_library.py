"""Private projects, pinned chats and explicit report preferences."""

import sqlalchemy as sa
from alembic import op

revision = "0023_chat_library"
down_revision = "0022_password_history"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "chat_projects",
        sa.Column("id", sa.Uuid, primary_key=True),
        sa.Column("user_id", sa.Uuid, sa.ForeignKey("users.id", ondelete="CASCADE"), nullable=False),
        sa.Column("household_id", sa.Uuid, sa.ForeignKey("households.id", ondelete="CASCADE"), nullable=False),
        sa.Column("name", sa.String(80), nullable=False),
    )
    op.create_index("ix_chat_projects_user_id", "chat_projects", ["user_id"])
    op.create_table(
        "chat_memory",
        sa.Column("user_id", sa.Uuid, sa.ForeignKey("users.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("household_id", sa.Uuid, sa.ForeignKey("households.id", ondelete="CASCADE"), primary_key=True),
        sa.Column("currency", sa.String(3), nullable=False),
        sa.Column("days", sa.Integer, nullable=False),
        sa.Column("chart", sa.String(10), nullable=False),
    )
    with op.batch_alter_table("conversations") as batch:
        batch.add_column(sa.Column("pinned", sa.Boolean, nullable=False, server_default=sa.false()))
        batch.add_column(sa.Column("project_id", sa.Uuid))
        batch.create_foreign_key("fk_chat_project", "chat_projects", ["project_id"], ["id"], ondelete="SET NULL")
        batch.create_index("ix_conversations_project_id", ["project_id"])


def downgrade() -> None:
    with op.batch_alter_table("conversations") as batch:
        batch.drop_index("ix_conversations_project_id")
        batch.drop_constraint("fk_chat_project", type_="foreignkey")
        batch.drop_column("project_id")
        batch.drop_column("pinned")
    op.drop_table("chat_memory")
    op.drop_table("chat_projects")

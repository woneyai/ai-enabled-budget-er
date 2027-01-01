"""Short-lived Connect attempts and confirmed, household-scoped Flinks grants."""

import uuid
from datetime import datetime

from sqlalchemy import DateTime, ForeignKey, String, Uuid
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base


class FlinksPortal(Base):
    __tablename__ = "flinks_portals"

    id: Mapped[uuid.UUID] = mapped_column(Uuid, primary_key=True, default=uuid.uuid4)
    user_id: Mapped[uuid.UUID | None] = mapped_column(Uuid, ForeignKey("users.id", ondelete="SET NULL"))
    household_id: Mapped[uuid.UUID] = mapped_column(Uuid, ForeignKey("households.id", ondelete="CASCADE"))
    instance_key: Mapped[str] = mapped_column(String(64))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    # Only fingerprints of the signed scope are retained here. No webhook
    # payloads, bank details, account numbers, usernames or tokens.
    proof: Mapped[str | None] = mapped_column(String(64))
    # Non-null only once redeemed. One active Woney household per private login.
    login_key: Mapped[str | None] = mapped_column(String(64), unique=True)
    revoking_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))

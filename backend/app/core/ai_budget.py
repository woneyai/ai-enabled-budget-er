"""A single, non-renewing allowance shared by every Woney chat and worker."""

import uuid
from datetime import UTC, date, datetime

from fastapi import HTTPException
from sqlalchemy import CheckConstraint, Date, ForeignKey, Integer, case, event, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import Mapped, mapped_column

from app.core.database import Base

# Standard gpt-6-luna, no tools or retries. 8 KiB maximum ASCII request, plus
# protocol overhead, and 640 output tokens cost under $0.005 even at 16,000
# input tokens at $0.125/M and $0.50/M output. Never refund ambiguous calls.
# Re-evaluate before changing provider, pricing, request limits or service tier.
LIMIT_MILLIDOLLARS = 25_000
RESERVE_MILLIDOLLARS = 5
DAILY_REQUESTS = 100


class ChatDaily(Base):
    """One row per user, independent of chat deletion, device, worker and restart."""
    __tablename__ = "chat_daily"
    user_id: Mapped[uuid.UUID] = mapped_column(ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    day: Mapped[date] = mapped_column(Date)
    requests: Mapped[int] = mapped_column(Integer)


class ChatAllowance(Base):
    __tablename__ = "chat_allowance"
    __table_args__ = (
        CheckConstraint("id = 1", name="one_chat_allowance"),
        CheckConstraint("reserved_millis BETWEEN 0 AND 25000", name="chat_allowance_range"),
    )
    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=False)
    reserved_millis: Mapped[int] = mapped_column(Integer, nullable=False)


@event.listens_for(ChatAllowance.__table__, "after_create")
def _initialize_fixture(table, connection, **kw):
    # Fresh create_all fixtures. Alembic seeds the live table at migration only.
    connection.execute(table.insert().values(id=1, reserved_millis=0))


async def reserve_chat_request(db: AsyncSession, user_id: uuid.UUID) -> None:
    """Call after read-only checks, before network I/O. Missing row fails closed."""
    if db.new or db.dirty or db.deleted:
        raise RuntimeError("Chat reservation requires a clean transaction")
    claimed = await db.scalar(
        update(ChatAllowance)
        .where(
            ChatAllowance.id == 1,
            ChatAllowance.reserved_millis <= LIMIT_MILLIDOLLARS - RESERVE_MILLIDOLLARS,
        )
        .values(reserved_millis=ChatAllowance.reserved_millis + RESERVE_MILLIDOLLARS)
        .returning(ChatAllowance.id)
    )
    if claimed is None:
        raise HTTPException(429, detail={"code": "AI_BUDGET_EXHAUSTED"})
    # The global update and this per-account debit commit or roll back together.
    today = datetime.now(UTC).date()
    insert = sqlite_insert if db.get_bind().dialect.name == "sqlite" else pg_insert
    daily = await db.scalar(
        insert(ChatDaily).values(user_id=user_id, day=today, requests=1)
        .on_conflict_do_update(
            index_elements=[ChatDaily.user_id],
            set_={"day": today, "requests": case(
                (ChatDaily.day < today, 1), else_=ChatDaily.requests + 1,
            )},
            where=(ChatDaily.day < today) | ((ChatDaily.day == today) & (ChatDaily.requests < DAILY_REQUESTS)),
        ).returning(ChatDaily.requests)
    )
    if daily is None:
        await db.rollback()
        raise HTTPException(429, detail={"code": "AI_DAILY_LIMIT"})
    # A failed model call or a later conversation write cannot undo this debit.
    await db.commit()

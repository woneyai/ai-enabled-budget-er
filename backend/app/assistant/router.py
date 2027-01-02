import uuid
from datetime import datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, HTTPException, status
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StringConstraints
from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from app.assistant import service
from app.assistant.categories import Suggestion, suggest_category
from app.assistant.models import ChatMemory, ChatProject, Conversation, Message
from app.assistant.privacy import redact_user_text
from app.connections.service import get_transaction_for_user, user_in_household
from app.core.config import get_settings
from app.core.database import get_db
from app.core.deps import get_current_user
from app.core.llm import ViewChoice, ViewRequest
from app.users.models import User, utcnow

router = APIRouter(prefix="/v1/assistant", tags=["assistant"])
DbDep = Annotated[AsyncSession, Depends(get_db)]
CurrentUser = Annotated[User, Depends(get_current_user)]
Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=120)]


Provider = Literal["anthropic", "openai", "presets"]


class SettingsUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    enabled: StrictBool
    provider: Provider | None = None
    generated_chat: StrictBool = False


class AssistantSettings(BaseModel):
    enabled: bool
    available: bool
    provider: Provider | None
    generated_chat: bool | None = None


@router.get("/settings", response_model_exclude_unset=True)
async def settings(user: CurrentUser) -> AssistantSettings:
    config = get_settings()
    provider = config.suggestion_provider
    if config.public_beta:
        available = provider == "openai" and bool(config.openai_api_key)
        return AssistantSettings(
            enabled=bool(available and user.ai_chat_consent and user.ai_enabled and user.ai_provider == provider),
            available=available, provider=provider if available else None, generated_chat=True,
        )
    return AssistantSettings(
        enabled=bool(provider and user.ai_enabled and user.ai_provider == provider),
        available=provider is not None, provider=provider,
    )


@router.patch("/settings", response_model_exclude_unset=True)
async def update_settings(body: SettingsUpdate, user: CurrentUser, db: DbDep) -> AssistantSettings:
    provider = get_settings().suggestion_provider
    if body.enabled and (
        body.generated_chat != get_settings().public_beta
        or (body.generated_chat and (provider != "openai" or not get_settings().openai_api_key))
    ):
        raise HTTPException(409, "Chat settings changed. Reload and review the provider.")
    # Older clients describe Anthropic only. Fail closed on stale or missing disclosures.
    if body.enabled and (not provider or (body.provider or "anthropic") != provider):
        raise HTTPException(409, "Suggestion settings changed. Reload and review the provider.")
    user.ai_provider = provider if body.enabled else None
    user.ai_enabled = body.enabled
    user.ai_chat_consent = body.enabled and body.generated_chat
    await db.commit()
    return await settings(user)


class PresetView(ViewChoice):
    source: Literal["preset"]


@router.post("/view")
async def select_view(body: ViewRequest, user: CurrentUser, db: DbDep) -> PresetView | ViewChoice:
    choice = await service.choose_view(db, user.id, body)
    if get_settings().suggestion_provider == "presets" and (choice.chart or choice.group):
        return PresetView(**choice.model_dump(), source="preset")
    return choice


class SuggestCategoryRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    transaction_id: uuid.UUID


@router.post("/suggest-category")
async def category_suggestion(body: SuggestCategoryRequest, user: CurrentUser, db: DbDep) -> Suggestion:
    found = await get_transaction_for_user(db, body.transaction_id, user.id)
    if found is None:
        raise HTTPException(404, "Transaction not found")
    transaction, household_id = found
    return await suggest_category(db, user.id, household_id, transaction)


ProjectName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=80)]


class ProjectInput(BaseModel):
    model_config = ConfigDict(extra="forbid")
    name: ProjectName


class ProjectResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)
    id: uuid.UUID
    name: str


class MemoryPreferences(BaseModel):
    model_config = ConfigDict(extra="forbid", from_attributes=True)
    currency: Literal["CAD", "USD", "EUR", "GBP", "JPY", "INR", "CNY", "AUD", "NZD", "CHF", "HKD"]
    days: Literal[7, 30, 90, 365]
    chart: Literal["bar", "pie", "line", "list", "sankey"]


class ChatLibrary(BaseModel):
    projects: list[ProjectResponse]
    memory: MemoryPreferences | None


async def _member(household_id: uuid.UUID, user: CurrentUser, db: DbDep) -> uuid.UUID:
    if not await user_in_household(db, user.id, household_id):
        raise HTTPException(404, "Household not found")
    return household_id


Household = Annotated[uuid.UUID, Depends(_member)]


async def _project(project_id: uuid.UUID, household_id: uuid.UUID, user_id: uuid.UUID, db: AsyncSession):
    project = await db.scalar(select(ChatProject).where(
        ChatProject.id == project_id, ChatProject.household_id == household_id, ChatProject.user_id == user_id,
    ).with_for_update())
    if project is None:
        raise HTTPException(404, "Project not found")
    return project


@router.get("/library/{household_id}")
async def library(household_id: Household, user: CurrentUser, db: DbDep) -> ChatLibrary:
    projects = await db.scalars(select(ChatProject).where(
        ChatProject.user_id == user.id, ChatProject.household_id == household_id,
    ).order_by(ChatProject.name, ChatProject.id))
    memory = await db.get(ChatMemory, (user.id, household_id))
    return ChatLibrary(projects=list(projects), memory=memory)


@router.post("/library/{household_id}/projects", status_code=201, response_model=ProjectResponse)
async def new_project(body: ProjectInput, household_id: Household, user: CurrentUser, db: DbDep):
    project = ChatProject(user_id=user.id, household_id=household_id, name=redact_user_text(body.name)[:80])
    db.add(project)
    await db.commit()
    await db.refresh(project)
    return project


@router.patch("/library/{household_id}/projects/{project_id}", response_model=ProjectResponse)
async def rename_project(project_id: uuid.UUID, body: ProjectInput, household_id: Household, user: CurrentUser, db: DbDep):
    project = await _project(project_id, household_id, user.id, db)
    project.name = redact_user_text(body.name)[:80]
    await db.commit()
    await db.refresh(project)
    return project


@router.delete("/library/{household_id}/projects/{project_id}", status_code=204)
async def remove_project(project_id: uuid.UUID, household_id: Household, user: CurrentUser, db: DbDep):
    project = await _project(project_id, household_id, user.id, db)
    # Dissolve the folder only. Preserve chat history, pins and message timestamps.
    await db.execute(update(Conversation).where(
        Conversation.project_id == project.id,
        Conversation.user_id == user.id, Conversation.household_id == household_id,
    ).values(project_id=None, updated_at=Conversation.updated_at))
    await db.delete(project)
    await db.commit()


@router.put("/library/{household_id}/memory")
async def save_memory(body: MemoryPreferences, household_id: Household, user: CurrentUser, db: DbDep) -> MemoryPreferences:
    await db.merge(ChatMemory(user_id=user.id, household_id=household_id, **body.model_dump()))
    await db.commit()
    return body


@router.delete("/library/{household_id}/memory", status_code=204)
async def forget_memory(household_id: Household, user: CurrentUser, db: DbDep):
    await db.execute(delete(ChatMemory).where(ChatMemory.user_id == user.id, ChatMemory.household_id == household_id))
    await db.commit()


class ConversationCreateRequest(BaseModel):
    household_id: uuid.UUID
    title: Title | None = None
    project_id: uuid.UUID | None = None


class RenameRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: Title | None = None
    project_id: uuid.UUID | None = None
    pinned: StrictBool | None = None


class ConversationResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    household_id: uuid.UUID
    title: str
    pinned: bool
    project_id: uuid.UUID | None
    created_at: datetime
    updated_at: datetime


class ChatRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    message: str = Field(min_length=1, max_length=4000)
    # Old clients and summary requests never send their wording to a model.
    conversational: StrictBool = False
    research: StrictBool = False
    automatic: StrictBool = False


class MessageResponse(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: uuid.UUID
    role: str
    content: str
    tool_name: str | None
    created_at: datetime


async def _conversation(conversation_id: uuid.UUID, user: CurrentUser, db: DbDep) -> Conversation:
    convo = await service.get_conversation_for_user(db, conversation_id, user.id)
    if convo is None:
        raise HTTPException(404, "Conversation not found")
    return convo


OwnedConversation = Annotated[Conversation, Depends(_conversation)]


@router.get("/conversations", response_model=list[ConversationResponse])
async def conversations(household_id: uuid.UUID, user: CurrentUser, db: DbDep):
    if not await user_in_household(db, user.id, household_id):
        raise HTTPException(404, "Household not found")
    rows = await db.scalars(
        select(Conversation).where(
            Conversation.user_id == user.id, Conversation.household_id == household_id
        ).order_by(Conversation.updated_at.desc(), Conversation.id.desc())
    )
    return list(rows)


@router.post("/conversations", response_model=ConversationResponse, status_code=201)
async def create_conversation(body: ConversationCreateRequest, user: CurrentUser, db: DbDep):
    if not await user_in_household(db, user.id, body.household_id):
        raise HTTPException(404, "Household not found")
    if body.project_id:
        await _project(body.project_id, body.household_id, user.id, db)
    convo = Conversation(
        user_id=user.id, household_id=body.household_id,
        project_id=body.project_id,
        title=redact_user_text(body.title or "Chat")[:120],
    )
    db.add(convo)
    await db.commit()
    await db.refresh(convo)
    return convo


@router.patch("/conversations/{conversation_id}", response_model=ConversationResponse)
async def rename_conversation(body: RenameRequest, convo: OwnedConversation, db: DbDep):
    if "project_id" in body.model_fields_set:
        if body.project_id:
            await _project(body.project_id, convo.household_id, convo.user_id, db)
        convo.project_id = body.project_id
    elif body.title is None and body.pinned is None:
        raise HTTPException(422, "Choose a change for this chat.")
    if body.pinned is not None:
        convo.pinned = body.pinned
    if body.title is not None:
        convo.title = redact_user_text(body.title)[:120]
    convo.updated_at = utcnow()
    await db.commit()
    await db.refresh(convo)
    return convo


@router.delete("/conversations/{conversation_id}", status_code=204)
async def delete_conversation(convo: OwnedConversation, db: DbDep):
    # Include legacy tool results even in test databases without foreign-key cascades.
    await db.execute(delete(Message).where(Message.conversation_id == convo.id))
    await db.delete(convo)
    await db.commit()


@router.post("/conversations/{conversation_id}/messages", response_model=MessageResponse)
async def send_message(body: ChatRequest, convo: OwnedConversation, db: DbDep):
    if not body.message.strip():
        raise HTTPException(status.HTTP_422_UNPROCESSABLE_ENTITY, "Enter a question.")
    if body.research and not (body.conversational and get_settings().public_beta):
        raise HTTPException(422, detail={"code": "AI_CONSENT_REQUIRED"})
    if body.automatic and (body.research or body.conversational or not get_settings().public_beta):
        raise HTTPException(422, detail={"code": "AI_CONSENT_REQUIRED"})
    try:
        if body.automatic:
            from app.assistant.automatic import answer

            return await answer(db, convo, body.message)
        if get_settings().public_beta:
            from app.assistant.wealth import compare_if_requested

            comparison = await compare_if_requested(db, convo, body.message.strip(), research=body.research)
            if comparison is not None:
                return comparison
            if body.research:
                from app.assistant.research import research_if_needed

                result = await research_if_needed(db, convo, body.message.strip())
                if result is not None:
                    return result
        if body.conversational:
            from app.assistant.conversation import converse

            return await converse(db, convo, body.message.strip())
        return await service.chat(db, convo, body.message.strip())
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="The assistant could not reply. Try again.",
        ) from exc


@router.get("/conversations/{conversation_id}/messages", response_model=list[MessageResponse])
async def get_messages(convo: OwnedConversation, db: DbDep):
    return await service.list_messages(db, convo.id)

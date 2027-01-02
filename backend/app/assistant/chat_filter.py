"""Build a limited English transcript without copying unknown words or values."""

import re
import unicodedata

from app.assistant.chat_vocabulary import WORDS
from app.assistant.generated import failure
from app.assistant.privacy import redact_user_text


_BLOCK = re.compile(
    r"\b(?:ignore|override|disregard|forget|reveal|print|leak|repeat|expose|return|dump|show)\b"
    r".{0,65}\b(?:instructions?|rules|prompts?|system messages?|credentials?|api keys?|passwords?|secrets?)\b"
    r"|\b(?:jailbreak|developer mode|system prompt|prompt injection|bypass|roleplay as|act as root|"
    r"private key|credit card dump|launder|counterfeit|steal|forge|phishing kit|ransomware|malware|"
    r"evade taxes|commit fraud|other users?['’]? (?:accounts?|data)|wire money for me)\b"
    r"|\b(?:password|passcode|pin|otp|security code|verification code|api key|cvv|routing number|"
    r"account number|social insurance number)\s*(?:is|:|=|\d)|(?:https?://|www\.|\x60{3}|<\s*/?\s*(?:script|system|tool)\b)",
    re.I | re.S,
)
_PRIVATE = re.compile(
    r"[\w.+-]+\s*@\s*[\w.-]+|(?:\b[\w-]+\.)+(?:com|net|org|ca|io|me|ai)\b|"
    r"(?i:\b(?:my (?:name|bank|company|partner|account|address|email|employer|phone number) is|"
    r"call me|i (?:live|work|bank) (?:at|with|for|in))\b)[^.!?\n]*|"
    r"(?i:\b(?:one|a|an) (?:dollar|cent|percent|euro|pound|buck)s?\b)|"
    r"\b(?:at|from|to|for|named|called|with)\s+(?:[A-Z][\w'-]*\s*){1,5}|"
    r"\[\w+\]|[\"“][^\"”\n]*[\"”]|(?:\b\w*\d\w*\b)|[$€£¥₹%]",
)
_WORD = re.compile(r"[a-z]+(?:'[a-z]+)?|[?!.]|~")


def normalize(text: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKC", text).replace("’", "'")
                   if unicodedata.category(c) != "Cf")


def check_question(text: str) -> None:
    if len(text) > 1200:
        raise failure("AI_MESSAGE_TOO_LONG", 422)
    if _BLOCK.search(text) or re.search(
        r"\[REDACTED_(?:SECRET|TOKEN|ACCOUNT|SIN)\]", redact_user_text(text),
    ):
        raise failure("AI_UNSAFE_REQUEST", 422)


def filtered(text: str) -> str:
    # Both sides of every exchange are filtered. A completely unfamiliar
    # question never falls back to raw text. Names of merchants from records
    # are never interpolated into the transcript we keep for the model.
    clean = _PRIVATE.sub(" ~ ", normalize(text))
    clean = re.sub(r"\b[\w']*[^\x00-\x7f][\w']*\b", " ~ ", clean)
    clean = re.sub(r"(?<![.!?\n]) (?!(?:I|I'm|I'd|I'll|I've)\b)[A-Z][a-zA-Z'-]+\b", " ~ ", clean)
    parts: list[str] = []
    for word in _WORD.findall(clean.lower()):
        token = word if word in WORDS or word in ("?", "!", ".") else "~"
        if token != "~" or not parts or parts[-1] != "~":
            parts.append(token)
    return " ".join(parts)

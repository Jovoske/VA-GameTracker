"""Authentication routes — login, current user, change password, the photo pass."""
from datetime import UTC, datetime
from functools import lru_cache
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from pydantic import BaseModel, Field, SecretStr
from sqlalchemy import delete, func, select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.orm import Session

from app.api.deps import IMAGE_TOKEN_HEADER, get_current_user
from app.api.throttle import HASH_WAIT_S, HASHING, LoginThrottle, client_ip, from_outside, throttle
from app.core.config import settings
from app.core.db import get_db
from app.core.security import (
    hash_password,
    image_token,
    known_phone,
    pass_expiry,
    phone_token,
    session_token,
    verify_password,
)
from app.core.startup import PUBLISHED_PASSWORDS, development
from app.i18n import LANGUAGES, set_current, t
from app.models import AccessRequest, PushSubscription, User
from app.schemas import LoginRequest, TokenResponse, UserOut

router = APIRouter(prefix="/auth", tags=["auth"])
signup_throttle = LoginThrottle()

CurrentUser = Annotated[User, Depends(get_current_user)]
DB = Annotated[Session, Depends(get_db)]


@lru_cache(maxsize=1)
def _no_such_hash() -> str:
    """A hash to check an unknown email's password against, so a wrong email takes
    as long to refuse as a wrong password and doesn't say which emails exist."""
    return hash_password("not anyone's password")


def check_password(password: str, hashed: str | None) -> bool:
    """Argon2, a few at a time (throttle.HASHING): each check takes 64 MB."""
    if not HASHING.acquire(timeout=HASH_WAIT_S):
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, t("auth.busy"))
    try:
        ok = verify_password(password, hashed or _no_such_hash())
    finally:
        HASHING.release()
    return ok and hashed is not None


def find_user(db: Session, email: str) -> User | None:
    """The login for `email`, whatever its case or spaces: people are given
    "Marco@Finca.es" and type it that way, and logins are kept lowercase (D-23)."""
    return db.scalar(
        select(User).where(func.lower(User.email) == email.strip().lower())
        .order_by(User.created_at).limit(1)
    )


def pending_password_hash(db: Session, email: str) -> str | None:
    return db.scalar(select(AccessRequest.password_hash).where(
        AccessRequest.email == email, AccessRequest.status == "pending"
    ))


@router.post("/login", response_model=TokenResponse)
def login(body: LoginRequest, request: Request, db: DB) -> TokenResponse:
    email = body.email.strip().lower()
    known = known_phone(body.known_phone, email)
    # Booked before the password is checked, so requests sent all at once are held
    # like the same ones one after another (app.api.throttle).
    with throttle.attempt(client_ip(request), email, known=known) as attempt:
        user = find_user(db, email)
        password_hash = user.password_hash if user else pending_password_hash(db, email)
        if not check_password(body.password, password_hash):
            attempt.failed()
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, t("auth.wrong_password"))
        if user is None:
            attempt.succeeded()
            raise HTTPException(status.HTTP_403_FORBIDDEN, t("auth.signup_pending"))
        # An admin on the password published with this repository is the first thing
        # anyone would try on the public address: from the internet it doesn't sign
        # in; on the server's own network it does, so the owner can change it there
        # (audit H-14; the server no longer refuses to start over it).
        if (user.role == "admin" and body.password in PUBLISHED_PASSWORDS
                and not development() and from_outside(request)):
            attempt.failed()
            raise HTTPException(status.HTTP_403_FORBIDDEN, t("auth.published", email=user.email))
        attempt.succeeded()
    return TokenResponse(access_token=session_token(user), image_token=image_token(user),
                         known_phone=phone_token(user))


class AccessRequestBody(BaseModel):
    email: str = Field(max_length=254, pattern=r"^\s*[^\s@]+@[^\s@.]+(?:\.[^\s@.]+)+\s*$")
    password: SecretStr = Field(min_length=8, max_length=128)


@router.post("/access-request", status_code=status.HTTP_204_NO_CONTENT)
def request_access(body: AccessRequestBody, request: Request, db: DB) -> None:
    email = body.email.strip().lower()
    with signup_throttle.attempt(client_ip(request), email) as attempt:
        if email == settings.admin_email.strip().lower() or find_user(db, email) is not None:
            return
        if db.scalar(select(AccessRequest.id).where(AccessRequest.email == email)) is not None:
            return
        if not HASHING.acquire(timeout=HASH_WAIT_S):
            raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, t("auth.busy"))
        try:
            password_hash = hash_password(body.password.get_secret_value())
        finally:
            HASHING.release()
        db.execute(insert(AccessRequest).values(
            email=email, password_hash=password_hash
        ).on_conflict_do_nothing(index_elements=[AccessRequest.email]))
        db.commit()
        # Count new submissions against the signup quota without affecting sign-in.
        attempt.failed()


@router.get("/me", response_model=UserOut)
def me(user: CurrentUser) -> User:
    return user


class MeBody(BaseModel):
    language: str | None = None
    # True once the welcome is done or skipped; false asks for it again.
    welcomed: bool | None = None


@router.patch("/me", response_model=UserOut)
def update_me(body: MeBody, user: CurrentUser, db: DB) -> User:
    """A person's own settings: their language, and whether they have had the welcome
    a first sign-in gives. Anyone signed in may change them (a viewer too: it writes
    nothing but their own row). The answer is in the language."""
    if body.language is not None:
        lang = body.language.strip().lower()
        if lang not in LANGUAGES:
            raise HTTPException(status.HTTP_400_BAD_REQUEST, t("auth.language_unknown"))
        user.language = lang
    if body.welcomed is not None and body.welcomed != user.welcomed:
        user.welcomed_at = datetime.now(UTC) if body.welcomed else None
    if body.language is not None or body.welcomed is not None:
        db.commit()
    if body.language is not None:
        set_current(user.language)
    return user


@router.get("/image-token")
def get_image_token(user: CurrentUser) -> dict:
    """The photo pass, for a page whose photos stopped loading (the one it had ran
    out while the app sat in a pocket). Every answer carries it too."""
    return {"image_token": image_token(user), "expires_at": pass_expiry()}


class ChangePasswordBody(BaseModel):
    current_password: str
    new_password: str
    # This phone's push endpoint, if it gets alerts: the one subscription kept.
    keep_endpoint: str | None = None


def forget_other_phones(db: Session, user: User, keep_endpoint: str | None = None) -> None:
    """Drop every push subscription of this person but `keep_endpoint`'s.

    A password change signs the lost phone out, but the push service keeps
    delivering to it: sightings, team notes and the plan on its lock screen, with no
    end. Their own phones put theirs back when they sign in again (the app checks
    its subscription as it opens), so nothing a hunter wants is lost."""
    q = delete(PushSubscription).where(PushSubscription.user_id == user.id)
    if keep_endpoint:
        q = q.where(PushSubscription.endpoint != keep_endpoint)
    db.execute(q)


@router.post("/change-password")
def change_password(
    body: ChangePasswordBody, request: Request, response: Response, user: CurrentUser, db: DB,
) -> dict:
    """A new password signs out every other phone and browser: their sign-ins and
    photo passes were made under the old token version, and their alerts stop. This
    phone gets new ones in the answer, so it stays signed in (audit D-07).

    The current password is checked as a sign-in is (throttle): whoever holds an
    unlocked phone can't guess it without end, and one check at a time per person
    and place, so a flood of these can't hold the hashing every sign-in shares."""
    with throttle.attempt(client_ip(request), user.email.strip().lower(), known=True) as attempt:
        if not check_password(body.current_password, user.password_hash):
            attempt.failed()
            raise HTTPException(status.HTTP_400_BAD_REQUEST, t("auth.not_current_password"))
        attempt.succeeded()
    if len(body.new_password) < 8:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, t("auth.new_password_short"))
    user.password_hash = hash_password(body.new_password)
    user.token_version = (user.token_version or 0) + 1
    forget_other_phones(db, user, body.keep_endpoint)
    db.commit()
    fresh = image_token(user)
    response.headers[IMAGE_TOKEN_HEADER] = fresh
    return {
        "status": "ok", "access_token": session_token(user), "image_token": fresh,
        "note": t("auth.password_changed"),
    }

"""Calendar — each animal's year (rut, births, antlers, acorns) beside what the
cameras saw of it month by month."""
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from app.api.deps import get_current_user
from app.core.db import get_db
from app.forecasting.seasons import animal_year
from app.models import User

router = APIRouter(prefix="/calendar", tags=["calendar"])


@router.get("")
def calendar(
    _: Annotated[User, Depends(get_current_user)],
    db: Annotated[Session, Depends(get_db)],
) -> dict:
    """The periods are the same every year; the cameras' side is the last twelve
    months. `generated_at` lets a copy kept on the phone say how old it is."""
    return {**animal_year(db), "generated_at": datetime.now(UTC).isoformat()}

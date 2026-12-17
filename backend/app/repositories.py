from datetime import datetime
from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException, Path, Query
from pydantic import BaseModel, ConfigDict, Field
from sqlalchemy import select
from sqlalchemy.orm import Session

from .database import get_session
from .models import Repository

router = APIRouter(prefix="/api/v1/repos", tags=["repositories"])
DB = Annotated[Session, Depends(get_session)]
RepoId = Annotated[int, Path(gt=0, le=2147483647)]


class RepositoryCreate(BaseModel):
    model_config = ConfigDict(str_strip_whitespace=True)
    owner: str = Field(pattern=r"^[a-zA-Z0-9-]{1,39}$")
    name: str = Field(pattern=r"^[a-zA-Z0-9._-]{1,100}$")
    default_branch: str = Field(min_length=1)


class RepositoryRead(RepositoryCreate):
    model_config = ConfigDict(from_attributes=True)
    id: int
    github_url: str
    active_indexing_run_id: int | None
    created_at: datetime


def create_repository(db: Session, data: RepositoryCreate) -> Repository:
    """Register metadata within the caller's transaction. Import is a later step."""
    repo = Repository(
        **data.model_dump(), github_url=f"https://github.com/{data.owner}/{data.name}"
    )
    db.add(repo)
    db.flush()
    return repo


@router.get("", response_model=list[RepositoryRead])
def list_repositories(
    db: DB,
    limit: Annotated[int, Query(ge=1, le=100)] = 50,
    offset: Annotated[int, Query(ge=0)] = 0,
):
    return db.scalars(
        select(Repository).order_by(Repository.id.desc()).limit(limit).offset(offset)
    ).all()


def get_repository(db: DB, id: RepoId) -> Repository:
    repo = db.get(Repository, id)
    if repo is None:
        raise HTTPException(404, "Repository not found")
    return repo


@router.get("/{id}", response_model=RepositoryRead)
def detail(repo: Annotated[Repository, Depends(get_repository)]):
    return repo


@router.delete("/{id}", status_code=204)
def delete_repository(db: DB, repo: Annotated[Repository, Depends(get_repository)]):
    db.delete(repo)
    db.commit()

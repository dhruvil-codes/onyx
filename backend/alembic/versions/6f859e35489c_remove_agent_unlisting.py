"""remove agent unlisting

Sharing replaces persona.is_listed. Before this revision, an unlisted agent
was hidden from everyone except its owners, so each unlisted agent becomes
private and loses its user and group shares, and its files are marked for a
search permission sync, so former recipients stop finding them in search.
Each of them is then marked listed, so a downgrade and a second upgrade
change nothing. The ORM no longer maps the column. It stays, with a server
default, for the old pods of a rolling deploy; alembic/pending/0c7e2f5b9a14
makes an agent that such a pod unlisted after this revision private in the
same way, then drops it.

Downgrade does not restore the deleted shares or the old is_public values.

Revision ID: 6f859e35489c
Revises: a6b6d3d0da83
Create Date: 2026-12-23 16:00:00.000000

"""

from alembic import op
import sqlalchemy as sa

from onyx.db.engine.migration_lock_wait import with_bounded_lock_wait

# revision identifiers, used by Alembic.
revision = "6f859e35489c"
down_revision = "a6b6d3d0da83"
branch_labels = None
depends_on = None

_UNLISTED = "SELECT id FROM persona WHERE is_listed IS FALSE"


def upgrade() -> None:
    # The sharing save locks the agent before its files; lock the agents
    # first too, so the two cannot deadlock during a rolling deploy.
    op.execute(sa.text(f"{_UNLISTED} ORDER BY id FOR UPDATE"))
    op.execute(
        sa.text(
            "UPDATE user_file SET needs_persona_sync = true WHERE id IN "
            f"(SELECT user_file_id FROM persona__user_file WHERE persona_id IN ({_UNLISTED}))"
        )
    )
    op.execute(sa.text(f"DELETE FROM persona__user WHERE persona_id IN ({_UNLISTED})"))
    op.execute(
        sa.text(f"DELETE FROM persona__user_group WHERE persona_id IN ({_UNLISTED})")
    )
    op.execute(sa.text("UPDATE persona SET is_public = false WHERE is_listed IS FALSE"))
    # Last, because the statements above select on it: a later downgrade and
    # upgrade then finds no unlisted agent and keeps shares added since.
    op.execute(sa.text("UPDATE persona SET is_listed = true WHERE is_listed IS FALSE"))
    with_bounded_lock_wait(
        op.get_bind(),
        lambda: op.alter_column("persona", "is_listed", server_default=sa.true()),
        "Adding a default to persona.is_listed",
    )


def downgrade() -> None:
    with_bounded_lock_wait(
        op.get_bind(),
        lambda: op.alter_column("persona", "is_listed", server_default=None),
        "Removing the default of persona.is_listed",
    )

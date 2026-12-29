"""Drop persona.is_listed.

Sharing replaced agent unlisting in 6f859e35489c, which made each unlisted
agent private and marked it listed. An old pod of that rolling deploy could
still unlist an agent after it ran, so an agent that is unlisted now becomes
private in the same way: it loses its user and group shares, and its files
are marked for a search permission sync. Then the column goes. Downgrade
restores it with every agent listed.
"""

from alembic import op
import sqlalchemy as sa

from onyx.db.engine.migration_lock_wait import with_bounded_lock_wait

revision = "0c7e2f5b9a14"
down_revision = None


_UNLISTED = "SELECT id FROM persona WHERE is_listed IS FALSE"


def upgrade() -> None:
    bind = op.get_bind()
    # The agents unlisted now, read once and locked; the sharing save locks
    # the agent before its files, so locking the agents first cannot
    # deadlock with it.
    ids = list(bind.execute(sa.text(f"{_UNLISTED} ORDER BY id FOR UPDATE")).scalars())
    if ids:
        for statement in (
            "UPDATE user_file SET needs_persona_sync = true WHERE id IN "
            "(SELECT user_file_id FROM persona__user_file "
            "WHERE persona_id = ANY(:ids))",
            "DELETE FROM persona__user WHERE persona_id = ANY(:ids)",
            "DELETE FROM persona__user_group WHERE persona_id = ANY(:ids)",
            "UPDATE persona SET is_public = false WHERE id = ANY(:ids)",
        ):
            bind.execute(sa.text(statement), {"ids": ids})
    with_bounded_lock_wait(
        op.get_bind(),
        lambda: op.drop_column("persona", "is_listed"),
        "Drop persona.is_listed",
    )


def downgrade() -> None:
    with_bounded_lock_wait(
        op.get_bind(),
        lambda: op.add_column(
            "persona",
            sa.Column(
                "is_listed", sa.Boolean(), nullable=False, server_default=sa.true()
            ),
        ),
        "Restore persona.is_listed",
    )

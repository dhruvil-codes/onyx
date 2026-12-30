"""index chat_feedback.chat_message_id

The agents list of a chat reads the votes of its agents' responses each time
it polls, by chat_message_id.

Revision ID: c4e8a1f2d9b3
Revises: 6f859e35489c
Create Date: 2026-12-30 08:00:00.000000

"""

from alembic import op

# revision identifiers, used by Alembic.
revision = "c4e8a1f2d9b3"
down_revision = "6f859e35489c"
branch_labels = None
depends_on = None

INDEX_NAME = "ix_chat_feedback_chat_message_id"


def upgrade() -> None:
    op.create_index(  # migration-design: allow blocking-index - chat_feedback holds one row per vote, small on all deployments
        INDEX_NAME, "chat_feedback", ["chat_message_id"]
    )


def downgrade() -> None:
    op.drop_index(INDEX_NAME, table_name="chat_feedback")

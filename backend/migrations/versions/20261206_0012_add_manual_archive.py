"""Record manually archived marketplace listings."""

import sqlalchemy as sa
from alembic import op

revision = "20261206_0012"
down_revision = "20261125_0011"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "marketplace_items", sa.Column("manually_archived_at", sa.DateTime(timezone=True))
    )


def downgrade() -> None:
    with op.batch_alter_table("marketplace_items") as batch:
        batch.drop_column("manually_archived_at")

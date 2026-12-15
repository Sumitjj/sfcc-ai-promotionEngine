"""Create the scoped PostgreSQL retrieval index."""

import sqlalchemy as sa
from alembic import op
from pgvector.sqlalchemy import VECTOR
from sqlalchemy.dialects.postgresql import TSVECTOR

revision = "20261214_01"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.execute("CREATE EXTENSION IF NOT EXISTS vector")
    op.create_table(
        "rag_sources",
        sa.Column("scope", sa.String(96), nullable=False),
        sa.Column("id", sa.String(100), nullable=False),
        sa.Column("model", sa.Text(), nullable=False),
        sa.Column("uri", sa.String(512), nullable=False),
        sa.Column("title", sa.String(160), nullable=False),
        sa.Column("version", sa.String(80), nullable=False),
        sa.Column("kind", sa.String(16), nullable=False),
        sa.Column("category", sa.String(80), nullable=False),
        sa.Column("approved", sa.Boolean(), nullable=False),
        sa.Column("fingerprint", sa.Text(), nullable=False),
        sa.PrimaryKeyConstraint("scope", "id", "model"),
        sa.CheckConstraint("approved IS TRUE", name="rag_sources_approved"),
        sa.CheckConstraint(
            "kind IN ('salesforce', 'project', 'internal', 'example')",
            name="rag_sources_kind",
        ),
        sa.CheckConstraint(
            "scope <> 'public' OR kind <> 'internal'",
            name="rag_sources_internal_scope",
        ),
    )
    op.create_index("rag_sources_scope_model", "rag_sources", ["scope", "model"])
    op.create_table(
        "rag_chunks",
        sa.Column("scope", sa.String(96), nullable=False),
        sa.Column("source_id", sa.String(100), nullable=False),
        sa.Column("model", sa.Text(), nullable=False),
        sa.Column("id", sa.String(64), nullable=False),
        sa.Column("digest", sa.String(64), nullable=False),
        sa.Column("ordinal", sa.Integer(), nullable=False),
        sa.Column("text", sa.Text(), nullable=False),
        sa.Column("embedding", VECTOR()),
        sa.Column(
            "dimensions", sa.Integer(), sa.Computed("vector_dims(embedding)", persisted=True)
        ),
        sa.Column(
            "search_vector",
            TSVECTOR(),
            sa.Computed("to_tsvector('english'::regconfig, text)", persisted=True),
            nullable=False,
        ),
        sa.PrimaryKeyConstraint("scope", "source_id", "model", "id"),
        sa.ForeignKeyConstraint(
            ["scope", "source_id", "model"],
            ["rag_sources.scope", "rag_sources.id", "rag_sources.model"],
            ondelete="CASCADE",
        ),
        sa.CheckConstraint("ordinal >= 0", name="rag_chunks_ordinal"),
        sa.CheckConstraint("dimensions BETWEEN 1 AND 4096", name="rag_chunks_dimensions"),
    )
    op.create_index(
        "rag_chunks_search_vector", "rag_chunks", ["search_vector"], postgresql_using="gin"
    )


def downgrade() -> None:
    op.drop_table("rag_chunks")
    op.drop_table("rag_sources")
    # The vector extension may predate these tables or be shared by other applications.

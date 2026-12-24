"""Tiny additive schema migration.

`Base.metadata.create_all` creates missing *tables* but never adds new
*columns* to tables that already exist. The production database (Neon
Postgres) was created before the columns below existed, so on startup we
add any that are missing. Every change here is additive and nullable, so it
is safe to run on every boot and never touches existing data.
"""
from sqlalchemy import inspect, text
from sqlalchemy.engine import Engine

ADDED_COLUMNS: dict[str, dict[str, str]] = {
    "menu_items": {"tags": "VARCHAR"},
    "order_items": {"notes": "VARCHAR"},
    "payments": {"tip_amount": "FLOAT DEFAULT 0"},
    "complaints": {"resolution_note": "TEXT", "resolved_at": "TIMESTAMP"},
    "orders": {"guest_token": "VARCHAR(64)"},
}


def run_migrations(engine: Engine) -> list[str]:
    """Add any missing columns. Returns the list of columns it added."""
    added = []
    inspector = inspect(engine)
    with engine.begin() as conn:
        for table, columns in ADDED_COLUMNS.items():
            if not inspector.has_table(table):
                continue  # create_all will build it with every column
            existing = {c["name"] for c in inspector.get_columns(table)}
            for name, ddl in columns.items():
                if name not in existing:
                    conn.execute(text(f"ALTER TABLE {table} ADD COLUMN {name} {ddl}"))
                    added.append(f"{table}.{name}")
    return added

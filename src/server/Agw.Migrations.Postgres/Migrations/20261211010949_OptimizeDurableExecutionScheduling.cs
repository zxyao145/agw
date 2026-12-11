using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Agw.Migrations.Postgres.Migrations
{
    /// <inheritdoc />
    public partial class OptimizeDurableExecutionScheduling : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(
                """
                CREATE INDEX ix_durable_execution_ready_id
                    ON durable_execution (id)
                    WHERE scope_backfilled = TRUE
                        AND project_id IS NOT NULL
                        AND project_conversation_id IS NOT NULL
                        AND status IN (0, 3);

                CREATE FUNCTION agw_signal_durable_execution() RETURNS trigger
                LANGUAGE plpgsql
                AS $agw$
                BEGIN
                    IF NOT NEW.scope_backfilled OR NEW.project_id IS NULL OR NEW.project_conversation_id IS NULL THEN
                        RETURN NULL;
                    END IF;

                    IF TG_OP = 'INSERT' THEN
                        PERFORM pg_notify('agw_durable_ready', NEW.project_conversation_id::text);
                        RETURN NULL;
                    END IF;

                    IF NOT OLD.scope_backfilled
                        OR OLD.project_id IS DISTINCT FROM NEW.project_id
                        OR OLD.project_conversation_id IS DISTINCT FROM NEW.project_conversation_id THEN
                        PERFORM pg_notify('agw_durable_ready', NEW.project_conversation_id::text);
                    ELSIF NEW.status IN (0, 3) AND NEW.status <> OLD.status THEN
                        PERFORM pg_notify('agw_durable_ready', '');
                    END IF;

                    IF NEW.last_event_sequence <> OLD.last_event_sequence
                        OR (NEW.status IN (4, 5, 6) AND NEW.status <> OLD.status) THEN
                        PERFORM pg_notify('agw_durable_events', NEW.id::text);
                    END IF;
                    RETURN NULL;
                END;
                $agw$;

                CREATE TRIGGER agw_durable_execution_changed
                    AFTER INSERT OR UPDATE OF status, last_event_sequence, scope_backfilled, project_id, project_conversation_id
                    ON durable_execution
                    FOR EACH ROW
                    EXECUTE FUNCTION agw_signal_durable_execution();
                """
            );
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(
                """
                DROP TRIGGER agw_durable_execution_changed ON durable_execution;
                DROP FUNCTION agw_signal_durable_execution();
                DROP INDEX ix_durable_execution_ready_id;
                """
            );
        }
    }
}

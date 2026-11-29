using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Agw.Migrations.Postgres.Migrations
{
    /// <inheritdoc />
    public partial class UnifyExecutionTraceStorage : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropPrimaryKey(name: "pk_agentflow_trace", table: "agentflow_trace");

            migrationBuilder.DropIndex(
                name: "ix_agentflow_trace_project_id_context_id_task_id_start_time_utc",
                table: "agentflow_trace"
            );

            migrationBuilder.RenameTable(name: "agentflow_trace", newName: "trace");

            migrationBuilder.RenameIndex(
                name: "ix_agentflow_trace_agentflow_id_node_id_start_time_utc",
                table: "trace",
                newName: "ix_trace_agentflow_id_node_id_start_time_utc"
            );

            migrationBuilder.RenameColumn(name: "context_id", table: "trace", newName: "legacy_context_id");

            migrationBuilder.AlterColumn<int>(
                name: "status",
                table: "trace",
                type: "integer",
                nullable: true,
                oldClrType: typeof(int),
                oldType: "integer"
            );

            migrationBuilder.AlterColumn<string>(
                name: "legacy_context_id",
                table: "trace",
                type: "character varying(64)",
                maxLength: 64,
                nullable: true,
                oldClrType: typeof(string),
                oldType: "character varying(64)",
                oldMaxLength: 64
            );

            migrationBuilder.AlterColumn<string>(
                name: "node_kind",
                table: "trace",
                type: "character varying(32)",
                maxLength: 32,
                nullable: true,
                oldClrType: typeof(string),
                oldType: "character varying(32)",
                oldMaxLength: 32
            );

            migrationBuilder.AlterColumn<string>(
                name: "node_id",
                table: "trace",
                type: "character varying(200)",
                maxLength: 200,
                nullable: true,
                oldClrType: typeof(string),
                oldType: "character varying(200)",
                oldMaxLength: 200
            );

            migrationBuilder.AlterColumn<string>(
                name: "input",
                table: "trace",
                type: "text",
                nullable: true,
                oldClrType: typeof(string),
                oldType: "text"
            );

            migrationBuilder.AlterColumn<long>(
                name: "duration_milliseconds",
                table: "trace",
                type: "bigint",
                nullable: true,
                oldClrType: typeof(long),
                oldType: "bigint"
            );

            migrationBuilder.AlterColumn<Guid>(
                name: "agentflow_id",
                table: "trace",
                type: "uuid",
                nullable: true,
                oldClrType: typeof(Guid),
                oldType: "uuid"
            );

            migrationBuilder.AddColumn<Guid>(name: "conversation_id", table: "trace", type: "uuid", nullable: true);

            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "end_time_utc",
                table: "trace",
                type: "timestamp with time zone",
                nullable: true
            );

            migrationBuilder.AddColumn<string>(name: "name", table: "trace", type: "text", nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "parent_span_id",
                table: "trace",
                type: "character varying(16)",
                maxLength: 16,
                nullable: true
            );

            migrationBuilder.AddColumn<string>(name: "payload", table: "trace", type: "text", nullable: true);

            migrationBuilder.AddColumn<string>(name: "source", table: "trace", type: "text", nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "span_id",
                table: "trace",
                type: "character varying(16)",
                maxLength: 16,
                nullable: true
            );

            migrationBuilder.AddColumn<int>(name: "status_code", table: "trace", type: "integer", nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "trace_id",
                table: "trace",
                type: "character varying(32)",
                maxLength: 32,
                nullable: true
            );

            migrationBuilder.AddColumn<Guid>(name: "turn_id", table: "trace", type: "uuid", nullable: true);

            migrationBuilder.Sql(
                """
                UPDATE "trace"
                SET "extra" = jsonb_set(
                    COALESCE("extra"::jsonb, '{}'::jsonb),
                    '{legacyTaskId}',
                    to_jsonb("task_id"::text),
                    true
                )::text;

                UPDATE "trace" AS trace
                SET "conversation_id" = conversation."id"
                FROM "project_conversation" AS conversation
                WHERE conversation."project_id" = trace."project_id"
                    AND conversation."context_id" = trace."legacy_context_id";
                """
            );

            migrationBuilder.DropColumn(name: "task_id", table: "trace");

            migrationBuilder.AddPrimaryKey(name: "pk_trace", table: "trace", column: "id");

            migrationBuilder.CreateIndex(
                name: "ix_trace_project_id_conversation_id",
                table: "trace",
                columns: new[] { "project_id", "conversation_id" }
            );

            migrationBuilder.CreateIndex(
                name: "ix_trace_project_id_legacy_context_id_start_time_utc",
                table: "trace",
                columns: new[] { "project_id", "legacy_context_id", "start_time_utc" }
            );

            migrationBuilder.CreateIndex(
                name: "ix_trace_trace_id_span_id",
                table: "trace",
                columns: new[] { "trace_id", "span_id" },
                unique: true
            );
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql("DELETE FROM \"trace\" WHERE \"trace_id\" IS NOT NULL;");

            migrationBuilder.DropPrimaryKey(name: "pk_trace", table: "trace");

            migrationBuilder.DropIndex(name: "ix_trace_project_id_conversation_id", table: "trace");

            migrationBuilder.DropIndex(name: "ix_trace_project_id_legacy_context_id_start_time_utc", table: "trace");

            migrationBuilder.DropIndex(name: "ix_trace_trace_id_span_id", table: "trace");

            migrationBuilder.AddColumn<Guid>(name: "task_id", table: "trace", type: "uuid", nullable: true);

            migrationBuilder.Sql(
                """
                UPDATE "trace"
                SET "task_id" = ("extra"::jsonb ->> 'legacyTaskId')::uuid;

                UPDATE "trace"
                SET "extra" = ("extra"::jsonb - 'legacyTaskId')::text
                WHERE "extra"::jsonb ? 'legacyTaskId';
                """
            );

            migrationBuilder.AlterColumn<Guid>(
                name: "task_id",
                table: "trace",
                type: "uuid",
                nullable: false,
                oldClrType: typeof(Guid),
                oldType: "uuid",
                oldNullable: true
            );

            migrationBuilder.RenameColumn(name: "legacy_context_id", table: "trace", newName: "context_id");

            migrationBuilder.AlterColumn<string>(
                name: "context_id",
                table: "trace",
                type: "character varying(64)",
                maxLength: 64,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "character varying(64)",
                oldMaxLength: 64,
                oldNullable: true
            );

            migrationBuilder.AlterColumn<int>(
                name: "status",
                table: "trace",
                type: "integer",
                nullable: false,
                oldClrType: typeof(int),
                oldType: "integer",
                oldNullable: true
            );

            migrationBuilder.AlterColumn<string>(
                name: "node_kind",
                table: "trace",
                type: "character varying(32)",
                maxLength: 32,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "character varying(32)",
                oldMaxLength: 32,
                oldNullable: true
            );

            migrationBuilder.AlterColumn<string>(
                name: "node_id",
                table: "trace",
                type: "character varying(200)",
                maxLength: 200,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "character varying(200)",
                oldMaxLength: 200,
                oldNullable: true
            );

            migrationBuilder.AlterColumn<string>(
                name: "input",
                table: "trace",
                type: "text",
                nullable: false,
                oldClrType: typeof(string),
                oldType: "text",
                oldNullable: true
            );

            migrationBuilder.AlterColumn<long>(
                name: "duration_milliseconds",
                table: "trace",
                type: "bigint",
                nullable: false,
                oldClrType: typeof(long),
                oldType: "bigint",
                oldNullable: true
            );

            migrationBuilder.AlterColumn<Guid>(
                name: "agentflow_id",
                table: "trace",
                type: "uuid",
                nullable: false,
                oldClrType: typeof(Guid),
                oldType: "uuid",
                oldNullable: true
            );

            migrationBuilder.DropColumn(name: "conversation_id", table: "trace");

            migrationBuilder.DropColumn(name: "end_time_utc", table: "trace");

            migrationBuilder.DropColumn(name: "name", table: "trace");

            migrationBuilder.DropColumn(name: "parent_span_id", table: "trace");

            migrationBuilder.DropColumn(name: "payload", table: "trace");

            migrationBuilder.DropColumn(name: "source", table: "trace");

            migrationBuilder.DropColumn(name: "span_id", table: "trace");

            migrationBuilder.DropColumn(name: "status_code", table: "trace");

            migrationBuilder.DropColumn(name: "trace_id", table: "trace");

            migrationBuilder.DropColumn(name: "turn_id", table: "trace");

            migrationBuilder.RenameTable(name: "trace", newName: "agentflow_trace");

            migrationBuilder.RenameIndex(
                name: "ix_trace_agentflow_id_node_id_start_time_utc",
                table: "agentflow_trace",
                newName: "ix_agentflow_trace_agentflow_id_node_id_start_time_utc"
            );

            migrationBuilder.AddPrimaryKey(name: "pk_agentflow_trace", table: "agentflow_trace", column: "id");

            migrationBuilder.CreateIndex(
                name: "ix_agentflow_trace_project_id_context_id_task_id_start_time_utc",
                table: "agentflow_trace",
                columns: new[] { "project_id", "context_id", "task_id", "start_time_utc" }
            );
        }
    }
}

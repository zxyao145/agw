using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Agw.Migrations.Sqlite.Migrations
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
                type: "INTEGER",
                nullable: true,
                oldClrType: typeof(int),
                oldType: "INTEGER"
            );

            migrationBuilder.AlterColumn<string>(
                name: "legacy_context_id",
                table: "trace",
                type: "TEXT",
                maxLength: 64,
                nullable: true,
                oldClrType: typeof(string),
                oldType: "TEXT",
                oldMaxLength: 64
            );

            migrationBuilder.AlterColumn<string>(
                name: "node_kind",
                table: "trace",
                type: "TEXT",
                maxLength: 32,
                nullable: true,
                oldClrType: typeof(string),
                oldType: "TEXT",
                oldMaxLength: 32
            );

            migrationBuilder.AlterColumn<string>(
                name: "node_id",
                table: "trace",
                type: "TEXT",
                maxLength: 200,
                nullable: true,
                oldClrType: typeof(string),
                oldType: "TEXT",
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
                type: "INTEGER",
                nullable: true,
                oldClrType: typeof(long),
                oldType: "INTEGER"
            );

            migrationBuilder.AlterColumn<Guid>(
                name: "agentflow_id",
                table: "trace",
                type: "TEXT",
                nullable: true,
                oldClrType: typeof(Guid),
                oldType: "TEXT"
            );

            migrationBuilder.AddColumn<Guid>(name: "conversation_id", table: "trace", type: "TEXT", nullable: true);

            migrationBuilder.AddColumn<DateTimeOffset>(
                name: "end_time_utc",
                table: "trace",
                type: "TEXT",
                nullable: true
            );

            migrationBuilder.AddColumn<string>(name: "name", table: "trace", type: "text", nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "parent_span_id",
                table: "trace",
                type: "TEXT",
                maxLength: 16,
                nullable: true
            );

            migrationBuilder.AddColumn<string>(name: "payload", table: "trace", type: "text", nullable: true);

            migrationBuilder.AddColumn<string>(name: "source", table: "trace", type: "text", nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "span_id",
                table: "trace",
                type: "TEXT",
                maxLength: 16,
                nullable: true
            );

            migrationBuilder.AddColumn<int>(name: "status_code", table: "trace", type: "INTEGER", nullable: true);

            migrationBuilder.AddColumn<string>(
                name: "trace_id",
                table: "trace",
                type: "TEXT",
                maxLength: 32,
                nullable: true
            );

            migrationBuilder.AddColumn<Guid>(name: "turn_id", table: "trace", type: "TEXT", nullable: true);

            migrationBuilder.Sql(
                """
                UPDATE "trace"
                SET "extra" = json_set(COALESCE("extra", '{}'), '$.legacyTaskId', "task_id");

                UPDATE "trace"
                SET "conversation_id" = (
                    SELECT conversation."id"
                    FROM "project_conversation" AS conversation
                    WHERE conversation."project_id" = "trace"."project_id"
                        AND conversation."context_id" = "trace"."legacy_context_id"
                    LIMIT 1
                )
                WHERE EXISTS (
                    SELECT 1
                    FROM "project_conversation" AS conversation
                    WHERE conversation."project_id" = "trace"."project_id"
                        AND conversation."context_id" = "trace"."legacy_context_id"
                );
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

            migrationBuilder.AddColumn<Guid>(name: "task_id", table: "trace", type: "TEXT", nullable: true);

            migrationBuilder.Sql(
                """
                UPDATE "trace"
                SET "task_id" = json_extract("extra", '$.legacyTaskId');

                UPDATE "trace"
                SET "extra" = json_remove("extra", '$.legacyTaskId')
                WHERE json_type("extra", '$.legacyTaskId') IS NOT NULL;
                """
            );

            migrationBuilder.AlterColumn<Guid>(
                name: "task_id",
                table: "trace",
                type: "TEXT",
                nullable: false,
                oldClrType: typeof(Guid),
                oldType: "TEXT",
                oldNullable: true
            );

            migrationBuilder.RenameColumn(name: "legacy_context_id", table: "trace", newName: "context_id");

            migrationBuilder.AlterColumn<string>(
                name: "context_id",
                table: "trace",
                type: "TEXT",
                maxLength: 64,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "TEXT",
                oldMaxLength: 64,
                oldNullable: true
            );

            migrationBuilder.AlterColumn<int>(
                name: "status",
                table: "trace",
                type: "INTEGER",
                nullable: false,
                oldClrType: typeof(int),
                oldType: "INTEGER",
                oldNullable: true
            );

            migrationBuilder.AlterColumn<string>(
                name: "node_kind",
                table: "trace",
                type: "TEXT",
                maxLength: 32,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "TEXT",
                oldMaxLength: 32,
                oldNullable: true
            );

            migrationBuilder.AlterColumn<string>(
                name: "node_id",
                table: "trace",
                type: "TEXT",
                maxLength: 200,
                nullable: false,
                oldClrType: typeof(string),
                oldType: "TEXT",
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
                type: "INTEGER",
                nullable: false,
                oldClrType: typeof(long),
                oldType: "INTEGER",
                oldNullable: true
            );

            migrationBuilder.AlterColumn<Guid>(
                name: "agentflow_id",
                table: "trace",
                type: "TEXT",
                nullable: false,
                oldClrType: typeof(Guid),
                oldType: "TEXT",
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

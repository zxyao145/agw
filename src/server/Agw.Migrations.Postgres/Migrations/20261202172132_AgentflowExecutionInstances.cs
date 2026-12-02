using System;
using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Agw.Migrations.Postgres.Migrations
{
    /// <inheritdoc />
    public partial class AgentflowExecutionInstances : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropIndex(
                name: "ux_project_conversation_binding_active",
                table: "project_conversation_binding"
            );

            migrationBuilder.DropIndex(
                name: "ux_project_conversation_binding_session",
                table: "project_conversation_binding"
            );

            migrationBuilder.DropIndex(name: "ix_execution_steer_turn_id_status", table: "execution_steer");

            migrationBuilder.DropColumn(name: "is_manager", table: "agentflow_block_member");

            migrationBuilder.AddColumn<string>(
                name: "agentflow_node_id",
                table: "project_conversation_binding",
                type: "character varying(512)",
                maxLength: 512,
                nullable: false,
                defaultValue: ""
            );

            migrationBuilder.AddColumn<string>(
                name: "provider_turns_json",
                table: "project_conversation_binding",
                type: "text",
                nullable: true
            );

            migrationBuilder.AddColumn<Guid>(
                name: "execution_id",
                table: "execution_steer",
                type: "uuid",
                nullable: true
            );

            migrationBuilder.AddColumn<int>(
                name: "segment_index",
                table: "execution_steer",
                type: "integer",
                nullable: true
            );

            migrationBuilder.CreateTable(
                name: "agentflow_node_mode_request",
                columns: table => new
                {
                    project_conversation_id = table.Column<Guid>(type: "uuid", nullable: false),
                    agentflow_node_id = table.Column<string>(
                        type: "character varying(512)",
                        maxLength: 512,
                        nullable: false
                    ),
                    agentflow_id = table.Column<Guid>(type: "uuid", nullable: false),
                    node_path = table.Column<string>(type: "text", nullable: false),
                    agent_id = table.Column<Guid>(type: "uuid", nullable: false),
                    mode = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: false),
                    create_time = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    create_by = table.Column<string>(type: "text", nullable: true),
                    update_time = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    update_by = table.Column<string>(type: "text", nullable: true),
                },
                constraints: table =>
                {
                    table.PrimaryKey(
                        "pk_agentflow_node_mode_request",
                        x => new { x.project_conversation_id, x.agentflow_node_id }
                    );
                }
            );

            migrationBuilder.CreateTable(
                name: "execution_flow_model_call",
                columns: table => new
                {
                    turn_id = table.Column<Guid>(type: "uuid", nullable: false),
                    agentflow_node_id = table.Column<string>(
                        type: "character varying(512)",
                        maxLength: 512,
                        nullable: false
                    ),
                    segment_index = table.Column<int>(type: "integer", nullable: false),
                    call_index = table.Column<int>(type: "integer", nullable: false),
                    response_json = table.Column<string>(type: "text", nullable: false),
                    create_time = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    create_by = table.Column<string>(type: "text", nullable: true),
                    update_time = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    update_by = table.Column<string>(type: "text", nullable: true),
                },
                constraints: table =>
                {
                    table.PrimaryKey(
                        "pk_execution_flow_model_call",
                        x => new
                        {
                            x.turn_id,
                            x.agentflow_node_id,
                            x.segment_index,
                            x.call_index,
                        }
                    );
                }
            );

            migrationBuilder.CreateTable(
                name: "execution_instance",
                columns: table => new
                {
                    id = table.Column<Guid>(type: "uuid", nullable: false),
                    turn_id = table.Column<Guid>(type: "uuid", nullable: false),
                    agentflow_node_id = table.Column<string>(
                        type: "character varying(512)",
                        maxLength: 512,
                        nullable: false
                    ),
                    node_path = table.Column<string>(type: "text", nullable: false),
                    activation_index = table.Column<int>(type: "integer", nullable: false),
                    segment_index = table.Column<int>(type: "integer", nullable: false),
                    status = table.Column<short>(type: "smallint", nullable: false),
                    steerable = table.Column<bool>(type: "boolean", nullable: false),
                    requested_mode = table.Column<string>(type: "character varying(32)", maxLength: 32, nullable: true),
                    input_json = table.Column<string>(type: "text", nullable: false),
                    checkpoint_json = table.Column<string>(type: "text", nullable: true),
                    result_json = table.Column<string>(type: "text", nullable: true),
                    create_time = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: false),
                    create_by = table.Column<string>(type: "text", nullable: true),
                    update_time = table.Column<DateTimeOffset>(type: "timestamp with time zone", nullable: true),
                    update_by = table.Column<string>(type: "text", nullable: true),
                },
                constraints: table =>
                {
                    table.PrimaryKey("pk_execution_instance", x => x.id);
                }
            );

            migrationBuilder.CreateIndex(
                name: "ux_project_conversation_binding_active",
                table: "project_conversation_binding",
                columns: new[] { "project_conversation_id", "agent_id", "external_agent_name", "agentflow_node_id" },
                unique: true,
                filter: "is_active = TRUE"
            );

            migrationBuilder.CreateIndex(
                name: "ux_project_conversation_binding_session",
                table: "project_conversation_binding",
                columns: new[]
                {
                    "project_conversation_id",
                    "agent_id",
                    "external_agent_name",
                    "provider_session_id",
                    "agentflow_node_id",
                },
                unique: true
            );

            migrationBuilder.CreateIndex(
                name: "ix_execution_steer_turn_id_status_execution_id",
                table: "execution_steer",
                columns: new[] { "turn_id", "status", "execution_id" }
            );

            migrationBuilder.CreateIndex(
                name: "ix_execution_instance_turn_id_agentflow_node_id",
                table: "execution_instance",
                columns: new[] { "turn_id", "agentflow_node_id" },
                unique: true,
                filter: "status = 0"
            );

            migrationBuilder.CreateIndex(
                name: "ix_execution_instance_turn_id_agentflow_node_id_activation_ind",
                table: "execution_instance",
                columns: new[] { "turn_id", "agentflow_node_id", "activation_index" },
                unique: true
            );
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropTable(name: "agentflow_node_mode_request");

            migrationBuilder.DropTable(name: "execution_flow_model_call");

            migrationBuilder.DropTable(name: "execution_instance");

            migrationBuilder.DropIndex(
                name: "ux_project_conversation_binding_active",
                table: "project_conversation_binding"
            );

            migrationBuilder.DropIndex(
                name: "ux_project_conversation_binding_session",
                table: "project_conversation_binding"
            );

            migrationBuilder.DropIndex(
                name: "ix_execution_steer_turn_id_status_execution_id",
                table: "execution_steer"
            );

            migrationBuilder.DropColumn(name: "agentflow_node_id", table: "project_conversation_binding");

            migrationBuilder.DropColumn(name: "provider_turns_json", table: "project_conversation_binding");

            migrationBuilder.DropColumn(name: "execution_id", table: "execution_steer");

            migrationBuilder.DropColumn(name: "segment_index", table: "execution_steer");

            migrationBuilder.AddColumn<bool>(
                name: "is_manager",
                table: "agentflow_block_member",
                type: "boolean",
                nullable: false,
                defaultValue: false
            );

            migrationBuilder.CreateIndex(
                name: "ux_project_conversation_binding_active",
                table: "project_conversation_binding",
                columns: new[] { "project_conversation_id", "agent_id", "external_agent_name" },
                unique: true,
                filter: "is_active = TRUE"
            );

            migrationBuilder.CreateIndex(
                name: "ux_project_conversation_binding_session",
                table: "project_conversation_binding",
                columns: new[] { "project_conversation_id", "agent_id", "external_agent_name", "provider_session_id" },
                unique: true
            );

            migrationBuilder.CreateIndex(
                name: "ix_execution_steer_turn_id_status",
                table: "execution_steer",
                columns: new[] { "turn_id", "status" }
            );
        }
    }
}

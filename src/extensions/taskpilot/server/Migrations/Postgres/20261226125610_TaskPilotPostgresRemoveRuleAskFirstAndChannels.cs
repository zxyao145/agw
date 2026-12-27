using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Agw.Extensions.TaskPilot.Migrations.Postgres
{
    /// <inheritdoc />
    public partial class TaskPilotPostgresRemoveRuleAskFirstAndChannels : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(name: "ask_first_json", table: "zext_019a4c175f007a808b3d2b732f48a101_rule");

            migrationBuilder.DropColumn(name: "channels_json", table: "zext_019a4c175f007a808b3d2b732f48a101_rule");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "ask_first_json",
                table: "zext_019a4c175f007a808b3d2b732f48a101_rule",
                type: "text",
                nullable: false,
                defaultValue: "[]"
            );

            migrationBuilder.AddColumn<string>(
                name: "channels_json",
                table: "zext_019a4c175f007a808b3d2b732f48a101_rule",
                type: "text",
                nullable: false,
                defaultValue: "[]"
            );
        }
    }
}

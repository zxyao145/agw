using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Agw.Extensions.TaskPilot.Migrations.Sqlite
{
    /// <inheritdoc />
    public partial class TaskPilotSqliteRemoveRuleSkill : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.DropColumn(name: "skill", table: "zext_019a4c175f007a808b3d2b732f48a101_rule");
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.AddColumn<string>(
                name: "skill",
                table: "zext_019a4c175f007a808b3d2b732f48a101_rule",
                type: "TEXT",
                nullable: true
            );
        }
    }
}

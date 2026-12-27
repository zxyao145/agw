using Microsoft.EntityFrameworkCore.Migrations;

#nullable disable

namespace Agw.Migrations.Postgres.Migrations
{
    /// <inheritdoc />
    public partial class NormalizeEventSources : Migration
    {
        /// <inheritdoc />
        protected override void Up(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(
                """
                UPDATE event_source SET ce_source = NULLIF(ltrim(ce_source, '/'), '') WHERE ce_source LIKE '/%';
                UPDATE event SET ce_source = NULLIF(ltrim(ce_source, '/'), '') WHERE ce_source LIKE '/%';
                """
            );
        }

        /// <inheritdoc />
        protected override void Down(MigrationBuilder migrationBuilder)
        {
            migrationBuilder.Sql(
                """
                UPDATE event_source SET ce_source = '/' || ce_source WHERE ce_source LIKE 'agw/%';
                UPDATE event SET ce_source = '/' || ce_source WHERE ce_source LIKE 'agw/%';
                """
            );
        }
    }
}

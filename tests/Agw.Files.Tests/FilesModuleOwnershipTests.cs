using Agw.Files.Api;
using Agw.Files.Application.Files;

namespace Agw.Files.Tests;

public class FilesModuleOwnershipTests
{
    [Fact]
    public void FilesController_LivesInAgwFilesAssembly()
    {
        Assert.Equal("Agw.Files", typeof(FilesController).Assembly.GetName().Name);
    }

    [Fact]
    public void FilesController_DependsOnlyOnApplicationService()
    {
        var constructor = Assert.Single(typeof(FilesController).GetConstructors());
        var parameterTypes = constructor.GetParameters().Select(parameter => parameter.ParameterType).ToArray();

        Assert.Equal([typeof(FileAppService)], parameterTypes);
    }

    [Theory]
    [InlineData("Agw.Files.Api.Dtos.FileListResponse")]
    [InlineData("Agw.Files.Abstracts.IAgwFileSystem")]
    [InlineData("Agw.Files.Abstracts.IAgwFileSystemResolver")]
    [InlineData("Agw.Files.Abstracts.IProjectFileSystemConfigurationProvider")]
    [InlineData("Agw.Files.Abstracts.IGitCommandService")]
    public void SdkType_LivesInAgwFilesAssembly(string typeName)
    {
        var sdkType = typeof(FilesController).Assembly.GetType(typeName);

        Assert.NotNull(sdkType);
    }
}

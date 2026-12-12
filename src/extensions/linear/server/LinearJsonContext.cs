using System.Text.Json;
using System.Text.Json.Serialization;

namespace Agw.Extensions.Linear;

[JsonSourceGenerationOptions(JsonSerializerDefaults.Web, GenerationMode = JsonSourceGenerationMode.Metadata)]
[JsonSerializable(typeof(LinearIssueProperties))]
[JsonSerializable(typeof(LinearIssue))]
[JsonSerializable(typeof(LinearComment))]
[JsonSerializable(typeof(LinearGraphQlRequest<LinearIssueCreateVariables>))]
[JsonSerializable(typeof(LinearGraphQlRequest<LinearIssueUpdateVariables>))]
[JsonSerializable(typeof(LinearGraphQlRequest<LinearCommentCreateVariables>))]
[JsonSerializable(typeof(LinearGraphQlResponse<LinearIssueCreateData>))]
[JsonSerializable(typeof(LinearGraphQlResponse<LinearIssueUpdateData>))]
[JsonSerializable(typeof(LinearGraphQlResponse<LinearCommentCreateData>))]
[JsonSerializable(typeof(Dictionary<string, object?>))]
[JsonSerializable(typeof(Guid))]
[JsonSerializable(typeof(Guid[]))]
[JsonSerializable(typeof(string))]
[JsonSerializable(typeof(int))]
[JsonSerializable(typeof(object))]
internal partial class LinearJsonContext : JsonSerializerContext { }

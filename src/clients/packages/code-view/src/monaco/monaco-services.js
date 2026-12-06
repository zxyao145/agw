import { ILanguageFeaturesService } from "monaco-editor/editor/common/services/languageFeatures";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices";

// 隔离 Monaco 未提供类型声明的服务。Isolate the Monaco services that ship without type declarations.
export function getDocumentFormattingProviders() {
  return StandaloneServices.get(ILanguageFeaturesService).documentFormattingEditProvider;
}

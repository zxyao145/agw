export interface ModelProviderOption {
  id: string;
  modelName: string;
  providerName: string;
}

export interface ModelTextGenerationRequest {
  modelProviderId: string;
  userPrompt: string;
  instructions?: string;
}

export interface ModelsApi {
  /** 列出当前 Server 配置的模型，需要 models 权限。Lists configured models on the current Server. Requires models. */
  list(options?: { signal?: AbortSignal }): Promise<ModelProviderOption[]>;
  /** 使用指定模型生成文本，需要 models 权限。Generates text with the selected model. Requires models. */
  generateText(
    request: ModelTextGenerationRequest,
    options?: { signal?: AbortSignal },
  ): Promise<string>;
}

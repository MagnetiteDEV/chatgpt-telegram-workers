export interface ProviderPreset {
  name: string;
  baseUrl: string;
  keyVar: string;
  model: string;
  keyOptional?: boolean;
  // "list": only freeModels are free; "paid": no free models (explicit pick = consent)
  free: "all" | "keyless" | "data" | "list" | "paid";
  freeModels?: string[];
  // Extra chat-completions body fields (e.g. Z.AI thinking off: Flash models
  // otherwise burn the reply timeout on reasoning and return empty content)
  extra?: Record<string, unknown>;
}

export const PROVIDERS: Record<string, ProviderPreset> = {
  nim: { name: "NVIDIA NIM", baseUrl: "https://integrate.api.nvidia.com/v1", keyVar: "NVIDIA_API_KEY", model: "nvidia/nemotron-3.5-lightning-30b-a3b", free: "all" },
  openrouter: { name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", keyVar: "OPENROUTER_API_KEY", model: "nvidia/nemotron-3-super-120b-a12b:free", free: "data" },
  mistral: { name: "Mistral", baseUrl: "https://api.mistral.ai/v1", keyVar: "MISTRAL_API_KEY", model: "ministral-14b-latest", free: "all" },
  ovh: { name: "OVHcloud", baseUrl: "https://oai.endpoints.kepler.ai.cloud.ovh.net/v1", keyVar: "OVH_API_KEY", model: "gpt-oss-120b", keyOptional: true, free: "keyless" },
  llm7: { name: "LLM7.io", baseUrl: "https://api.llm7.io/v1", keyVar: "LLM7_API_KEY", model: "GLM-5.3-Flash", keyOptional: true, free: "data" },
  groq: { name: "Groq", baseUrl: "https://api.groq.com/openai/v1", keyVar: "GROQ_API_KEY", model: "llama-3.3-70b-versatile", free: "all" },
  gemini: { name: "Gemini", baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai", keyVar: "GEMINI_API_KEY", model: "gemini-3.5-flash-lite", free: "all" },
  // Chinese labs, direct. Z.AI Flash models are $0 on the API; Qwen (Singapore
  // region) grants ~1M free tokens per model for 90 days, then pay-as-you-go,
  // so only the listed models are treated as free and the rest stay guarded.
  zai: { name: "Z.AI (GLM)", baseUrl: "https://api.z.ai/api/paas/v4", keyVar: "ZAI_API_KEY", model: "glm-4.7-flash", free: "list", freeModels: ["glm-4.7-flash", "glm-4.5-flash", "glm-4.6v-flash"], extra: { thinking: { type: "disabled" } } },
  qwen: { name: "Qwen (Alibaba)", baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1", keyVar: "DASHSCOPE_API_KEY", model: "qwen3.8-flash", free: "list", freeModels: ["qwen3.8-flash", "qwen3.7-plus", "qwen3.8-27b"] },
  // Paid, no free tier. Shown with a money marker in the panel; picking the
  // provider or a model by button counts as consent, text commands keep /keep.
  deepseek: { name: "DeepSeek", baseUrl: "https://api.deepseek.com", keyVar: "DEEPSEEK_API_KEY", model: "deepseek-flash", free: "paid" },
  openai: { name: "OpenAI (ChatGPT)", baseUrl: "https://api.openai.com/v1", keyVar: "OPENAI_API_KEY", model: "gpt-6-luna", free: "paid" },
};

import { existsSync, readFileSync } from "node:fs";

type ExecutionTraceServices = {
  tempo: { query: string; grpc: string; http: string };
  jaeger?: { query: string; grpc: string };
  ollama?: { endpoint: string; model: string };
};

const path = ".scratch/execution-trace-services.json";
export const executionTraceServices: ExecutionTraceServices = existsSync(path)
  ? JSON.parse(readFileSync(path, "utf8"))
  : {
      tempo: {
        query: "http://127.0.0.1:3200",
        grpc: "http://127.0.0.1:4327",
        http: "http://127.0.0.1:4328",
      },
    };

import "dotenv/config";
import {
  GoogleGenAI,
  Schema,
  GenerateContentResponse,
} from "@google/genai";

export const MODELO_GEMINI =
  process.env.GEMINI_MODEL?.trim() || "gemini-3.8-flash";
export const MODELO_FALLBACK =
  process.env.GEMINI_FALLBACK_MODEL?.trim() || "";

const MAX_TENTATIVAS_PADRAO = 4;
const ESPERA_BASE_MS = 2000;
const JITTER_MAX_MS = 500;

let clienteCache: GoogleGenAI | null = null;

export function obterClienteGemini(): GoogleGenAI {
  if (clienteCache) return clienteCache;

  const apiKey = process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("Variável GEMINI_API_KEY não definida no arquivo .env.");
  }

  clienteCache = new GoogleGenAI({ apiKey });
  return clienteCache;
}

export function aguardar(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function ehErroTransitorioGemini(err: unknown): boolean {
  if (!err) return false;

  const obj = err as Record<string, unknown>;
  const erroInterno =
    typeof obj.error === "object" && obj.error !== null
      ? (obj.error as Record<string, unknown>)
      : undefined;

  const statusNumerico = Number(
    obj.status ?? obj.code ?? erroInterno?.code ?? NaN
  );
  if (statusNumerico === 503 || statusNumerico === 429) {
    return true;
  }

  const statusTexto = String(erroInterno?.status ?? "");
  if (/^(UNAVAILABLE|RESOURCE_EXHAUSTED)$/i.test(statusTexto)) {
    return true;
  }

  const mensagem = err instanceof Error ? err.message : String(err);
  return /\b(503|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED/i.test(mensagem);
}

export interface OpcoesJsonEstruturado {
  prompt: string;
  schema: Schema;
  systemInstruction?: string;
  temperature?: number;
  maxTentativas?: number;
}

async function chamarModeloComRetry(
  ai: GoogleGenAI,
  modelo: string,
  opcoes: OpcoesJsonEstruturado,
  maxTentativas: number
): Promise<GenerateContentResponse> {
  let ultimoErro: unknown;

  for (let tentativa = 1; tentativa <= maxTentativas; tentativa++) {
    try {
      return await ai.models.generateContent({
        model: modelo,
        contents: opcoes.prompt,
        config: {
          ...(opcoes.systemInstruction
            ? { systemInstruction: opcoes.systemInstruction }
            : {}),
          responseMimeType: "application/json",
          responseSchema: opcoes.schema,
          temperature: opcoes.temperature ?? 0.2,
        },
      });
    } catch (err) {
      ultimoErro = err;

      if (tentativa < maxTentativas && ehErroTransitorioGemini(err)) {
        const jitter = Math.floor(Math.random() * (JITTER_MAX_MS + 1));
        const esperaMs = ESPERA_BASE_MS * Math.pow(2, tentativa - 1) + jitter;
        console.warn(
          `  ! [${modelo}] Erro transitório (503/429/UNAVAILABLE) na tentativa ${tentativa}/${maxTentativas}. Aguardando ${esperaMs}ms...`
        );
        await aguardar(esperaMs);
        continue;
      }

      throw err;
    }
  }

  throw ultimoErro;
}

export async function gerarJsonEstruturado<T>(
  opcoes: OpcoesJsonEstruturado
): Promise<{ dados: T; modeloUsado: string }> {
  const ai = obterClienteGemini();
  const maxTentativas = opcoes.maxTentativas ?? MAX_TENTATIVAS_PADRAO;

  let response: GenerateContentResponse;
  let modeloUsado = MODELO_GEMINI;

  try {
    response = await chamarModeloComRetry(
      ai,
      MODELO_GEMINI,
      opcoes,
      maxTentativas
    );
  } catch (errPrincipal) {
    if (MODELO_FALLBACK && MODELO_FALLBACK !== MODELO_GEMINI) {
      console.warn(
        `  ! Falha no modelo principal "${MODELO_GEMINI}". Tentando 1 vez com fallback "${MODELO_FALLBACK}"...`
      );
      modeloUsado = MODELO_FALLBACK;
      response = await chamarModeloComRetry(ai, MODELO_FALLBACK, opcoes, 1);
    } else {
      throw errPrincipal;
    }
  }

  const textoJson = response.text;
  if (!textoJson) {
    throw new Error("Resposta vazia da API do Gemini.");
  }

  const dados = JSON.parse(textoJson) as T;
  return { dados, modeloUsado };
}

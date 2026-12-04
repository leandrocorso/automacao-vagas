import "dotenv/config";
import {
  GoogleGenAI,
  Schema,
  GenerateContentResponse,
} from "@google/genai";

function parsearListaModelos(valor?: string): string[] {
  if (!valor) return [];
  return valor
    .split(",")
    .map((m) => m.trim())
    .filter(Boolean);
}

function deduplicarPreservandoOrdem(modelos: string[]): string[] {
  const vistos = new Set<string>();
  const resultado: string[] = [];

  for (const m of modelos) {
    const limpo = m.trim();
    if (!limpo || vistos.has(limpo)) continue;
    vistos.add(limpo);
    resultado.push(limpo);
  }

  return resultado;
}

export const MODELO_GEMINI =
  process.env.GEMINI_MODEL?.trim() || "gemini-3.8-flash";
export const MODELO_GEMINI_ANALISE =
  process.env.GEMINI_MODEL_ANALISE?.trim() || MODELO_GEMINI;
export const MODELO_GEMINI_MATERIAIS =
  process.env.GEMINI_MODEL_MATERIAIS?.trim() || MODELO_GEMINI;

export const MODELOS_FALLBACK = deduplicarPreservandoOrdem([
  ...parsearListaModelos(process.env.GEMINI_FALLBACK_MODELS),
  ...parsearListaModelos(process.env.GEMINI_FALLBACK_MODEL),
]);

export const MODELO_FALLBACK = MODELOS_FALLBACK[0] || "";

const MAX_TENTATIVAS_PADRAO = 3;
const MAX_TENTATIVAS_FALLBACK_PADRAO = 2;
const ESPERA_BASE_MS = 4000;
const ESPERA_MAX_MS = 30_000;
const ESPERA_RETRY_AFTER_MAX_MS = 60_000;
const COOLDOWN_MODELO_MS =
  Math.max(1000, Number(process.env.GEMINI_MODEL_COOLDOWN_MS) || 180_000);
const COOLDOWN_MODELO_INDISPONIVEL_MS = 600_000;
const COOLDOWN_COTA_DIARIA_MS = 3_600_000;

let clienteCache: GoogleGenAI | null = null;
const cooldownPorModelo = new Map<string, number>();
const modelosComCotaDiariaEsgotada = new Set<string>();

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

export function obterCadeiaModelos(
  modeloPrincipal = MODELO_GEMINI,
  fallbacksExtras?: string[]
): string[] {
  const principal = modeloPrincipal.trim() || MODELO_GEMINI;
  const fallbacks = fallbacksExtras ?? MODELOS_FALLBACK;
  return deduplicarPreservandoOrdem([principal, ...fallbacks]);
}

export function formatarResumoModelos(
  modeloPrincipal = MODELO_GEMINI,
  fallbacksExtras?: string[]
): string {
  const cadeia = obterCadeiaModelos(modeloPrincipal, fallbacksExtras);
  const [principal, ...fallbacks] = cadeia;
  if (fallbacks.length === 0) return principal;
  return `${principal} (fallbacks: ${fallbacks.join(", ")})`;
}

export function obterCooldownRestanteMs(
  modelo: string,
  agora = Date.now()
): number {
  const ate = cooldownPorModelo.get(modelo);
  if (!ate) return 0;
  const restante = ate - agora;
  if (restante <= 0) {
    cooldownPorModelo.delete(modelo);
    return 0;
  }
  return restante;
}

export function marcarCooldownModelo(
  modelo: string,
  duracaoMs = COOLDOWN_MODELO_MS,
  agora = Date.now()
): void {
  if (duracaoMs <= 0) return;
  cooldownPorModelo.set(modelo, agora + duracaoMs);
}

export function limparCooldownModelo(modelo: string): void {
  cooldownPorModelo.delete(modelo);
  modelosComCotaDiariaEsgotada.delete(modelo);
}

export function resetarCooldownsModelos(): void {
  cooldownPorModelo.clear();
  modelosComCotaDiariaEsgotada.clear();
}

export interface DetalhesErroGemini {
  codigo?: number;
  status?: string;
  transitorio: boolean;
  cotaDiariaEsgotada: boolean;
  modeloIndisponivel: boolean;
  retryAfterMs?: number;
  rotulo: string;
  mensagem: string;
}

export function parsearDuracaoTextoMs(texto: string): number | undefined {
  const matchRetryDelay = texto.match(
    /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i
  );
  if (matchRetryDelay?.[1]) {
    const segundos = Number(matchRetryDelay[1]);
    if (Number.isFinite(segundos) && segundos > 0) {
      return Math.ceil(segundos * 1000);
    }
  }

  const matchComposto = texto.match(
    /(?:retry\s+in|retry\s*after)\s+((?:\d+(?:\.\d+)?h)?(?:\d+(?:\.\d+)?m)?(?:\d+(?:\.\d+)?s)?)/i
  );
  const trecho = matchComposto?.[1];
  if (trecho) {
    const h = trecho.match(/(\d+(?:\.\d+)?)h/i);
    const m = trecho.match(/(\d+(?:\.\d+)?)m(?!s)/i);
    const s = trecho.match(/(\d+(?:\.\d+)?)s/i);
    if (h || m || s) {
      const totalSegundos =
        (h ? Number(h[1]) * 3600 : 0) +
        (m ? Number(m[1]) * 60 : 0) +
        (s ? Number(s[1]) : 0);
      if (Number.isFinite(totalSegundos) && totalSegundos > 0) {
        return Math.ceil(totalSegundos * 1000);
      }
    }
  }

  return undefined;
}

function extrairRetryAfterMs(
  obj: Record<string, unknown> | undefined,
  mensagem: string
): number | undefined {
  if (obj) {
    const response =
      typeof obj.response === "object" && obj.response !== null
        ? (obj.response as Record<string, unknown>)
        : undefined;
    const headers = (obj.headers ?? response?.headers) as
      | Record<string, unknown>
      | { get?: (nome: string) => string | null }
      | undefined;

    let headerRetryAfter: string | null = null;
    if (headers) {
      if (typeof (headers as { get?: unknown }).get === "function") {
        headerRetryAfter = (
          headers as { get: (n: string) => string | null }
        ).get("retry-after");
      } else {
        const rec = headers as Record<string, unknown>;
        const bruto = rec["retry-after"] ?? rec["Retry-After"];
        if (typeof bruto === "string" || typeof bruto === "number") {
          headerRetryAfter = String(bruto);
        }
      }
    }

    if (headerRetryAfter) {
      const segundos = Number(headerRetryAfter.trim());
      if (Number.isFinite(segundos) && segundos > 0) {
        return Math.ceil(segundos * 1000);
      }
      const dataMs = Date.parse(headerRetryAfter);
      if (Number.isFinite(dataMs)) {
        const diff = dataMs - Date.now();
        if (diff > 0) {
          return diff;
        }
      }
    }
  }

  return parsearDuracaoTextoMs(mensagem);
}

export function descreverErroGemini(err: unknown): DetalhesErroGemini {
  const mensagem = err instanceof Error ? err.message : String(err ?? "");
  const obj =
    err && typeof err === "object"
      ? (err as Record<string, unknown>)
      : undefined;
  const erroInterno =
    obj && typeof obj.error === "object" && obj.error !== null
      ? (obj.error as Record<string, unknown>)
      : undefined;

  const codigoBruto = obj
    ? Number(obj.status ?? obj.code ?? erroInterno?.code ?? NaN)
    : NaN;
  let codigo = Number.isFinite(codigoBruto) ? codigoBruto : undefined;
  if (codigo === undefined) {
    const matchCodigo = mensagem.match(
      /\b(400|401|403|404|429|500|502|503|504)\b/
    );
    if (matchCodigo) codigo = Number(matchCodigo[1]);
  }

  let status = erroInterno
    ? String(erroInterno.status ?? "").trim().toUpperCase()
    : "";
  if (!status) {
    const matchStatus = mensagem.match(
      /\b(UNAVAILABLE|RESOURCE_EXHAUSTED|INTERNAL|DEADLINE_EXCEEDED|NOT_FOUND)\b/i
    );
    if (matchStatus) status = matchStatus[1].toUpperCase();
  }

  const retryAfterMs = extrairRetryAfterMs(obj, mensagem);
  const cotaDiariaEsgotada =
    (codigo === 429 || status === "RESOURCE_EXHAUSTED") &&
    (/(?:PerDay|per\s+day|daily\s+limit)/i.test(mensagem) ||
      (retryAfterMs !== undefined && retryAfterMs >= 600_000));

  const modeloIndisponivel = codigo === 404 || status === "NOT_FOUND";
  const transitorio =
    codigo === 429 ||
    codigo === 500 ||
    codigo === 502 ||
    codigo === 503 ||
    codigo === 504 ||
    /^(UNAVAILABLE|RESOURCE_EXHAUSTED|INTERNAL|DEADLINE_EXCEEDED)$/.test(
      status
    ) ||
    /\b(ECONNRESET|ETIMEDOUT|fetch failed)\b/i.test(mensagem);

  const rotulo =
    [codigo, status || undefined].filter(Boolean).join(" ") ||
    (obj ? "ERRO_API" : "ERRO_DESCONHECIDO");

  return {
    codigo,
    status: status || undefined,
    transitorio,
    cotaDiariaEsgotada,
    modeloIndisponivel,
    retryAfterMs,
    rotulo,
    mensagem,
  };
}

export function ehErroTransitorioGemini(err: unknown): boolean {
  return descreverErroGemini(err).transitorio;
}

function calcularEsperaBackoffMs(
  tentativa: number,
  retryAfterMs?: number
): number {
  const exponencial = Math.min(
    ESPERA_MAX_MS,
    ESPERA_BASE_MS * Math.pow(2, Math.max(0, tentativa - 1))
  );
  const fatorJitter = 0.75 + Math.random() * 0.5;
  const comJitter = Math.round(exponencial * fatorJitter);

  if (retryAfterMs && retryAfterMs > comJitter) {
    return Math.min(ESPERA_RETRY_AFTER_MAX_MS, retryAfterMs);
  }
  return comJitter;
}

export interface OpcoesJsonEstruturado {
  prompt: string;
  schema: Schema;
  systemInstruction?: string;
  temperature?: number;
  maxTentativas?: number;
  maxTentativasFallback?: number;
  modelo?: string;
  fallbacks?: string[];
}

async function chamarModeloComRetry(
  ai: GoogleGenAI,
  modelo: string,
  opcoes: OpcoesJsonEstruturado,
  maxTentativas: number
): Promise<{ response: GenerateContentResponse; teveErroTransitorio: boolean }> {
  let ultimoErro: unknown;
  let teveErroTransitorio = false;

  for (let tentativa = 1; tentativa <= maxTentativas; tentativa++) {
    try {
      const response = await ai.models.generateContent({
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
      return { response, teveErroTransitorio };
    } catch (err) {
      ultimoErro = err;
      const detalhes = descreverErroGemini(err);
      if (detalhes.transitorio) {
        teveErroTransitorio = true;
      }

      if (
        tentativa < maxTentativas &&
        detalhes.transitorio &&
        !detalhes.cotaDiariaEsgotada
      ) {
        const esperaMs = calcularEsperaBackoffMs(
          tentativa,
          detalhes.retryAfterMs
        );
        console.warn(
          `  ! [${modelo}] Erro transitório (${detalhes.rotulo}) na tentativa ${tentativa}/${maxTentativas}. Aguardando ${esperaMs}ms...`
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
): Promise<{ dados: T; modeloUsado: string; teveErroTransitorio: boolean }> {
  const ai = obterClienteGemini();
  const maxTentativasPrincipal = opcoes.maxTentativas ?? MAX_TENTATIVAS_PADRAO;
  const maxTentativasFallback =
    opcoes.maxTentativasFallback ?? MAX_TENTATIVAS_FALLBACK_PADRAO;

  const cadeia = obterCadeiaModelos(opcoes.modelo ?? MODELO_GEMINI, opcoes.fallbacks);
  const agora = Date.now();
  const saudaveis = cadeia.filter(
    (m) => obterCooldownRestanteMs(m, agora) === 0
  );

  let ordemExecucao: Array<{ modelo: string; tentativas: number }>;

  if (saudaveis.length > 0) {
    ordemExecucao = saudaveis.map((modelo) => ({
      modelo,
      tentativas:
        modelo === cadeia[0] ? maxTentativasPrincipal : maxTentativasFallback,
    }));
  } else {
    const candidatosSonda = cadeia.filter(
      (m) => !modelosComCotaDiariaEsgotada.has(m)
    );
    if (candidatosSonda.length === 0) {
      throw new Error(
        `Todos os modelos Gemini configurados atingiram a cota diária (${cadeia.join(", ")}).`
      );
    }

    const ordenadosPorCooldown = [...candidatosSonda].sort(
      (a, b) =>
        obterCooldownRestanteMs(a, agora) - obterCooldownRestanteMs(b, agora)
    );
    const menorEspera = obterCooldownRestanteMs(ordenadosPorCooldown[0], agora);
    const esperaSonda = Math.min(5000, Math.max(0, menorEspera));
    console.warn(
      `  ! Todos os modelos elegíveis estão em cooldown (${candidatosSonda.join(", ")}). Sondando recuperação após ${esperaSonda}ms...`
    );
    if (esperaSonda > 0) {
      await aguardar(esperaSonda);
    }
    ordemExecucao = ordenadosPorCooldown.map((modelo) => ({
      modelo,
      tentativas: 1,
    }));
  }

  const falhasPorModelo: string[] = [];
  let teveErroTransitorio = saudaveis.length < cadeia.length;

  for (let i = 0; i < ordemExecucao.length; i++) {
    const { modelo, tentativas } = ordemExecucao[i];
    if (i > 0) {
      console.warn(`  ! Tentando fallback "${modelo}" (${tentativas}x)...`);
    }

    try {
      const resultado = await chamarModeloComRetry(
        ai,
        modelo,
        opcoes,
        tentativas
      );
      limparCooldownModelo(modelo);
      if (resultado.teveErroTransitorio) {
        teveErroTransitorio = true;
      }

      const textoJson = resultado.response.text;
      if (!textoJson) {
        throw new Error("Resposta vazia da API do Gemini.");
      }

      const dados = JSON.parse(textoJson) as T;
      return { dados, modeloUsado: modelo, teveErroTransitorio };
    } catch (err) {
      const detalhes = descreverErroGemini(err);
      if (detalhes.transitorio) {
        teveErroTransitorio = true;
      }

      if (detalhes.cotaDiariaEsgotada) {
        modelosComCotaDiariaEsgotada.add(modelo);
        const duracaoCooldown = Math.max(
          COOLDOWN_COTA_DIARIA_MS,
          detalhes.retryAfterMs ?? COOLDOWN_COTA_DIARIA_MS
        );
        marcarCooldownModelo(modelo, duracaoCooldown);
        console.warn(
          `  ! [${modelo}] Cota diária esgotada (${detalhes.rotulo}). Pulando para o próximo fallback.`
        );
        falhasPorModelo.push(`${modelo}: ${detalhes.rotulo} - ${detalhes.mensagem}`);
        continue;
      }

      if (detalhes.modeloIndisponivel) {
        marcarCooldownModelo(modelo, COOLDOWN_MODELO_INDISPONIVEL_MS);
        console.warn(
          `  ! [${modelo}] Indisponível (${detalhes.rotulo}). Ignorando por ${Math.round(
            COOLDOWN_MODELO_INDISPONIVEL_MS / 1000
          )}s.`
        );
        falhasPorModelo.push(`${modelo}: ${detalhes.rotulo} - ${detalhes.mensagem}`);
        continue;
      }

      if (!detalhes.transitorio) {
        throw err;
      }

      marcarCooldownModelo(modelo, COOLDOWN_MODELO_MS);
      console.warn(
        `  ! [${modelo}] Entrou em cooldown por ${Math.round(
          COOLDOWN_MODELO_MS / 1000
        )}s devido a ${detalhes.rotulo}.`
      );
      falhasPorModelo.push(`${modelo}: ${detalhes.rotulo} - ${detalhes.mensagem}`);
    }
  }

  throw new Error(
    `Falha em todos os modelos Gemini (${ordemExecucao
      .map((item) => item.modelo)
      .join(" -> ")}): ${falhasPorModelo.join(" | ")}`
  );
}
